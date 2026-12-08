import type {WorkbookJSON} from '../model/types';

type Request = <T>(path:string,options?:RequestInit)=>Promise<T>;
export type Draft = {revision:number; content:WorkbookJSON};
type Stored = {slot:string; scope:string; updated:number; iv:Uint8Array<ArrayBuffer>; cipher:ArrayBuffer};

function result<T>(request:IDBRequest<T>):Promise<T> {
  return new Promise((resolve,reject) => {
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error);
  });
}

function database():Promise<IDBDatabase> {
  const request=indexedDB.open('fp.spreadsheets.encrypted-drafts',1);
  request.onupgradeneeded=()=>{
    request.result.createObjectStore('drafts',{keyPath:'slot'}).createIndex('scope','scope');
  };
  return result(request);
}

function write(db:IDBDatabase, operation:(store:IDBObjectStore)=>void):Promise<void> {
  return new Promise((resolve,reject)=>{
    const tx=db.transaction('drafts','readwrite',{durability:'strict'});
    tx.oncomplete=()=>resolve();
    tx.onabort=()=>reject(tx.error);
    operation(tx.objectStore('drafts'));
  });
}

export interface RecoveredDraft extends Draft { discard():Promise<void> }

export class LocalDraftJournal {
  private id=crypto.randomUUID();
  private storage:Promise<{db:IDBDatabase; key:CryptoKey; scope:string; aad:Uint8Array<ArrayBuffer>}> | undefined;
  private queued:(()=>Draft) | null | undefined;
  private worker:Promise<void> | undefined;
  private dirty=false;

  constructor(private request:Request, private organization:string, private actor:string, private document:string,
              private onError:()=>void) {}

  private open() {
    this.storage ??= this.connect().catch(error=>{
      this.storage=undefined;
      throw error;
    });
    return this.storage;
  }

  private async authorizeRecovery() {
    return this.request<{key:string}>('/workbooks?id='+encodeURIComponent(this.document)+'&operation=draft-key');
  }

  private async connect() {
    const aad=new TextEncoder().encode(JSON.stringify(['spreadsheets-draft-v1',this.organization,this.actor,this.document]));
    const scope=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',aad)),byte=>byte.toString(16).padStart(2,'0')).join('');
    const response=await this.authorizeRecovery();
    const key=await crypto.subtle.importKey('raw',
      Uint8Array.from(atob(response.key.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0)),
      'AES-GCM',false,['encrypt','decrypt']);
    return {db:await database(),key,scope,aad};
  }

  remember(snapshot:()=>Draft) {
    this.dirty=true;
    this.queue(snapshot);
  }

  confirmed() {
    if (!this.dirty) return;
    this.dirty=false;
    this.queue(null);
  }

  private queue(operation:(()=>Draft) | null) {
    this.queued=operation;
    this.worker ??= this.flush().finally(()=>{
      this.worker=undefined;
      if (this.queued!==undefined) this.queue(this.queued);
    });
  }

  private async flush() {
    while (this.queued!==undefined) {
      const operation=this.queued;
      this.queued=undefined;
      try {
        const {db,key,scope,aad}=await this.open();
        const slot=scope+'/'+this.id;
        if (!operation) {
          await write(db,store=>store.delete(slot));
          continue;
        }
        const entry=operation();
        const iv=crypto.getRandomValues(new Uint8Array(12));
        const cipher=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad},key,
          new TextEncoder().encode(JSON.stringify(entry)));
        await write(db,store=>store.put({slot,scope,iv,cipher,updated:Date.now()} satisfies Stored));
      } catch {
        if (operation && this.dirty) this.onError();
      }
    }
  }

  async recovery():Promise<RecoveredDraft | undefined> {
    const {db,key,scope,aad}=await this.open();
    const entries: Stored[]=await result(db.transaction('drafts').objectStore('drafts').index('scope').getAll(scope));
    for (const entry of entries.sort((a,b)=>b.updated-a.updated)) {
      try {
        const clear=await crypto.subtle.decrypt({name:'AES-GCM',iv:entry.iv,additionalData:aad},key,entry.cipher);
        const draft:Draft=JSON.parse(new TextDecoder().decode(clear));
        if (!Number.isSafeInteger(draft.revision) || !draft.content) continue;
        return {...draft,discard:()=>write(db,store=>store.delete(entry.slot))};
      } catch { /* Invalid or unrelated ciphertext grants no access. */ }
    }
    return undefined;
  }
}

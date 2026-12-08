import { FORMAT_VERSION, docFromJSON, type CommentThread, type DocContentJSON, type StoredDocument } from '../../model/document';
import type { DocumentRepository } from '../types';

type Request = <T>(path: string, options?: RequestInit) => Promise<T>;

type Summary = {
  id: string;
  title: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
};

type StoredResponse = Summary & { content: DocContentJSON; role: StoredDocument['accessRole']; collaborationVersion: number };
type Receipt = { id: string; revision: number };
type PendingSave = { body: string; key: string; revision: number | undefined };

export class DocumentConflict extends Error {}

const endpoint = '/documents';
const at = (id: string) => endpoint + '?id=' + encodeURIComponent(id);
const status = (error: unknown) => {
  if (error && typeof error === 'object' && 'status' in error) return error.status;
  return undefined;
};

function summary(source: Summary) {
  return { id: source.id, title: source.title, createdAt: Date.parse(source.createdAt), updatedAt: Date.parse(source.updatedAt) };
}

export function documentWrite(title: string, content: DocContentJSON, comments: CommentThread[] = []) {
  return JSON.stringify({title, content, ...(comments.length && {
    importedComments: comments.map(({id, quote, anchor, body}) => ({id, quote, anchor, body})),
  })});
}

export class NativeDocumentRepository implements DocumentRepository {
  private revisions = new Map<string, number>();
  private pending = new Map<string, PendingSave>();
  private pendingTitle = new Map<string, PendingSave>();
  private pendingDelete = new Map<string, string>();
  private writes = new Map<string, Promise<unknown>>();

  constructor(private request: Request) {}

  async list() {
    const listed = [];
    let cursor: string | null = null;
    do {
      const page: { items: Summary[]; nextCursor: string | null } = await this.request(
        endpoint + (cursor ? '?after=' + encodeURIComponent(cursor) : ''),
      );
      listed.push(...page.items.map(summary));
      cursor = page.nextCursor;
    } while (cursor);
    return listed;
  }

  async load(id: string): Promise<StoredDocument | null> {
    try {
      const doc = await this.request<StoredResponse>(at(id));
      docFromJSON(doc.content);
      this.revisions.set(id, doc.revision);
      return { ...summary(doc), formatVersion: FORMAT_VERSION, content: doc.content, accessRole: doc.role, collaborationVersion: doc.collaborationVersion };
    } catch (error) {
      if (status(error) === 404) return null;
      throw error;
    }
  }

  private async write<T>(id: string, action: () => Promise<T>): Promise<T> {
    const current = (this.writes.get(id) ?? Promise.resolve()).catch(() => undefined).then(action);
    this.writes.set(id, current);
    try {
      return await current;
    } finally {
      if (this.writes.get(id) === current) this.writes.delete(id);
    }
  }

  private async submit(id: string, edit: PendingSave) {
    const creating = edit.revision === undefined;
    const headers = new Headers({ 'Content-Type': 'application/json', 'Idempotency-Key': edit.key });
    if (!creating) headers.set('If-Match', '"' + edit.revision + '"');
    try {
      const receipt = await this.request<Receipt>(creating ? endpoint : at(id), {
        method: creating ? 'POST' : 'PUT', headers, body: edit.body,
      });
      this.pending.delete(id);
      this.revisions.set(receipt.id, receipt.revision);
      return receipt.id;
    } catch (error) {
      if (status(error) === 412) throw new DocumentConflict('Someone saved a newer revision. Your edits are still in this editor.');
      throw error;
    }
  }

  save(doc: StoredDocument, importedComments?: CommentThread[]): Promise<string> {
    const body = documentWrite(doc.title, doc.content, importedComments);
    return this.write(doc.id, async () => {
      const earlier = this.pending.get(doc.id);
      let id = doc.id;
      if (earlier) {
        id = await this.submit(id, earlier);
        if (earlier.body === body) return id;
      }
      const edit = { body, key: crypto.randomUUID(), revision: this.revisions.get(id) };
      this.pending.set(id, edit);
      return this.submit(id, edit);
    });
  }

  observeRevision(id:string, revision:number) {
    this.revisions.set(id, Math.max(revision, this.revisions.get(id) ?? 0));
  }

  async rename(id:string, title:string) {
    const body=JSON.stringify({title});
    let edit=this.pendingTitle.get(id);
    if (edit?.body!==body) {
      edit={body,key:crypto.randomUUID(),revision:this.revisions.get(id)};
      this.pendingTitle.set(id,edit);
    }
    const receipt=await this.request<Receipt>(at(id) + '&operation=rename', {
      method:'PUT',
      headers:{'Content-Type':'application/json','If-Match':'"' + edit.revision + '"','Idempotency-Key':edit.key},
      body,
    });
    this.pendingTitle.delete(id);
    this.observeRevision(id,receipt.revision);
  }

  discardPending(id: string) {
    this.pending.delete(id);
    this.pendingDelete.delete(id);
    this.pendingTitle.delete(id);
  }

  async remove(id: string) {
    await this.write(id, async () => {
      const earlier = this.pending.get(id);
      if (earlier) await this.submit(id, earlier);
      const revision = this.revisions.get(id);
      if (revision === undefined) throw new Error('Open the document before deleting it.');
      const key = this.pendingDelete.get(id) ?? crypto.randomUUID();
      this.pendingDelete.set(id, key);
      try {
        await this.request(at(id), { method: 'DELETE',
          headers: { 'Idempotency-Key': key, 'If-Match': '"' + revision + '"' } });
        this.pendingDelete.delete(id);
        this.revisions.delete(id);
      } catch (error) {
        if (status(error) === 412) throw new DocumentConflict('Someone saved a newer revision. Reopen it before deleting.');
        throw error;
      }
    });
  }
}

export class NativeRevisionService {
  constructor(private request: Request, private user: import('../types').UserRef) {}

  private author(id:string) {
    return id === this.user.id ? this.user : {id,name:'Collaborator'};
  }

  async list(docId: string): Promise<import('../types').RevisionInfo[]> {
    const results = [];
    let before: number | null = null;
    do {
      const page: { items: { version: number; createdAt: string; actorId: string }[]; nextVersion: number | null } =
        await this.request(at(docId) + '&history=true' + (before === null ? '' : '&revision=' + before));
      results.push(...page.items.map(item => ({
        id: docId + '/' + item.version, docId, auto: true, author: this.author(item.actorId), createdAt: Date.parse(item.createdAt),
      })));
      before = page.nextVersion;
    } while (before !== null);
    return results;
  }

  async get(id: string): Promise<import('../types').Revision | null> {
    const [docId, version] = id.split('/');
    if (!docId || !/^[1-9]\d*$/.test(version)) return null;
    try {
      const response = await this.request<{ title: string; content: DocContentJSON; createdAt: string; actorId: string }>(at(docId) + '&revision=' + version);
      docFromJSON(response.content);
      return { id, docId, auto: true, author: this.author(response.actorId), createdAt: Date.parse(response.createdAt),
        title: response.title, content: response.content };
    } catch (error) {
      if (status(error) === 404) return null;
      throw error;
    }
  }
}

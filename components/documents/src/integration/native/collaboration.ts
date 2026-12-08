import type { CollabAuthority, CollaborationUpdates } from '../types';
import type { DocContentJSON } from '../../model/document';

type Request = <T>(path:string, options?:RequestInit) => Promise<T>;

export class NativeCollaboration implements CollabAuthority {
  private attempt: {body:string; key:string} | undefined;

  constructor(private request:Request) {}

  async snapshot(id:string) {
    const document = await this.request<{content:DocContentJSON; collaborationVersion:number}>('/documents?id=' + id);
    return {doc:document.content,version:document.collaborationVersion};
  }

  stepsSince(id:string, version:number) {
    return this.request<CollaborationUpdates>('/collaboration/' + id + '?version=' + version);
  }

  async push(id:string, version:number, steps:unknown[], clientID:string | number) {
    const body = JSON.stringify({version,steps,clientId:clientID});
    if (this.attempt?.body !== body) this.attempt={body,key:crypto.randomUUID()};
    const response = await this.request<{accepted:boolean}>('/collaboration/' + id, {
      method:'POST', headers:{'Content-Type':'application/json','Idempotency-Key':this.attempt.key}, body,
    });
    this.attempt = undefined;
    return response.accepted;
  }

  async publishSelection(id:string, clientId:string, version:number, anchor:number, head:number) {
    await this.request('/collaboration/' + id,{
      method:'PUT', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({clientId,version,anchor,head}),
    });
  }

  subscribe(_id:string, onSteps:()=>void) {
    const timer = setInterval(onSteps,800);
    window.addEventListener('online',onSteps);
    return () => {
      clearInterval(timer);
      window.removeEventListener('online',onSteps);
    };
  }
}

import type { CommentThread } from '../../model/document';
import type { CommentsService } from '../types';

type Request = <T>(path:string, options?:RequestInit) => Promise<T>;
type Stored = {thread:CommentThread; version:number};

export class NativeComments implements CommentsService {
  private versions = new Map<string, number>();

  constructor(private request:Request, private actor:string) {}

  private receive({thread,version}:Stored) {
    this.versions.set(thread.id,version);
    const label = (id:string) => id === this.actor ? 'You' : 'Collaborator';
    return {
      ...thread, authorName:label(thread.authorId),
      replies:thread.replies.map(reply => ({...reply,authorName:label(reply.authorId)})),
    };
  }

  async list(id:string) {
    const result = await this.request<{items:Stored[]}>('/comments/' + id);
    return result.items.map(item => this.receive(item));
  }

  async saveThread(id:string, thread:CommentThread) {
    const {authorName:_name, replies, ...data} = thread;
    const response = await this.request<Stored>('/comments/' + id + '/' + thread.id,{
      method:'PUT', headers:{'Content-Type':'application/json','If-Match':'"' + (this.versions.get(thread.id) ?? 0) + '"'},
      body:JSON.stringify({...data,replies:replies.map(({authorName:_name,...reply}) => reply)}),
    });
    return this.receive(response);
  }

  async deleteThread(id:string, thread:string) {
    await this.request('/comments/' + id + '/' + thread,{
      method:'DELETE', headers:{'If-Match':'"' + (this.versions.get(thread) ?? 0) + '"'},
    });
    this.versions.delete(thread);
  }
}

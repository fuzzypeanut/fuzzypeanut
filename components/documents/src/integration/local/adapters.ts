/**
 * Local, single-machine implementations of the integration interfaces. They store data in the browser
 * (IndexedDB) and are meant for standalone use and testing; FuzzyPeanut replaces them with server-backed ones.
 */
import { Step } from 'prosemirror-transform';
import type { CommentThread, DocContentJSON, DocumentSummary, StoredDocument } from '../../model/document';
import { docFromJSON, newId } from '../../model/document';
import { schema } from '../../model/schema';
import type {
  CollabAuthority,
  CommentsService,
  DocumentRepository,
  DocumentServices,
  Revision,
  RevisionInfo,
  RevisionService,
  Role,
  SharingService,
  SharingSettings,
  UserRef,
} from '../types';
import { defaultStore, type KeyValueStore } from './kv';
import { builtInFormats } from './formats';

const channelName = 'fuzzypeanut-documents';

export class LocalDocumentRepository implements DocumentRepository {
  private channel: BroadcastChannel | null = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(channelName) : null;
  constructor(private store: KeyValueStore) {}

  async list(): Promise<DocumentSummary[]> {
    const docs = await this.store.list<StoredDocument>('doc:');
    return docs
      .map(({ id, title, createdAt, updatedAt }) => ({ id, title, createdAt, updatedAt }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }
  async load(id: string) {
    return (await this.store.get<StoredDocument>(`doc:${id}`)) ?? null;
  }
  async save(doc: StoredDocument) {
    await this.store.set(`doc:${doc.id}`, doc);
    this.channel?.postMessage({ type: 'saved', id: doc.id, updatedAt: doc.updatedAt });
  }
  async remove(id: string) {
    await this.store.delete(`doc:${id}`);
    this.channel?.postMessage({ type: 'removed', id });
  }
  /** Reports saves of the same document from other browser tabs. */
  watch(id: string, onChange: (doc: StoredDocument) => void) {
    if (typeof BroadcastChannel === 'undefined') return () => {};
    const ch = new BroadcastChannel(channelName);
    ch.onmessage = async (e) => {
      if (e.data?.type === 'saved' && e.data.id === id) {
        const doc = await this.load(id);
        if (doc) onChange(doc);
      }
    };
    return () => ch.close();
  }
}

export class LocalRevisionService implements RevisionService {
  constructor(private store: KeyValueStore) {}
  async list(docId: string): Promise<RevisionInfo[]> {
    const revs = await this.store.list<Revision>(`rev:${docId}:`);
    return revs.map(({ content: _c, title: _t, ...info }) => info).sort((a, b) => b.createdAt - a.createdAt);
  }
  async get(id: string) {
    const all = await this.store.list<Revision>('rev:');
    return all.find((r) => r.id === id) ?? null;
  }
  async create(docId: string, input: { title: string; content: DocContentJSON; name?: string; auto: boolean; author: UserRef }) {
    const rev: Revision = { id: newId('r'), docId, createdAt: Date.now(), ...input };
    await this.store.set(`rev:${docId}:${String(rev.createdAt).padStart(15, '0')}:${rev.id}`, rev);
    const { content: _c, title: _t, ...info } = rev;
    return info;
  }
  async rename(id: string, name: string | undefined) {
    const all = await this.store.list<Revision>('rev:');
    const rev = all.find((r) => r.id === id);
    if (!rev) return;
    rev.name = name || undefined;
    await this.store.set(`rev:${rev.docId}:${String(rev.createdAt).padStart(15, '0')}:${rev.id}`, rev);
  }
}

export class LocalCommentsService implements CommentsService {
  constructor(private store: KeyValueStore) {}
  async list(docId: string) {
    const threads = await this.store.list<CommentThread>(`cmt:${docId}:`);
    return threads.sort((a, b) => a.createdAt - b.createdAt);
  }
  async saveThread(docId: string, thread: CommentThread) {
    await this.store.set(`cmt:${docId}:${thread.id}`, thread);
  }
  async deleteThread(docId: string, threadId: string) {
    await this.store.delete(`cmt:${docId}:${threadId}`);
  }
}

export class LocalSharingService implements SharingService {
  constructor(
    private store: KeyValueStore,
    private user: UserRef,
    private baseUrl = typeof location !== 'undefined' ? location.href.split('#')[0] : 'http://localhost/',
  ) {}
  async get(docId: string): Promise<SharingSettings> {
    return (
      (await this.store.get<SharingSettings>(`share:${docId}`)) ?? {
        owner: this.user,
        generalAccess: 'restricted',
        linkRole: 'viewer',
        entries: [],
      }
    );
  }
  async update(docId: string, settings: SharingSettings) {
    const clean: SharingSettings = {
      ...settings,
      entries: settings.entries.filter((e, i, arr) => e.email && arr.findIndex((x) => x.email.toLowerCase() === e.email.toLowerCase()) === i),
    };
    await this.store.set(`share:${docId}`, clean);
    return clean;
  }
  linkFor(docId: string) {
    return `${this.baseUrl}#doc=${encodeURIComponent(docId)}`;
  }
  async roleOf(docId: string, user: UserRef): Promise<Role> {
    const s = await this.get(docId);
    if (s.owner.id === user.id) return 'owner';
    const entry = s.entries.find((e) => e.email.toLowerCase() === (user.email ?? '').toLowerCase());
    if (entry) return entry.role;
    return s.generalAccess === 'restricted' ? 'viewer' : s.linkRole;
  }
}

/**
 * In-process collaboration authority (prosemirror-collab model). Several editors in the same page can
 * share one instance; a server implementation exposes the same contract over the network.
 */
export class MemoryCollabAuthority implements CollabAuthority {
  private docs = new Map<string, { doc: DocContentJSON; steps: { step: unknown; clientID: string | number }[]; listeners: Set<() => void> }>();

  constructor(initial: Record<string, DocContentJSON> = {}) {
    for (const [id, doc] of Object.entries(initial)) this.docs.set(id, { doc, steps: [], listeners: new Set() });
  }
  private entry(docId: string) {
    let e = this.docs.get(docId);
    if (!e) {
      e = { doc: { type: 'doc', content: [{ type: 'paragraph' }] }, steps: [], listeners: new Set() };
      this.docs.set(docId, e);
    }
    return e;
  }
  async snapshot(docId: string) {
    const e = this.entry(docId);
    let doc = docFromJSON(e.doc);
    for (const s of e.steps) doc = Step.fromJSON(schema, s.step).apply(doc).doc!;
    return { doc: doc.toJSON() as DocContentJSON, version: e.steps.length };
  }
  async stepsSince(docId: string, version: number) {
    const e = this.entry(docId);
    const slice = e.steps.slice(version);
    return { steps: slice.map((s) => s.step), clientIDs: slice.map((s) => s.clientID) };
  }
  async push(docId: string, version: number, steps: unknown[], clientID: string | number) {
    const e = this.entry(docId);
    if (version !== e.steps.length) return false;
    for (const step of steps) e.steps.push({ step, clientID });
    for (const l of e.listeners) queueMicrotask(l);
    return true;
  }
  subscribe(docId: string, onSteps: () => void) {
    const e = this.entry(docId);
    e.listeners.add(onSteps);
    return () => e.listeners.delete(onSteps);
  }
}

export const LOCAL_USER: UserRef = { id: 'local-user', name: 'You', email: 'you@localhost', color: '#3b6fd8' };

/** All local services, sharing one store. */
export function createLocalServices(store: KeyValueStore = defaultStore(), user: UserRef = LOCAL_USER){
  return {
    user,
    documents: new LocalDocumentRepository(store),
    revisions: new LocalRevisionService(store),
    comments: new LocalCommentsService(store),
    sharing: new LocalSharingService(store, user),
    formats: builtInFormats(),
  } satisfies DocumentServices;
}

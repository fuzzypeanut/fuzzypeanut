/** Replaceable local adapters for standalone development (no server needed). */
import type {
  Adapters, AssetStore, CollaborationAdapter, CommentThread, CommentsAdapter, DocumentSummary, PersistenceAdapter,
  Presence, RevisionHistoryAdapter, RevisionSummary, SharingAdapter,
} from './interfaces';
import type { Asset, Presentation } from '../model/types';
import { uid } from '../model/util';

/* ---------------------------------------------------------- IndexedDB */

const DB_NAME = 'fp-presentations';
let dbPromise: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        d.createObjectStore('docs', { keyPath: 'id' });
        const rev = d.createObjectStore('revisions', { keyPath: 'id' });
        rev.createIndex('docId', 'docId');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return db().then(
    (d) =>
      new Promise<T>((resolve, reject) => {
        const t = d.transaction(store, mode);
        const req = fn(t.objectStore(store));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }),
  );
}

export class IndexedDbPersistence implements PersistenceAdapter {
  async list(): Promise<DocumentSummary[]> {
    const all = (await tx('docs', 'readonly', (s) => s.getAll())) as { id: string; doc: Presentation }[];
    return all
      .map(({ doc }) => ({ id: doc.id, title: doc.title, modified: doc.meta.modified, slideCount: doc.slides.length }))
      .sort((a, b) => b.modified.localeCompare(a.modified));
  }
  async load(id: string): Promise<Presentation | null> {
    const rec = (await tx('docs', 'readonly', (s) => s.get(id))) as { doc: Presentation } | undefined;
    return rec?.doc ?? null;
  }
  async save(doc: Presentation): Promise<void> {
    await tx('docs', 'readwrite', (s) => s.put({ id: doc.id, doc }));
  }
  async remove(id: string): Promise<void> {
    await tx('docs', 'readwrite', (s) => s.delete(id));
  }
}

export class IndexedDbRevisions implements RevisionHistoryAdapter {
  async list(docId: string): Promise<RevisionSummary[]> {
    const all = (await tx('revisions', 'readonly', (s) => s.index('docId').getAll(docId))) as (RevisionSummary & { doc: Presentation })[];
    return all.map(({ doc: _d, ...r }) => r).sort((a, b) => b.created.localeCompare(a.created));
  }
  async create(doc: Presentation, label: string): Promise<RevisionSummary> {
    const r: RevisionSummary = { id: uid('rev'), docId: doc.id, created: new Date().toISOString(), label, author: 'You', slideCount: doc.slides.length };
    await tx('revisions', 'readwrite', (s) => s.put({ ...r, doc }));
    return r;
  }
  async load(_docId: string, revisionId: string): Promise<Presentation | null> {
    const rec = (await tx('revisions', 'readonly', (s) => s.get(revisionId))) as { doc: Presentation } | undefined;
    return rec?.doc ?? null;
  }
}

/* ----------------------------------------------- collaboration (tabs) */

/** Shares patches between browser tabs of the same origin. Stand-in for a real sync service. */
export class BroadcastCollaboration implements CollaborationAdapter {
  join(docId: string, me: Presence['participant'], handlers: Parameters<CollaborationAdapter['join']>[2]) {
    if (typeof BroadcastChannel === 'undefined') return { publish() {}, updatePresence() {}, leave() {} };
    const ch = new BroadcastChannel(`fp-collab-${docId}`);
    const peers = new Map<string, Presence>();
    ch.onmessage = (ev) => {
      const m = ev.data;
      if (m?.author === me.id) return;
      if (m?.type === 'change') handlers.onRemoteChange({ docId, author: m.author, patches: m.patches });
      if (m?.type === 'presence') {
        peers.set(m.author, m.presence);
        handlers.onPresence([...peers.values()]);
      }
      if (m?.type === 'leave') {
        peers.delete(m.author);
        handlers.onPresence([...peers.values()]);
      }
    };
    return {
      publish: (patches: unknown[]) => ch.postMessage({ type: 'change', author: me.id, patches: JSON.parse(JSON.stringify(patches)) }),
      updatePresence: (p: Omit<Presence, 'participant'>) => ch.postMessage({ type: 'presence', author: me.id, presence: { ...p, participant: me } }),
      leave: () => {
        ch.postMessage({ type: 'leave', author: me.id });
        ch.close();
      },
    };
  }
}

/* ------------------------------------------------------------ comments */

export class LocalComments implements CommentsAdapter {
  private key = 'fp-comments';
  private all(): CommentThread[] {
    try {
      return JSON.parse(localStorage.getItem(this.key) || '[]');
    } catch {
      return [];
    }
  }
  private write(t: CommentThread[]) {
    localStorage.setItem(this.key, JSON.stringify(t));
  }
  async list(docId: string) {
    return this.all().filter((t) => t.docId === docId);
  }
  async create(thread: Omit<CommentThread, 'id'>) {
    const t = { ...thread, id: uid('thread') };
    this.write([...this.all(), t]);
    return t;
  }
  private update(id: string, fn: (t: CommentThread) => void) {
    const all = this.all();
    const t = all.find((x) => x.id === id);
    if (!t) throw new Error('No such thread');
    fn(t);
    this.write(all);
    return t;
  }
  async reply(threadId: string, author: string, text: string) {
    return this.update(threadId, (t) => t.comments.push({ id: uid('c'), author, text, created: new Date().toISOString() }));
  }
  async resolve(threadId: string, resolved: boolean) {
    return this.update(threadId, (t) => (t.resolved = resolved));
  }
  async remove(threadId: string) {
    this.write(this.all().filter((t) => t.id !== threadId));
  }
}

/* ------------------------------------------------------------- sharing */

export class LocalSharing implements SharingAdapter {
  async getPermissions() {
    return { role: 'owner' as const, canEdit: true, canComment: true, canShare: false, canDownload: true };
  }
  async listShares() {
    return [];
  }
  async share() {
    throw new Error('Sharing is provided by the FuzzyPeanut platform.');
  }
  async unshare() {}
}

/* -------------------------------------------------------------- assets */

export function blobToDataUrl(b: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(b);
  });
}

export function dataUrlToBytes(url: string): Uint8Array {
  const comma = url.indexOf(',');
  const meta = url.slice(0, comma);
  const payload = url.slice(comma + 1);
  if (meta.includes(';base64')) {
    const bin = atob(payload);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new TextEncoder().encode(decodeURIComponent(payload));
}

/** Keeps images inline as data: URLs so documents are self-contained. */
export class DataUrlAssetStore implements AssetStore {
  async put(data: Blob, meta: { name?: string; w: number; h: number }): Promise<Asset> {
    return { id: uid('asset'), mime: data.type || 'image/png', data: await blobToDataUrl(data), ...meta };
  }
  async bytes(asset: Asset): Promise<Uint8Array> {
    if (asset.data.startsWith('data:')) return dataUrlToBytes(asset.data);
    return new Uint8Array(await (await fetch(asset.data)).arrayBuffer());
  }
}

export function createLocalAdapters(): Adapters {
  return {
    persistence: new IndexedDbPersistence(),
    revisions: new IndexedDbRevisions(),
    collaboration: new BroadcastCollaboration(),
    comments: new LocalComments(),
    sharing: new LocalSharing(),
    assets: new DataUrlAssetStore(),
  };
}

let current: Adapters | null = null;
/** Host applications call this before mounting to plug in platform services. */
export function configureAdapters(a: Partial<Adapters>) {
  current = { ...(current ?? createLocalAdapters()), ...a };
}
export function adapters(): Adapters {
  if (!current) current = createLocalAdapters();
  return current;
}

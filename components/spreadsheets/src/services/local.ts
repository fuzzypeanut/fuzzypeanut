// Local adapters: IndexedDB storage, BroadcastChannel collaboration between tabs,
// in-memory fallbacks for tests. Replace with FuzzyPeanut adapters in production.
import { clone, type Op, type WorkbookJSON, type CommentThread } from '../model/types';
import { newId, type Workbook } from '../model/workbook';
import type {
  AccessLevel, CollabSession, CollaborationService, CommentsService, DocumentInfo, IdentityService, Member,
  PersistenceService, Presence, Revision, RevisionService, Services, SharingService, User,
} from './types';
import { files } from '../io/files';

// ---------------------------------------------------------------- IndexedDB helper

const DB_NAME = 'fp-sheets';
let dbPromise: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  if (!dbPromise)
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        d.createObjectStore('docs');
        d.createObjectStore('meta');
        d.createObjectStore('revisions');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  return dbPromise;
}

async function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const req = fn(t.objectStore(store));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const hasIDB = () => typeof indexedDB !== 'undefined';

// ---------------------------------------------------------------- persistence

export class LocalPersistence implements PersistenceService {
  private mem = new Map<string, WorkbookJSON>();
  async list(): Promise<DocumentInfo[]> {
    if (!hasIDB()) return [...this.mem].map(([id, d]) => ({ id, title: d.title, updatedAt: 0 }));
    const all = (await tx('meta', 'readonly', (s) => s.getAll())) as DocumentInfo[];
    return all.sort((a, b) => b.updatedAt - a.updatedAt);
  }
  async load(id: string): Promise<WorkbookJSON | null> {
    if (!hasIDB()) return this.mem.get(id) ?? null;
    return ((await tx('docs', 'readonly', (s) => s.get(id))) as WorkbookJSON | undefined) ?? null;
  }
  async save(id: string, doc: WorkbookJSON): Promise<void> {
    if (!hasIDB()) {
      this.mem.set(id, clone(doc));
      return;
    }
    await tx('docs', 'readwrite', (s) => s.put(doc, id));
    await tx('meta', 'readwrite', (s) => s.put({ id, title: doc.title, updatedAt: Date.now() } satisfies DocumentInfo, id));
  }
  async remove(id: string): Promise<void> {
    if (!hasIDB()) {
      this.mem.delete(id);
      return;
    }
    await tx('docs', 'readwrite', (s) => s.delete(id));
    await tx('meta', 'readwrite', (s) => s.delete(id));
  }
}

// ---------------------------------------------------------------- revisions

export class LocalRevisions implements RevisionService {
  private mem = new Map<string, { rev: Revision; doc: WorkbookJSON }>();
  async list(docId: string): Promise<Revision[]> {
    let all: { rev: Revision }[];
    if (!hasIDB()) all = [...this.mem.values()];
    else all = (await tx('revisions', 'readonly', (s) => s.getAll())) as { rev: Revision }[];
    return all.map((x) => x.rev).filter((r) => r.docId === docId).sort((a, b) => b.createdAt - a.createdAt);
  }
  async create(docId: string, snapshot: WorkbookJSON, label: string, author: string): Promise<Revision> {
    const rev: Revision = { id: newId('r'), docId, label, author, createdAt: Date.now() };
    const rec = { rev, doc: clone(snapshot) };
    if (!hasIDB()) this.mem.set(rev.id, rec);
    else await tx('revisions', 'readwrite', (s) => s.put(rec, rev.id));
    return rev;
  }
  async get(_docId: string, revisionId: string): Promise<WorkbookJSON | null> {
    if (!hasIDB()) return this.mem.get(revisionId)?.doc ?? null;
    const rec = (await tx('revisions', 'readonly', (s) => s.get(revisionId))) as { doc: WorkbookJSON } | undefined;
    return rec?.doc ?? null;
  }
}

// ---------------------------------------------------------------- collaboration

type Msg = { kind: 'ops'; ops: Op[]; from: User } | { kind: 'presence'; p: Presence } | { kind: 'leave'; user: User };

/** Syncs ops between browser tabs on the same machine (last writer wins per op). */
export class BroadcastCollaboration implements CollaborationService {
  join(docId: string, user: User, h: { onOps(ops: Op[], from: User): void; onPresence?(all: Presence[]): void }): CollabSession {
    if (typeof BroadcastChannel === 'undefined') return { send() {}, updatePresence() {}, leave() {} };
    const ch = new BroadcastChannel(`fp-sheets:${docId}`);
    const peers = new Map<string, Presence>();
    ch.onmessage = (e: MessageEvent<Msg>) => {
      const m = e.data;
      if (m.kind === 'ops') h.onOps(m.ops, m.from);
      else if (m.kind === 'presence') {
        peers.set(m.p.user.id, m.p);
        h.onPresence?.([...peers.values()]);
      } else if (m.kind === 'leave') {
        peers.delete(m.user.id);
        h.onPresence?.([...peers.values()]);
      }
    };
    const post = (m: Msg) => {
      try {
        ch.postMessage(clone(m));
      } catch (e) {
        console.warn('Collaboration message not sent', e);
      }
    };
    return {
      send: (ops) => post({ kind: 'ops', ops, from: user }),
      updatePresence: (p) => post({ kind: 'presence', p: { ...p, user } }),
      leave: () => {
        ch.postMessage({ kind: 'leave', user } satisfies Msg);
        ch.close();
      },
    };
  }
}

/** In-process hub for tests: every session joined to the same hub sees the others' ops. */
export class MemoryCollaboration implements CollaborationService {
  private sessions = new Map<string, Set<{ user: User; h: { onOps(ops: Op[], from: User): void } }>>();
  join(docId: string, user: User, h: { onOps(ops: Op[], from: User): void }): CollabSession {
    let set = this.sessions.get(docId);
    if (!set) this.sessions.set(docId, (set = new Set()));
    const me = { user, h };
    set.add(me);
    return {
      send: (ops) => {
        for (const s of set!) if (s !== me) s.h.onOps(clone(ops), user);
      },
      updatePresence: () => {},
      leave: () => set!.delete(me),
    };
  }
}

// ---------------------------------------------------------------- identity & sharing

export class LocalIdentity implements IdentityService {
  async currentUser(): Promise<User> {
    let id = 'local';
    try {
      id = localStorage.getItem('fp-sheets:user') ?? id;
      if (id === 'local') {
        id = newId('u');
        localStorage.setItem('fp-sheets:user', id);
      }
    } catch {
      /* storage unavailable */
    }
    return { id, name: 'You', color: '#1a73e8' };
  }
}

export class LocalSharing implements SharingService {
  private key = (docId: string) => `fp-sheets:members:${docId}`;
  async access(docId: string): Promise<AccessLevel> {
    const forced = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('access') : null;
    if (forced === 'viewer' || forced === 'commenter' || forced === 'editor') return forced;
    void docId;
    return 'owner';
  }
  async members(docId: string): Promise<Member[]> {
    try {
      return JSON.parse(localStorage.getItem(this.key(docId)) ?? '[]');
    } catch {
      return [];
    }
  }
  async setMember(docId: string, principal: string, role: AccessLevel | null): Promise<void> {
    const list = (await this.members(docId)).filter((m) => m.principal !== principal);
    if (role) list.push({ principal, role });
    localStorage.setItem(this.key(docId), JSON.stringify(list));
  }
}

// ---------------------------------------------------------------- comments

/** Comments stored in the workbook (undoable, persisted with the document). */
export function workbookComments(wb: Workbook, author: () => string): CommentsService {
  const update = (sheetId: string, fn: (list: CommentThread[]) => CommentThread[], label: string) => {
    const s = wb.sheet(sheetId);
    wb.apply([{ t: 'meta', s: sheetId, key: 'comments', value: fn(clone(s.meta.comments)) }], label);
  };
  return {
    list: (sheetId) => wb.sheet(sheetId).meta.comments,
    add(sheetId, row, col, text) {
      const t: CommentThread = { id: newId('c'), row, col, resolved: false, messages: [{ id: newId('m'), author: author(), text, time: Date.now() }] };
      update(sheetId, (l) => [...l, t], 'Add comment');
      return t;
    },
    reply(sheetId, threadId, text) {
      update(sheetId, (l) => l.map((t) => (t.id === threadId ? { ...t, messages: [...t.messages, { id: newId('m'), author: author(), text, time: Date.now() }] } : t)), 'Reply');
    },
    setResolved(sheetId, threadId, resolved) {
      update(sheetId, (l) => l.map((t) => (t.id === threadId ? { ...t, resolved } : t)), resolved ? 'Resolve comment' : 'Reopen comment');
    },
    remove(sheetId, threadId) {
      update(sheetId, (l) => l.filter((t) => t.id !== threadId), 'Delete comment');
    },
  };
}

export function localServices(): Services {
  let userName = 'You';
  const identity = new LocalIdentity();
  identity.currentUser().then((u) => (userName = u.name));
  return {
    identity,
    persistence: new LocalPersistence(),
    collaboration: new BroadcastCollaboration(),
    revisions: new LocalRevisions(),
    sharing: new LocalSharing(),
    files,
    comments: (wb) => workbookComments(wb, () => userName),
  };
}

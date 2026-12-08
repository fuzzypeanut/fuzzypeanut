/**
 * A tiny key-value store abstraction used by the local adapters, with IndexedDB and in-memory backends.
 */
export interface KeyValueStore {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  /** Values whose key starts with `prefix`. */
  list<T>(prefix: string): Promise<T[]>;
}

export class MemoryStore implements KeyValueStore {
  private map = new Map<string, string>();
  async get<T>(key: string) {
    const v = this.map.get(key);
    return v === undefined ? undefined : (JSON.parse(v) as T);
  }
  async set<T>(key: string, value: T) {
    this.map.set(key, JSON.stringify(value));
  }
  async delete(key: string) {
    this.map.delete(key);
  }
  async list<T>(prefix: string) {
    return [...this.map.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => JSON.parse(v) as T);
  }
}

/** IndexedDB-backed store: one object store, string keys, structured-clone values. */
export class IndexedDbStore implements KeyValueStore {
  private db: Promise<IDBDatabase>;
  constructor(name = 'fuzzypeanut-documents', private storeName = 'kv') {
    this.db = new Promise((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(storeName);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  private async tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
    const db = await this.db;
    return new Promise((resolve, reject) => {
      const t = db.transaction(this.storeName, mode);
      const req = fn(t.objectStore(this.storeName));
      t.oncomplete = () => resolve(req.result as T);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error ?? new Error('Storage transaction aborted'));
    });
  }
  get<T>(key: string) {
    return this.tx<T | undefined>('readonly', (s) => s.get(key));
  }
  async set<T>(key: string, value: T) {
    await this.tx('readwrite', (s) => s.put(value, key));
  }
  async delete(key: string) {
    await this.tx('readwrite', (s) => s.delete(key));
  }
  list<T>(prefix: string) {
    return this.tx<T[]>('readonly', (s) => s.getAll(IDBKeyRange.bound(prefix, prefix + '￿')));
  }
}

export function defaultStore(): KeyValueStore {
  try {
    if (typeof indexedDB !== 'undefined') return new IndexedDbStore();
  } catch {
    /* fall through */
  }
  return new MemoryStore();
}

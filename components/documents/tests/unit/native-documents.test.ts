import { describe, expect, it } from 'vitest';
import { createStoredDocument } from '../../src/model/document';
import { DocumentConflict, NativeDocumentRepository } from '../../src/integration/native/documents';

describe('native Documents persistence adapter', () => {
  it('reuses the write key after an ambiguous response and uses the authoritative revision', async () => {
    const writes: { method?: string; key: string | null; match: string | null; path: string }[] = [];
    const serverId = 'bffffa2f-48e8-4113-9d7c-d0c24c34b64e';
    const store = new NativeDocumentRepository(async <T>(path: string, options?: RequestInit) => {
      const headers = new Headers(options?.headers);
      writes.push({ method: options?.method, key: headers.get('Idempotency-Key'), match: headers.get('If-Match'), path });
      if (writes.length === 1) throw new TypeError('Response dropped');
      return { id: serverId, revision: writes.length === 2 ? 1 : 2 } as T;
    });
    const document = createStoredDocument('Personal draft');
    await expect(store.save(document)).rejects.toThrow('Response dropped');
    document.id = await store.save(document);
    document.title = 'Revised draft';
    await store.save(document);
    expect(writes[0].key).toBe(writes[1].key);
    expect(writes[2]).toMatchObject({ method: 'PUT', match: '"1"', path: '/documents?id=' + serverId });
  });

  it('reports a stale save without silently changing the expected revision', async () => {
    const attempts: (string | null)[] = [];
    const doc = createStoredDocument();
    const store = new NativeDocumentRepository(async <T>(_path: string, options?: RequestInit) => {
      if (!options?.method) return { ...doc, revision: 4, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } as T;
      attempts.push(new Headers(options.headers).get('If-Match'));
      throw Object.assign(new Error('Stale'), { status: 412 });
    });
    await store.load(doc.id);
    await expect(store.save(doc)).rejects.toBeInstanceOf(DocumentConflict);
    await expect(store.save(doc)).rejects.toBeInstanceOf(DocumentConflict);
    expect(attempts).toEqual(['"4"', '"4"']);
  });
});

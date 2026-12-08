import { decideChanges, pendingChanges, reviewTransaction } from '../../src/engine/review';
import { describe, expect, it } from 'vitest';
import { EditorState } from 'prosemirror-state';
import { collab, getVersion, receiveTransaction, sendableSteps } from 'prosemirror-collab';
import { Step } from 'prosemirror-transform';
import { MemoryStore } from '../../src/integration/local/kv';
import { createLocalServices, MemoryCollabAuthority } from '../../src/integration/local/adapters';
import { nativeFormat, htmlFormat, textFormat, markdownFormat, docToPlainText } from '../../src/integration/local/formats';
import { createStoredDocument, docFromJSON, docToJSON } from '../../src/model/document';
import { sampleReport } from '../../src/model/samples';
import { schema } from '../../src/model/schema';

const services = () => createLocalServices(new MemoryStore());

describe('local persistence adapters', () => {
  it('saves, lists, loads and removes documents', async () => {
    const s = services();
    const a = createStoredDocument('Alpha');
    const b = { ...createStoredDocument('Beta'), updatedAt: Date.now() + 10 };
    await s.documents.save(a);
    await s.documents.save(b);
    expect((await s.documents.list()).map((d) => d.title)).toEqual(['Beta', 'Alpha']);
    expect((await s.documents.load(a.id))!.title).toBe('Alpha');
    await s.documents.remove(a.id);
    expect(await s.documents.load(a.id)).toBeNull();
  });

  it('keeps revisions newest first and renames them', async () => {
    const s = services();
    const content = docToJSON(docFromJSON(sampleReport().content));
    const r1 = await s.revisions.create('d1', { title: 'T', content, auto: true, author: s.user });
    await new Promise((r) => setTimeout(r, 5));
    const r2 = await s.revisions.create('d1', { title: 'T', content, auto: false, name: 'Draft 1', author: s.user });
    const list = await s.revisions.list('d1');
    expect(list.map((r) => r.id)).toEqual([r2.id, r1.id]);
    await s.revisions.rename(r1.id, 'First');
    expect((await s.revisions.get(r1.id))!.name).toBe('First');
    expect((await s.revisions.get(r1.id))!.content).toEqual(content);
  });

  it('stores comment threads per document', async () => {
    const s = services();
    const [thread] = sampleReport().comments;
    await s.comments.saveThread('d1', thread);
    await s.comments.saveThread('d1', { ...thread, resolved: true });
    expect(await s.comments.list('d1')).toHaveLength(1);
    expect((await s.comments.list('d1'))[0].resolved).toBe(true);
    expect(await s.comments.list('d2')).toHaveLength(0);
    await s.comments.deleteThread('d1', thread.id);
    expect(await s.comments.list('d1')).toHaveLength(0);
  });

  it('records sharing settings and derives roles', async () => {
    const s = services();
    expect(await s.sharing.roleOf('d1', s.user)).toBe('owner');
    const guest = { id: 'g', name: 'Guest', email: 'guest@example.com' };
    expect(await s.sharing.roleOf('d1', guest)).toBe('viewer');
    const settings = await s.sharing.get('d1');
    await s.sharing.update('d1', { ...settings, entries: [{ email: 'GUEST@example.com', role: 'commenter' }, { email: 'guest@example.com', role: 'editor' }] });
    expect((await s.sharing.get('d1')).entries).toHaveLength(1);
    expect(await s.sharing.roleOf('d1', guest)).toBe('commenter');
    expect(s.sharing.linkFor('d1')).toContain('#doc=d1');
  });
});

describe('import and export formats', () => {
  const sample = sampleReport();
  const d = docFromJSON(sample.content);

  it('round-trips the native format including comments', async () => {
    const blob = await nativeFormat.export!({ title: sample.title, doc: d, comments: sample.comments });
    const back = await nativeFormat.import!(blob, 'x.fpdoc');
    expect(back.title).toBe(sample.title);
    expect(docFromJSON(back.content).eq(d)).toBe(true);
    expect(back.comments).toHaveLength(1);
  });

  it('exports HTML that re-imports with structure intact', async () => {
    const blob = await htmlFormat.export!({ title: sample.title, doc: d, comments: [] });
    const html = await blob.text();
    expect(html).toContain('@page{size:612pt 792pt');
    expect(html).not.toContain('data-comment-id');
    const back = docFromJSON((await htmlFormat.import!(new Blob([html]), 'report.html')).content);
    const types = new Set<string>();
    back.descendants((n) => void types.add(n.type.name));
    for (const t of ['table', 'bullet_list', 'ordered_list', 'image', 'page_break']) expect(types).toContain(t);
    expect(back.firstChild!.attrs.style).toBe('title');
  });

  it('exports plain text and Markdown', async () => {
    const text = docToPlainText(d);
    expect(text).toContain('Quarterly Operations Review');
    expect(text).toContain('• ');
    expect(text).toContain('[x] Agree retention policy');
    const md = await (await markdownFormat.export!({ title: '', doc: d, comments: [] })).text();
    expect(md).toContain('# Quarterly Operations Review');
    expect(md).toContain('## Summary');
    expect(md).toContain('| Region | Editors | Change | Notes |');
    expect(md).toContain('**Documents**');
  });

  it('imports plain text as paragraphs', async () => {
    const r = await textFormat.import!(new Blob(['One\r\nTwo\n\nThree']), 'notes.txt');
    const back = docFromJSON(r.content);
    expect(back.childCount).toBe(4);
    expect(r.title).toBe('notes');
  });
});

describe('collaboration authority', () => {
  it('rebases independent tracked insertions and propagates a peer decision', async () => {
    const authority = new MemoryCollabAuthority();
    const { doc, version } = await authority.snapshot('review');
    const base = docFromJSON(doc);
    let a = EditorState.create({ doc: base, plugins: [collab({ version, clientID: 'a' })] });
    let b = EditorState.create({ doc: base, plugins: [collab({ version, clientID: 'b' })] });
    a = a.apply(reviewTransaction(a, a.tr.insertText('Alpha',1), 'suggesting','a')!);
    b = b.apply(reviewTransaction(b, b.tr.insertText('Beta',1), 'suggesting','b')!);
    const sync = async (state: EditorState) => {
      for (let i=0;i<5;i++) {
        const updates=await authority.stepsSince('review',getVersion(state));
        if (updates.steps.length) {
          const tr=receiveTransaction(state,updates.steps.map(step=>Step.fromJSON(schema,step)),updates.clientIDs);
          state=state.apply(reviewTransaction(state,tr,'suggesting','local-observer')!);
        }
        const next=sendableSteps(state);
        if (!next) return state;
        await authority.push('review',next.version,next.steps.map(step=>step.toJSON()),next.clientID);
      }
      throw new Error('Review clients did not converge');
    };
    a=await sync(a);
    b=await sync(b);
    a=await sync(a);
    expect(a.doc.eq(b.doc)).toBe(true);
    const changes=pendingChanges(a.doc);
    expect(changes.map(item=>item.change.actor).sort()).toEqual(['a','b']);
    b=b.apply(decideChanges(b,false,changes.find(item=>item.change.actor==='a')!.change.id)!);
    b=await sync(b);
    a=await sync(a);
    expect(a.doc.eq(b.doc)).toBe(true);
    expect(a.doc.textContent).toBe('Beta');
    expect(pendingChanges(a.doc).map(item=>item.change.actor)).toEqual(['b']);
  });

  it('converges two clients editing concurrently', async () => {
    const authority = new MemoryCollabAuthority();
    const { doc, version } = await authority.snapshot('d');
    const base = docFromJSON(doc);
    let a = EditorState.create({ doc: base, plugins: [collab({ version, clientID: 'a' })] });
    let b = EditorState.create({ doc: base, plugins: [collab({ version, clientID: 'b' })] });
    a = a.apply(a.tr.insertText('Hello ', 1));
    b = b.apply(b.tr.insertText('world', 1));
    const sync = async (st: EditorState) => {
      for (let i = 0; i < 5; i++) {
        const pulled = await authority.stepsSince('d', getVersion(st));
        if (pulled.steps.length) st = st.apply(receiveTransaction(st, pulled.steps.map((s) => Step.fromJSON(schema, s)), pulled.clientIDs));
        const send = sendableSteps(st);
        if (!send) return st;
        await authority.push('d', send.version, send.steps.map((s) => s.toJSON()), send.clientID);
      }
      return st;
    };
    a = await sync(a);
    b = await sync(b);
    a = await sync(a);
    expect(a.doc.textContent).toBe(b.doc.textContent);
    expect(a.doc.textContent.length).toBe('Hello world'.length);
    expect((await authority.snapshot('d')).version).toBe(getVersion(a));
  });
});

describe('untrusted document boundaries', () => {
  it('rejects unsupported native versions and invalid page colors', async () => {
    const bundle = { format: 'fuzzypeanut-document', formatVersion: 1, title: 'Draft',
      content: { type: 'doc', attrs: { page: { color: 'invalid;color' } }, content: [{ type: 'paragraph' }] } };
    await expect(nativeFormat.import!(new Blob([JSON.stringify(bundle)]), 'draft.fpdoc')).rejects.toThrow('Invalid page setup');
    await expect(nativeFormat.import!(new Blob([JSON.stringify({ ...bundle, formatVersion: 2 })]), 'draft.fpdoc')).rejects.toThrow();
  });

  it('removes remote images from HTML imports and rejects remote native images', async () => {
    const html = new Blob(['<p>Before<img src="https://example.invalid/photo.png" alt="linked">After</p>']);
    const imported = await htmlFormat.import!(html, 'sample.html');
    expect(JSON.stringify(imported.content)).not.toContain('example.invalid');
    expect(JSON.stringify(imported.content)).toContain('BeforeAfter');
    const bundle = { format: 'fuzzypeanut-document', formatVersion: 1, title: 'Draft',
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'image', attrs: { src: 'https://example.invalid/photo.png' } }] }] } };
    await expect(nativeFormat.import!(new Blob([JSON.stringify(bundle)]), 'draft.fpdoc')).rejects.toThrow('Unsupported image source');
  });
});

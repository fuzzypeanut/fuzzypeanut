import type { DocumentSummary, PersistenceAdapter, RevisionHistoryAdapter } from '../adapters/interfaces';
import { createPresentation } from '../model/defaults';
import { normalize, normalizeSlide, pruneAssets } from '../model/serialize';
import { LocalDraftJournal } from './drafts';
import type { Asset, Presentation, Slide } from '../model/types';

export type Request = <T>(path: string, options?: RequestInit) => Promise<T>;
export interface Summary extends DocumentSummary {
  revision: number;
  updatedAt: string;
  role: Role;
  starred: boolean;
}
type Descriptor = Omit<Presentation, 'slides' | 'assets'> & { slideIds: string[]; assetIds: string[] };
export type Role = 'owner' | 'editor' | 'commenter' | 'viewer';
export type View = 'personal' | 'recent' | 'shared' | 'starred';
export type Grant = ({ recipient: string } | { groupId: string }) & { role: Exclude<Role, 'owner'>; displayName?: string; disambiguator?: string };
export type Review = {id: string; actor: string; body: string; parent: string | null; objectId: string | null; resolved: boolean};
export type Selection = {slideId: string; objectIds: string[]};
export type Peer = {actor: string; selection: Selection};
type Part = { key: string; body: unknown } | {key: string; objects: {id: string; value: unknown}[]};
type Head = { id: string; revision: number };
type AssetDescriptor = Omit<Asset, 'data'> & { chunks: number };
const blockSize = 900_000;
const maximumRequest = 2_700_000;
const path = '/decks';

function descriptor(doc: Presentation): Descriptor {
  const { slides, assets, ...rest } = doc;
  return { ...rest, meta: { ...rest.meta, modified: rest.meta.created }, slideIds: slides.map(slide => slide.id), assetIds: Object.keys(assets) };
}

const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function slidePart(slide: Slide, previous?: Slide): Part | undefined {
  const key = 'slide:' + slide.id;
  if (slide === previous || equal(slide, previous)) return;
  if (previous) {
    const {elements, ...properties} = slide;
    const {elements: old, ...oldProperties} = previous;
    if (equal(properties, oldProperties) && elements.length === old.length
      && elements.every((element, index) => element.id === old[index].id)) {
      return {key, objects: elements.flatMap((element, index) =>
        equal(element, old[index]) ? [] : [{id: element.id, value: element}])};
    }
  }
  return {key, body: slide};
}

function assetParts(asset: Asset): Part[] {
  const { data, ...meta } = asset;
  const chunks = Math.ceil(data.length / blockSize);
  return [
    { key: 'asset:' + asset.id, body: { ...meta, chunks } },
    ...Array.from({ length: chunks }, (_, index) => ({
      key: `chunk:${asset.id}:${index}`,
      body: data.slice(index * blockSize, (index + 1) * blockSize),
    })),
  ];
}

export class HostedPresentations implements PersistenceAdapter, RevisionHistoryAdapter {
  private observed = new Map<string, { revision: number; doc: Presentation }>();
  private pending = new Map<string, { body: string; revision?: number }>();
  private queue = Promise.resolve();

  constructor(private readonly request: Request, private readonly organization: string, private readonly actor: string) {}

  draft(id: string, onError: () => void) {
    return new LocalDraftJournal(this.request, this.organization, this.actor, id, onError);
  }

  private async write(command: object, revision?: number): Promise<Head> {
    const replay = JSON.stringify(command);
    let receipt = this.pending.get(replay);
    if (!receipt) {
      const body = JSON.stringify({ ...command, requestId: crypto.randomUUID() });
      if (new TextEncoder().encode(body).length > maximumRequest) {
        throw new Error('This change exceeds the size limit. Make smaller edits and try again.');
      }
      receipt = { body, revision };
      this.pending.set(replay, receipt);
    }
    try {
      return await this.request<Head>(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(receipt.revision ? { 'If-Match': '"' + receipt.revision + '"' } : {}) },
      body: receipt.body,
      }).then(response => { this.pending.delete(replay); return response; });
    } catch (failure) {
      const status = (failure as {status?: number})?.status;
      if (status && status >= 400 && status < 500) this.pending.delete(replay);
      throw failure;
    }
  }

  async page(q = '', sort = 'recent', offset = 0, view: View = 'recent') {
    return this.request<{ items: Summary[]; next: number | null }>(
      path + '?' + new URLSearchParams({ q, sort, offset: String(offset), view }),
    );
  }

  async list(docId?: string): Promise<any> {
    if (!docId) return (await this.page()).items.map(item => ({ ...item, modified: item.updatedAt }));
    const result = await this.request<{ items: { revision: number; changedAt: string; operation: string }[] }>(
      path + '?' + new URLSearchParams({ id: docId, history: 'true' }),
    );
    return result.items.map(item => ({
      id: String(item.revision), docId, created: item.changedAt,
      label: item.operation === 'save' ? 'Autosave' : item.operation,
      slideCount: this.observed.get(docId)?.doc.slides.length ?? 0,
    }));
  }

  private part<T>(id: string, part: string, at: number) {
    return this.request<T>(path + '?' + new URLSearchParams({ id, part, at: String(at) }));
  }

  private async assets(id: string, ids: string[], revision: number) {
    const assets: Record<string, Asset> = {};
    for (const assetId of ids) {
      const { chunks, ...meta } = await this.part<AssetDescriptor>(id, 'asset:' + assetId, revision);
      if (!Number.isInteger(chunks) || chunks < 1 || chunks > 30) throw new Error('Invalid stored image.');
      const blocks: string[] = [];
      for (let i = 0; i < chunks; i++) blocks.push(await this.part(id, `chunk:${assetId}:${i}`, revision));
      assets[assetId] = { ...meta, data: blocks.join('') };
    }
    return assets;
  }

  async thumbnail(item: Summary): Promise<Presentation> {
    const meta = await this.part<Descriptor>(item.id, 'meta', item.revision);
    const slide = await this.part<Slide>(item.id, 'slide:' + meta.slideIds[0], item.revision);
    const bare = normalize({ ...meta, id: item.id, title: item.title, slides: [slide], assets: {} });
    const ids = new Set<string>();
    for (const page of [slide, ...bare.layouts, ...bare.masters]) {
      if (page.background?.image) ids.add(page.background.image);
      for (const element of page.elements) if (element.type === 'image') ids.add(element.assetId);
    }
    return normalize({ ...bare, assets: await this.assets(item.id, meta.assetIds.filter(id => ids.has(id)), item.revision) });
  }

  summary(id: string) {
    return this.request<Summary>(path + '?' + new URLSearchParams({id}));
  }

  recipients(id: string, query: string, cursor: string | undefined, signal: AbortSignal) {
    return this.request<import('../../../design-system/src/RecipientPicker.svelte').RecipientPage>(path+'/'+id+'/recipients',{
      method:'POST',headers:{'Content-Type':'application/json'},signal,body:JSON.stringify({query,cursor}),
    });
  }

  grants(id: string) {
    return this.request<{entries: Grant[]}>(path + '?' + new URLSearchParams({id, grants: 'true'}));
  }

  share(id: string, grant: ({recipient: string} | {groupId: string}) & {role: Grant['role'] | 'revoked'}) {
    return this.write({operation: 'share', id, grant});
  }

  comments(id: string, slide: string) {
    return this.request<{items: Review[]}>(path + '?' + new URLSearchParams({id, comments: slide}));
  }

  comment(id: string, comment: {id: string; slideId?: string; objectId?: string; parent?: string; body?: string; resolved?: boolean}) {
    return this.write({operation: 'comment', id, comment});
  }

  star(id: string, starred: boolean) {
    return this.write({operation: 'star', id, starred});
  }

  async restore(id: string, restore: number) {
    const head = await this.summary(id);
    await this.write({operation: 'restore', id, restore}, head.revision);
    return this.load(id);
  }

  revision(id: string) { return this.observed.get(id)?.revision; }

  async live(id: string, selection: Selection) {
    const revision = this.revision(id);
    return this.request<{revision: number; role: Role; peers: Peer[]; parts: string[]; reset: boolean}>(
      path + '?' + new URLSearchParams({id, sync: 'true', ...(revision ? {at: String(revision)} : {})}),
      {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(selection)},
    );
  }

  async refresh(id: string, revision: number, keys: string[], reset: boolean, accept: () => boolean) {
    const previous = this.observed.get(id);
    if (!previous || previous.revision >= revision) return;
    let doc: Presentation;
    if (reset || keys.some(key => !key.startsWith('slide:'))) {
      doc = await this.load(id, String(revision));
    } else {
      const slides = await Promise.all(previous.doc.slides.map(slide =>
        keys.includes('slide:' + slide.id) ? this.part<Slide>(id, 'slide:' + slide.id, revision)
          .then(part => normalizeSlide(part, previous.doc.layouts)) : slide));
      const head = await this.summary(id);
      if (head.revision !== revision) return;
      doc = {...previous.doc, title: head.title, slides};
    }
    if (this.observed.get(id) !== previous || !accept()) return;
    this.observed.set(id, {doc, revision});
    return doc;
  }

  async load(id: string, version?: string): Promise<Presentation> {
    const item = await this.summary(id);
    const at = version ? Number(version) : item.revision;
    const meta = await this.part<Descriptor>(id, 'meta', at);
    const slides: Slide[] = [];
    // Pin all parts to a single revision and keep I/O bounded for large decks.
    for (let cursor = 0; cursor < meta.slideIds.length; cursor += 8) {
      slides.push(...await Promise.all(meta.slideIds.slice(cursor, cursor + 8).map(slide => this.part<Slide>(id, 'slide:' + slide, at))));
    }
    const doc = normalize({ ...meta, id, title: version ? meta.title : item.title, slides, assets: await this.assets(id, meta.assetIds, at) });
    if (!version) this.observed.set(id, { revision: at, doc });
    return doc;
  }

  async create(doc = createPresentation(), label = 'Saved version'): Promise<any> {
    if (this.observed.has(doc.id)) {
      await this.save(doc);
      const revision = this.observed.get(doc.id)!.revision;
      return { id: String(revision), docId: doc.id, created: new Date().toISOString(), label, slideCount: doc.slides.length };
    }
    const created = { ...doc, id: crypto.randomUUID() };
    const cleaned = pruneAssets(created);
    await this.write({ operation: 'create', id: cleaned.id, title: cleaned.title, slideCount: cleaned.slides.length,
      parts: [{ key: 'meta', body: descriptor(cleaned) }, ...cleaned.slides.map(slide => ({ key: 'slide:' + slide.id, body: slide })),
        ...Object.values(cleaned.assets).flatMap(assetParts)],
    });
    this.observed.set(cleaned.id, { revision: 1, doc: cleaned });
    return cleaned;
  }

  save(doc: Presentation): Promise<void> {
    const task = this.queue.then(() => this.saveChanges(pruneAssets(doc)));
    this.queue = task.catch(() => {});
    return task;
  }

  private async saveChanges(doc: Presentation) {
    const previous = this.observed.get(doc.id);
    if (!previous) throw new Error('Open this presentation in its own tab before editing.');
    const actions: Part[] = [];
    const old = previous.doc;
    const oldSlides = new Map(old.slides.map(slide => [slide.id, slide]));
    for (const slide of doc.slides) {
      const change = slidePart(slide, oldSlides.get(slide.id));
      if (change) actions.push(change);
      oldSlides.delete(slide.id);
    }
    for (const id of oldSlides.keys()) actions.push({ key: 'slide:' + id, body: null });
    const meta = descriptor(doc);
    const oldMeta = descriptor(old);
    const newAssets = Object.values(doc.assets).filter(asset => !equal(old.assets[asset.id], asset));
    // Upload large assets in parts before the revision that references them.
    // A failed upload never points the live deck at an incomplete asset.
    let revision = previous.revision;
    let uninterrupted = true;
    for (const asset of newAssets) {
      for (const part of assetParts(asset)) {
        const result = await this.write({ operation: 'save', id: doc.id, parts: [part] }, revision);
        uninterrupted &&= result.revision === revision + 1;
        revision = result.revision;

      }
    }
    if (JSON.stringify(meta) !== JSON.stringify(oldMeta)) actions.push({ key: 'meta', body: meta });
    if (!actions.length) return;
    const next = await this.write({
      operation: 'save', id: doc.id, parts: actions,
      ...(doc.title !== old.title ? {title: doc.title} : {}),
      ...(doc.slides.length !== old.slides.length ? {slideCount: doc.slides.length} : {}),
    }, uninterrupted ? revision : previous.revision);
    // If another writer committed in between, hold the old revision as the
    // synchronization cursor. Retrying a newer local edit then fails safely on overlap.
    this.observed.set(doc.id, { doc, revision: uninterrupted && next.revision === revision + 1 ? next.revision : previous.revision });
  }

  async rename(item: Summary, title: string) {
    await this.write({ operation: 'rename', id: item.id, title }, item.revision);
  }
  async duplicate(item: Summary) {
    return this.write({ operation: 'duplicate', id: crypto.randomUUID(), title: (item.title + ' (copy)').slice(0, 160), source: item.id });
  }
  async remove(id: string, knownRevision?: number) {
    const revision = knownRevision ?? (await this.request<Summary>(path + '?id=' + encodeURIComponent(id))).revision;
    await this.write({ operation: 'delete', id }, revision);
    this.observed.delete(id);
  }
}

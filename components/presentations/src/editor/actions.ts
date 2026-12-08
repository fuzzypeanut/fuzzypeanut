/** User-level actions shared by menus, toolbar, context menus and shortcuts. */
import { ed } from './store.svelte';
import * as C from '../model/commands';
import type { AlignMode, OrderOp } from '../model/commands';
import type { Asset, ChartKind, Paragraph, Presentation, RunStyle, ShapeKind, Slide, SlideElement } from '../model/types';
import { createChart, createImage, createLine, createPresentation, createShape, createTable, createTextBox, structuredCloneSafe } from '../model/defaults';
import { elementBounds, unionRect } from '../model/geometry';
import { applyParagraphProps, orderRange } from '../model/text';
import { isEmbeddedRaster, uid } from '../model/util';
import { adapters, blobToDataUrl } from '../adapters/local';
import { deserialize, pruneAssets, serialize } from '../model/serialize';
import { FORMATS, formatForFile } from '../io/formats';
import type { FidelityIssue } from '../adapters/interfaces';

/* ------------------------------------------------------------- helpers */

export function download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export function safeFileName(title: string): string {
  return (title || 'presentation').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 120);
}

function pickFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.style.display = 'none';
    input.onchange = () => {
      resolve(input.files?.[0] ?? null);
      input.remove();
    };
    document.body.appendChild(input);
    input.click();
  });
}

const center = () => ({ x: ed.doc.size.w / 2, y: ed.doc.size.h / 2 });

function addAndSelect(label: string, els: SlideElement[]) {
  if (ed.exec(label, C.addElements(ed.ref, els))) {
    ed.select(els.map((e) => e.id));
    ed.tool = { kind: 'select' };
  }
}

/* ------------------------------------------------------------- slides */

export function newSlide(layoutId?: string) {
  const current = ed.slide;
  const layouts = ed.doc.layouts;
  // Default: "Title and body" after a title slide, else same layout as current.
  let lid = layoutId;
  if (!lid) {
    const cur = layouts.find((l) => l.id === current.layoutId);
    lid = cur && layouts.indexOf(cur) === 0 ? (layouts[2] ?? layouts[0]).id : (cur ?? layouts[0]).id;
  }
  const id = uid('slide');
  if (ed.mode === 'master') exitMaster();
  if (ed.exec('New slide', C.addSlide(lid, current.id, id))) ed.goToSlide(id);
}

export function duplicateSlides() {
  const ids = ed.selectedSlideIds.length ? ed.selectedSlideIds : [ed.slide.id];
  const newIds = ids.map(() => uid('slide'));
  if (ed.exec(ids.length > 1 ? 'Duplicate slides' : 'Duplicate slide', C.duplicateSlides(ids, newIds))) ed.goToSlide(newIds[newIds.length - 1]);
}

export function deleteSlides() {
  const ids = ed.selectedSlideIds.length ? ed.selectedSlideIds : [ed.slide.id];
  const idx = ed.slideIndex;
  if (ed.exec(ids.length > 1 ? 'Delete slides' : 'Delete slide', C.deleteSlides(ids))) {
    const s = ed.doc.slides[Math.min(idx, ed.doc.slides.length - 1)];
    ed.currentSlideId = '';
    ed.goToSlide(s.id);
  }
}

export function moveSelectedSlides(delta: number) {
  const ids = ed.selectedSlideIds.length ? ed.selectedSlideIds : [ed.slide.id];
  const idxs = ids.map((id) => ed.doc.slides.findIndex((s) => s.id === id)).sort((a, b) => a - b);
  const to = delta < 0 ? idxs[0] - 1 : idxs[0] + 1;
  if (to < 0 || idxs[idxs.length - 1] + delta >= ed.doc.slides.length) return;
  ed.exec('Move slide', C.moveSlides(ids, to));
}

export function toggleHidden() {
  const ids = ed.selectedSlideIds.length ? ed.selectedSlideIds : [ed.slide.id];
  const hide = !ed.doc.slides.find((s) => s.id === ids[0])?.hidden;
  ed.exec(hide ? 'Skip slide' : 'Unskip slide', C.setSlideProps(ids, { hidden: hide }));
}

export function applyLayout(layoutId: string) {
  const ids = ed.selectedSlideIds.length ? ed.selectedSlideIds : [ed.slide.id];
  ed.exec('Apply layout', C.applyLayout(ids, layoutId));
  ed.fixSelection();
}

/* ------------------------------------------------------------ masters */

export function enterMaster(target?: { kind: 'master' | 'layout'; id: string }) {
  ed.endEdit();
  ed.selection = [];
  ed.mode = 'master';
  ed.masterTarget = target ?? { kind: 'layout', id: ed.slide.layoutId };
}

export function exitMaster() {
  ed.endEdit();
  ed.selection = [];
  ed.mode = 'slides';
  ed.masterTarget = null;
}

export function addLayout() {
  const id = uid('layout');
  const masterId = ed.doc.masters[0].id;
  const copy = ed.masterTarget?.kind === 'layout' ? ed.masterTarget.id : undefined;
  const name = copy ? `${ed.doc.layouts.find((l) => l.id === copy)?.name ?? 'Layout'} copy` : 'Custom layout';
  if (ed.exec('New layout', C.addLayout(masterId, name, copy, id))) enterMaster({ kind: 'layout', id });
}

export function deleteLayout(id: string) {
  if (ed.doc.layouts.length <= 1) return ed.toast('A presentation needs at least one layout.', 'error');
  const used = ed.doc.slides.filter((s) => s.layoutId === id).length;
  if (used && !confirm(`${used} slide(s) use this layout. They will switch to the first layout. Continue?`)) return;
  ed.exec('Delete layout', C.deleteLayout(id));
  enterMaster({ kind: 'layout', id: ed.doc.layouts[0].id });
}

/* ------------------------------------------------------------ insert */

export function insertTextBox() {
  const c = center();
  const el = createTextBox(c.x - 150, c.y - 25, 300, 50, '');
  addAndSelect('Insert text box', [el]);
  ed.beginEdit(el.id);
}

export function insertShape(kind: ShapeKind) {
  const c = center();
  addAndSelect('Insert shape', [createShape(kind, c.x - 80, c.y - 60, 160, 120)]);
}

export function insertLine(arrow: boolean) {
  const c = center();
  addAndSelect(arrow ? 'Insert arrow' : 'Insert line', [createLine(c.x - 120, c.y, c.x + 120, c.y, arrow ? { endArrow: 'triangle' } : {})]);
}

export function insertTable(rows = 3, cols = 3) {
  const w = Math.min(ed.doc.size.w - 120, cols * 140);
  const t = createTable(0, 0, rows, cols, w);
  t.x = (ed.doc.size.w - t.w) / 2;
  t.y = (ed.doc.size.h - t.h) / 2;
  addAndSelect('Insert table', [t]);
}

export function insertChart(kind: ChartKind) {
  const c = center();
  const ch = createChart(c.x - 240, c.y - 150, 480, 300, kind);
  if (kind === 'pie') {
    ch.series = [{ name: 'Share', color: 'theme:accent1', values: [42, 26, 18, 14] }];
    ch.categories = ['North', 'South', 'East', 'West'];
    ch.dataLabels = true;
  }
  addAndSelect('Insert chart', [ch]);
}

export function imageSize(src: string): Promise<{ w: number; h: number }> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ w: img.naturalWidth || 400, h: img.naturalHeight || 300 });
    img.onerror = () => resolve({ w: 400, h: 300 });
    img.src = src;
  });
}

export async function assetFromBlob(blob: Blob, name?: string): Promise<Asset> {
  if (blob.size > 16 * 1024 * 1024 || !/^image\/(png|jpeg|gif|webp|bmp)$/.test(blob.type)) {
    throw new Error('Use a PNG, JPEG, GIF, WebP or BMP image up to 16 MiB.');
  }
  const data = await blobToDataUrl(blob);
  if (!isEmbeddedRaster(data)) throw new Error('Invalid image.');
  const { w, h } = await imageSize(data);
  return { id: uid('asset'), mime: blob.type || 'image/png', data, w, h, name };
}

export async function insertImageBlob(blob: Blob, name?: string, at?: { x: number; y: number }) {
  if (!blob.type.startsWith('image/')) return ed.toast('That file is not an image.', 'error');
  const asset = await assetFromBlob(blob, name).catch(error => { ed.toast(error.message, 'error'); return null; });
  if (!asset) return;
  const maxW = ed.doc.size.w * 0.6;
  const maxH = ed.doc.size.h * 0.6;
  // Large images shrink to fit; tiny ones (icons, pixels) grow to a usable size.
  const fit = Math.min(maxW / asset.w, maxH / asset.h);
  const s = Math.max(asset.w, asset.h) < 64 ? Math.min(fit, 160 / Math.max(asset.w, asset.h)) : Math.min(1, fit);
  const w = asset.w * s;
  const h = asset.h * s;
  const p = at ?? center();
  const el = createImage(asset.id, p.x - w / 2, p.y - h / 2, w, h);
  ed.exec('Insert image', (d) => {
    C.addAsset(asset)(d);
    C.addElements(ed.ref, [el])(d);
  });
  ed.select([el.id]);
}

export async function insertImageFromFile() {
  const f = await pickFile('image/*');
  if (f) await insertImageBlob(f, f.name);
}

export async function insertImageFromUrl(url: string) {
  if (fileHost) return ed.toast('Upload the image file to add it to this presentation.', 'error');
  try {
    const res = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    await insertImageBlob(blob, url.split('/').pop());
  } catch (e) {
    ed.toast(`Could not load the image (${(e as Error).message}). The server may not allow it.`, 'error');
  }
}

export async function replaceImage() {
  const el = ed.selected.find((e) => e.type === 'image');
  if (!el) return;
  const f = await pickFile('image/*');
  if (!f) return;
  const asset = await assetFromBlob(f, f.name).catch(error => { ed.toast(error.message, 'error'); return null; });
  if (!asset) return;
  ed.exec('Replace image', (d) => {
    C.addAsset(asset)(d);
    C.updateElements(ed.ref, [el.id], (e) => {
      if (e.type !== 'image') return;
      e.assetId = asset.id;
      e.crop = { l: 0, t: 0, r: 0, b: 0 };
      e.h = e.w * (asset.h / asset.w);
    })(d);
  });
}

export async function setBackgroundImage() {
  const f = await pickFile('image/*');
  if (!f) return;
  const asset = await assetFromBlob(f, f.name).catch(error => { ed.toast(error.message, 'error'); return null; });
  if (!asset) return;
  const ref = ed.mode === 'master' && ed.masterTarget ? ed.masterTarget : ed.ref;
  const cur = currentBackground();
  ed.exec('Background image', (d) => {
    C.addAsset(asset)(d);
    C.setBackground(ref, { color: cur.color, image: asset.id, fit: 'cover' })(d);
  });
}

export function currentBackground() {
  const d = ed.doc;
  if (ed.mode === 'master' && ed.masterTarget) {
    if (ed.masterTarget.kind === 'master') return d.masters.find((m) => m.id === ed.masterTarget!.id)!.background;
    const l = d.layouts.find((x) => x.id === ed.masterTarget!.id);
    return l?.background ?? d.masters.find((m) => m.id === l?.masterId)?.background ?? d.masters[0].background;
  }
  const s = ed.slide;
  const l = d.layouts.find((x) => x.id === s.layoutId);
  return s.background ?? l?.background ?? d.masters.find((m) => m.id === l?.masterId)?.background ?? d.masters[0].background;
}

/* ---------------------------------------------------------- clipboard */

interface Clip { kind: 'elements'; elements: SlideElement[]; assets: Presentation['assets']; from: string; pasteCount: number }
interface SlideClip { kind: 'slides'; slides: Slide[]; assets: Presentation['assets'] }
let clipboard: Clip | SlideClip | null = null;
export const CLIP_MIME = 'web application/x-fp-slides';

function assetsFor(els: SlideElement[]) {
  const out: Presentation['assets'] = {};
  for (const e of els) if (e.type === 'image' && ed.doc.assets[e.assetId]) out[e.assetId] = ed.doc.assets[e.assetId];
  return out;
}

export function clipboardPayload(): string | null {
  if (ed.focusArea === 'slides') {
    const slides = ed.doc.slides.filter((s) => ed.selectedSlideIds.includes(s.id));
    clipboard = { kind: 'slides', slides: structuredCloneSafe(slides), assets: assetsFor(slides.flatMap((s) => s.elements)) };
  } else {
    const els = ed.selected;
    if (!els.length) return null;
    clipboard = { kind: 'elements', elements: structuredCloneSafe(els), assets: assetsFor(els), from: ed.ref.id, pasteCount: 0 };
  }
  return JSON.stringify(clipboard);
}

export function copy(): string | null {
  return clipboardPayload();
}

export function cut() {
  const payload = clipboardPayload();
  if (!payload) return null;
  if (clipboard?.kind === 'slides') deleteSlides();
  else deleteSelection('Cut');
  return payload;
}

export function paste(json?: string | null) {
  let clip = clipboard;
  if (json) {
    try {
      clip = JSON.parse(json);
    } catch {
      /* ignore */
    }
  }
  if (!clip) return false;
  if (clip.kind === 'slides') {
    const at = ed.slideIndex + 1;
    const ids = clip.slides.map(() => uid('slide'));
    const layoutIds = new Set(ed.doc.layouts.map((l) => l.id));
    const slides = clip.slides.map((s) => (layoutIds.has(s.layoutId) ? s : { ...s, layoutId: ed.doc.layouts[0].id }));
    const assets = clip.assets;
    if (ed.exec('Paste slides', (d) => {
      Object.values(assets).forEach((a) => C.addAsset(a)(d));
      C.insertSlides(slides, at, ids)(d);
    })) ed.goToSlide(ids[ids.length - 1]);
    return true;
  }
  const c = clip as Clip;
  const same = c.from === ed.ref.id;
  if (clipboard && clipboard.kind === 'elements') clipboard.pasteCount++;
  const offset = same ? 12 * (clipboard?.kind === 'elements' ? clipboard.pasteCount : 1) : 0;
  const out: string[] = [];
  const assets = c.assets;
  ed.exec('Paste', (d) => {
    Object.values(assets).forEach((a) => C.addAsset(a)(d));
    C.pasteElements(ed.ref, c.elements, offset, out)(d);
  });
  ed.select(out);
  return true;
}

export function pastePlainText(text: string) {
  const c = center();
  const el = createTextBox(c.x - 200, c.y - 30, 400, 60, text);
  addAndSelect('Paste text', [el]);
  ed.autoSize(el.id, null);
}

/* ---------------------------------------------------------- elements */

export function deleteSelection(label = 'Delete') {
  const ids = ed.selection.filter((id) => !ed.elements.find((e) => e.id === id)?.locked);
  if (!ids.length) return;
  ed.endEdit(false);
  ed.exec(label, C.deleteElements(ed.ref, ids));
  ed.selection = [];
}

export function duplicateSelection() {
  if (!ed.selection.length) return duplicateSlides();
  const out: string[] = [];
  ed.exec('Duplicate', C.pasteElements(ed.ref, ed.selected, 12, out));
  ed.select(out);
}

export function selectAll() {
  ed.select(ed.elements.map((e) => e.id));
}

export function nudge(dx: number, dy: number) {
  const ids = ed.selected.filter((e) => !e.locked).map((e) => e.id);
  if (!ids.length) return;
  ed.exec('Move', C.moveElements(ed.ref, ids, dx, dy), { coalesce: `nudge:${ids.join(',')}` });
}

export function order(op: OrderOp) {
  if (ed.selection.length) ed.exec('Order', C.reorder(ed.ref, ed.selection, op));
}

export function alignSel(mode: AlignMode) {
  if (!ed.selection.length) return;
  const toSlide = ed.selected.filter((e, i, a) => !e.groupId || a.findIndex((x) => x.groupId === e.groupId) === i).length < 2;
  ed.exec('Align', C.align(ed.ref, ed.selection, mode, toSlide));
}

export function distributeSel(axis: 'h' | 'v') {
  ed.exec('Distribute', C.distribute(ed.ref, ed.selection, axis));
}

export function groupSel() {
  if (ed.selection.length < 2) return;
  ed.exec('Group', C.group(ed.ref, ed.selection));
}

export function ungroupSel() {
  if (!ed.selected.some((e) => e.groupId)) return;
  ed.exec('Ungroup', C.ungroup(ed.ref, ed.selection));
}

export function rotateSel(deg: number) {
  ed.exec('Rotate', C.updateElements(ed.ref, ed.selection, (e) => {
    e.rotation = (((e.rotation + deg) % 360) + 360) % 360;
  }));
}

export function flipSel(axis: 'h' | 'v') {
  ed.exec('Flip', C.flip(ed.ref, ed.selection, axis));
}

export function selectionBounds() {
  return unionRect(ed.selected.map(elementBounds));
}

/* -------------------------------------------------------------- text */

type StylePatch = { [K in keyof RunStyle]?: RunStyle[K] | null };

export function formatText(patch: StylePatch) {
  if (ed.editing) {
    ed.applyRunStyleToEditing(patch);
    return;
  }
  const ids = ed.selected.filter((e) => e.type === 'shape' || e.type === 'table').map((e) => e.id);
  if (!ids.length) return;
  ed.exec('Format text', C.styleText(ed.ref, ids, patch));
  ids.forEach((id) => {
    ed.autoSize(id, null);
    ed.refit(id);
  });
}

export function toggleStyle(key: 'bold' | 'italic' | 'underline' | 'strike') {
  formatText({ [key]: ed.textStyle[key] ? null : true });
}

export function formatParagraph(patch: Partial<Paragraph> | ((p: Paragraph) => Partial<Paragraph>)) {
  const body = ed.editingBody;
  const edState = ed.editing;
  if (body && edState) {
    ed.updateTextRange();
    const range = ed.textRange ? orderRange(ed.textRange) : null;
    let next = body;
    const r = range ?? { start: { p: 0, o: 0 }, end: { p: body.paragraphs.length - 1, o: 0 } };
    for (let i = r.start.p; i <= r.end.p; i++) {
      const p = typeof patch === 'function' ? patch(body.paragraphs[i]) : patch;
      next = applyParagraphProps(next, { start: { p: i, o: 0 }, end: { p: i, o: 0 } }, p);
    }
    ed.exec('Format paragraph', C.setText(ed.ref, edState.id, next, edState.cell ?? undefined));
    ed.history.seal();
    ed.rerenderText(next, ed.textRange);
    ed.autoSize(edState.id, edState.cell ?? null);
    return;
  }
  const ids = ed.selected.filter((e) => e.type === 'shape' || e.type === 'table').map((e) => e.id);
  if (!ids.length) return;
  if (typeof patch === 'function') {
    ed.exec('Format paragraph', C.updateElements(ed.ref, ids, (e) => {
      const each = (b: any) => ({ ...b, paragraphs: b.paragraphs.map((p: Paragraph) => ({ ...p, ...patch(p) })) });
      if (e.type === 'shape') e.text = each(e.text);
      if (e.type === 'table') e.rows.forEach((row) => row.cells.forEach((c) => (c.text = each(c.text))));
    }));
  } else ed.exec('Format paragraph', C.styleParagraphs(ed.ref, ids, patch));
  ids.forEach((id) => {
    ed.autoSize(id, null);
    ed.refit(id);
  });
}

export function toggleList(kind: 'bullet' | 'number') {
  const cur = ed.paragraph?.list;
  formatParagraph({ list: cur === kind ? null : kind });
}

export function indent(delta: number) {
  formatParagraph((p) => ({ level: Math.max(0, Math.min(4, (p.level ?? 0) + delta)) }));
}

export function clearFormatting() {
  if (ed.editing) {
    ed.applyRunStyleToEditing({ bold: null, italic: null, underline: null, strike: null, color: null, highlight: null, size: null, font: null, baseline: null });
    return;
  }
  ed.exec('Clear formatting', C.clearTextFormatting(ed.ref, ed.selection));
}

export function setLink(url: string | null) {
  if (ed.editing) {
    ed.applyRunStyleToEditing({ link: url });
    return;
  }
  ed.exec(url ? 'Insert link' : 'Remove link', C.updateElements(ed.ref, ed.selection, { link: url }));
}

/* -------------------------------------------------------------- view */

export function setZoom(z: number | null) {
  ed.zoom = z === null ? null : Math.max(0.1, Math.min(4, z));
}

export function zoomBy(f: number) {
  setZoom((ed.zoom ?? ed.effectiveZoom) * f);
}

export function present(mode: 'show' | 'presenter', fromStart = false) {
  ed.endEdit();
  const visible = ed.doc.slides.filter((s) => !s.hidden);
  if (!visible.length) return ed.toast('Every slide is skipped. Unskip a slide to present.', 'error');
  const index = fromStart ? 0 : ed.slideIndex;
  ed.presenting = { mode, index };
}

/* -------------------------------------------------------------- files */

let fileHost: { create(doc?: Presentation): Promise<void>; open(id: string): void; library(): void } | undefined;
export function configureFileHost(host: typeof fileHost) {
  fileHost = host;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
}
export const isHosted = () => !!fileHost;
export async function returnToLibrary() {
  if ((ed.saveState === 'unsaved' || ed.saveState === 'saving') && !(await saveNow())) return;
  if (ed.saveState === 'error') {
    ed.toast('Download a recovery copy or retry saving before leaving.', 'error');
    return;
  }
  fileHost?.library();
}
export async function recoverCopy() {
  const doc = pruneAssets(ed.doc);
  download(new Blob([serialize(doc)], { type: 'application/json' }), safeFileName(doc.title) + '.fpslides.json');
}
export function reloadPresentation() { fileHost?.open(ed.doc.id); }

let saveTimer: ReturnType<typeof setTimeout> | null = null;

export function cancelScheduledSave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
}

export function scheduleSave() {
  ed.saveState = 'unsaved';
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 800);
}

export async function saveNow() {
  if (ed.readOnly) return true;
  cancelScheduledSave();
  const original = ed.doc;
  const version = ed.version;
  ed.saveState = 'saving';
  try {
    // Unused images stay in memory (undo may need them) but are not stored.
    const doc = pruneAssets({ ...original, meta: { ...original.meta, modified: new Date().toISOString() } });
    await adapters().persistence.save(doc);
    if (ed.doc.id !== doc.id) return true;
    if (!fileHost) localStorage.setItem('fp-last-doc', doc.id);
    if (ed.version === version) ed.saveState = 'saved';
    return true;
  } catch (e) {
    if (ed.doc.id === original.id && ed.version === version) {
      console.error(e);
      ed.saveState = 'error';
    }
    return false;
  }
}

export async function newPresentation() {
  if (!(await saveNow())) return;
  if (fileHost) return fileHost.create();
  ed.replaceDoc(createPresentation());
  await saveNow();
}

export async function openDocument(id: string) {
  if (!(await saveNow())) return;
  if (fileHost) return fileHost.open(id);
  const doc = await adapters().persistence.load(id);
  if (!doc) return ed.toast('That presentation could not be found.', 'error');
  ed.replaceDoc(doc);
}

export async function openFile() {
  const f = await pickFile('.pptx,.odp,.json,.fpslides,application/json');
  if (f) await importFile(f);
}

export async function importFile(f: File) {
  const fmt = formatForFile(f.name);
  if (!fmt?.import) return ed.toast(`Unsupported file type: ${f.name}`, 'error');
  try {
    if (!(await saveNow())) return;
    if (f.size > 32 * 1024 * 1024) throw new Error('This presentation file exceeds 32 MiB.');
    const { doc, issues } = await fmt.import(await f.arrayBuffer(), f.name);
    if (fileHost) { await fileHost.create(doc); return; }
    ed.replaceDoc(doc);
    await saveNow();
    if (issues.length) ed.dialog = { kind: 'report', data: { title: `Imported ${f.name}`, issues } };
    else ed.toast(`Opened ${f.name}`);
  } catch (e) {
    console.error(e);
    ed.toast(`Could not open ${f.name}: ${(e as Error).message}`, 'error');
  }
}

export async function exportAs(formatId: string) {
  const fmt = FORMATS.find((f) => f.id === formatId);
  if (!fmt?.export) return;
  ed.endEdit();
  try {
    const { blob, filename, issues } = await fmt.export(ed.doc);
    download(blob, filename);
    if (issues.some((i) => i.severity !== 'info')) ed.dialog = { kind: 'report', data: { title: `Exported ${filename}`, issues } };
    else ed.toast(`Downloaded ${filename}`);
  } catch (e) {
    console.error(e);
    ed.toast(`Export failed: ${(e as Error).message}`, 'error');
  }
}

export function loadJson(json: string) {
  ed.replaceDoc(deserialize(json));
}

export function toJson(): string {
  return serialize(ed.doc);
}

export async function saveVersion(label = 'Named version') {
  await adapters().revisions.create(ed.doc, label);
  ed.toast('Version saved');
}

export async function restoreVersion(revId: string) {
  const doc = await adapters().revisions.load(ed.doc.id, revId);
  if (!doc) return;
  // Restoring is itself undoable.
  ed.exec('Restore version', (d) => {
    Object.assign(d, structuredCloneSafe({ ...doc, id: d.id }));
  });
  ed.fixSelection();
  ed.toast('Version restored');
}

export function printDoc(notes = false) {
  ed.endEdit();
  window.dispatchEvent(new CustomEvent('fp-print', { detail: { notes } }));
}

export function reportIssues(title: string, issues: FidelityIssue[]) {
  ed.dialog = { kind: 'report', data: { title, issues } };
}

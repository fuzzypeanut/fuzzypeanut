/**
 * Editing commands. Each command is a plain function that mutates an Immer draft
 * of the Presentation. The History wraps them with produceWithPatches, so every
 * command is undoable, emits patches for collaboration, and is unit-testable
 * without any UI (see tests/commands.test.ts).
 */
import type {
  Animation, Background, ContainerRef, Layout, LineElement, Paragraph, Presentation, RunStyle, Slide, SlideElement,
  TableCell, TableElement, TextBody, Theme, Transition,
} from './types';
import { connectionSite, elementBounds, lineFromEnds, unionRect } from './geometry';
import { slideFromLayout, structuredCloneSafe, tableCell } from './defaults';
import { applyParagraphProps, applyRunStyle, clearFormatting, isEmptyBody } from './text';
import { uid } from './util';

export type Recipe = (d: Presentation) => void;

/* --------------------------------------------------------------- lookup */

export function findSlide(d: Presentation, id: string): Slide | undefined {
  return d.slides.find((s) => s.id === id);
}

export function containerElements(d: Presentation, ref: ContainerRef): SlideElement[] {
  const c = ref.kind === 'slide' ? d.slides.find((s) => s.id === ref.id) : ref.kind === 'layout' ? d.layouts.find((l) => l.id === ref.id) : d.masters.find((m) => m.id === ref.id);
  if (!c) throw new Error(`No ${ref.kind} ${ref.id}`);
  return c.elements;
}

export function findElement(d: Presentation, ref: ContainerRef, id: string): SlideElement | undefined {
  return containerElements(d, ref).find((e) => e.id === id);
}

export function layoutFor(d: Presentation, slide: Slide): Layout {
  return d.layouts.find((l) => l.id === slide.layoutId) ?? d.layouts[0];
}

/** Ids expanded so selecting one group member selects the whole group. */
export function expandGroups(elements: readonly SlideElement[], ids: readonly string[]): string[] {
  const groups = new Set(elements.filter((e) => ids.includes(e.id) && e.groupId).map((e) => e.groupId));
  return elements.filter((e) => ids.includes(e.id) || (e.groupId && groups.has(e.groupId))).map((e) => e.id);
}

/* --------------------------------------------------------------- slides */

export function addSlide(layoutId: string, afterSlideId?: string | null, newId?: string): Recipe {
  return (d) => {
    const layout = d.layouts.find((l) => l.id === layoutId) ?? d.layouts[0];
    const slide = slideFromLayout(layout);
    if (newId) slide.id = newId;
    const idx = afterSlideId ? d.slides.findIndex((s) => s.id === afterSlideId) + 1 : d.slides.length;
    d.slides.splice(idx <= 0 ? d.slides.length : idx, 0, slide);
  };
}

/** Insert ready-made slides (paste, import). Ids are re-assigned. */
export function insertSlides(slides: Slide[], index: number, newIds?: string[]): Recipe {
  return (d) => {
    const clones = slides.map((s, i) => cloneSlide(s, newIds?.[i]));
    d.slides.splice(Math.max(0, Math.min(index, d.slides.length)), 0, ...clones);
  };
}

export function cloneSlide(s: Slide, newId?: string): Slide {
  const copy = structuredCloneSafe(s);
  copy.id = newId ?? uid('slide');
  const map = remapElements(copy.elements);
  copy.animations = copy.animations.filter((a) => map.has(a.elementId)).map((a) => ({ ...a, id: uid('anim'), elementId: map.get(a.elementId)! }));
  return copy;
}

/** Give elements fresh ids, remapping group ids and connector ends inside the set. Mutates. */
export function remapElements(els: SlideElement[]): Map<string, string> {
  const map = new Map<string, string>();
  const gmap = new Map<string, string>();
  for (const e of els) {
    const nid = uid('el');
    map.set(e.id, nid);
    e.id = nid;
    if (e.groupId) {
      if (!gmap.has(e.groupId)) gmap.set(e.groupId, uid('grp'));
      e.groupId = gmap.get(e.groupId)!;
    }
  }
  for (const e of els) {
    if (e.type === 'line' && e.connector) {
      for (const end of ['start', 'end'] as const) {
        const c = e.connector[end];
        if (c) e.connector[end] = map.has(c.elementId) ? { ...c, elementId: map.get(c.elementId)! } : null;
      }
    }
  }
  return map;
}

export function duplicateSlides(ids: string[], newIds?: string[]): Recipe {
  return (d) => {
    const sorted = d.slides.filter((s) => ids.includes(s.id));
    if (!sorted.length) return;
    const lastIdx = d.slides.findIndex((s) => s.id === sorted[sorted.length - 1].id);
    const copies = sorted.map((s, i) => cloneSlide(s as Slide, newIds?.[i]));
    d.slides.splice(lastIdx + 1, 0, ...copies);
  };
}

export function deleteSlides(ids: string[]): Recipe {
  return (d) => {
    if (d.slides.length - d.slides.filter((s) => ids.includes(s.id)).length < 1) {
      // Always keep one slide.
      const keep = d.slides.find((s) => !ids.includes(s.id)) ?? d.slides[0];
      d.slides = d.slides.filter((s) => s === keep);
      if (ids.includes(keep.id)) {
        const layout = d.layouts[0];
        d.slides = [slideFromLayout(layout)];
      }
      return;
    }
    d.slides = d.slides.filter((s) => !ids.includes(s.id));
  };
}

/** Move slides (kept in their relative order) so they start at `toIndex` in the final list. */
export function moveSlides(ids: string[], toIndex: number): Recipe {
  return (d) => {
    const moving = d.slides.filter((s) => ids.includes(s.id));
    const rest = d.slides.filter((s) => !ids.includes(s.id));
    const idx = Math.max(0, Math.min(toIndex, rest.length));
    rest.splice(idx, 0, ...moving);
    d.slides = rest;
  };
}

export function setSlideProps(ids: string[], patch: Partial<Pick<Slide, 'hidden' | 'notes' | 'background' | 'transition'>>): Recipe {
  return (d) => {
    for (const s of d.slides) if (ids.includes(s.id)) Object.assign(s, structuredCloneSafe(patch));
  };
}

export function setNotes(slideId: string, notes: string): Recipe {
  return (d) => {
    const s = findSlide(d, slideId);
    if (s) s.notes = notes;
  };
}

export function setTransition(ids: string[], t: Transition): Recipe {
  return (d) => {
    for (const s of d.slides) if (ids.includes(s.id)) s.transition = { ...t };
  };
}

export function setBackground(ref: ContainerRef | 'all', bg: Background | null): Recipe {
  return (d) => {
    if (ref === 'all') {
      for (const s of d.slides) s.background = null;
      d.masters.forEach((m) => (m.background = bg ? { ...bg } : m.background));
      return;
    }
    if (ref.kind === 'slide') {
      const s = findSlide(d, ref.id);
      if (s) s.background = bg ? { ...bg } : null;
    } else if (ref.kind === 'layout') {
      const l = d.layouts.find((x) => x.id === ref.id);
      if (l) l.background = bg ? { ...bg } : null;
    } else {
      const m = d.masters.find((x) => x.id === ref.id);
      if (m && bg) m.background = { ...bg };
    }
  };
}

/** Apply a layout: placeholders move to the layout's positions; content is kept. */
export function applyLayout(slideIds: string[], layoutId: string): Recipe {
  return (d) => {
    const layout = d.layouts.find((l) => l.id === layoutId);
    if (!layout) return;
    for (const s of d.slides) {
      if (!slideIds.includes(s.id)) continue;
      s.layoutId = layoutId;
      const existing = s.elements.filter((e) => e.placeholder);
      const used = new Set<string>();
      for (const lp of layout.elements.filter((e) => e.placeholder)) {
        const match = existing.find((e) => !used.has(e.id) && e.placeholder === lp.placeholder)
          ?? existing.find((e) => !used.has(e.id) && (e.placeholder === 'body' || e.placeholder === 'subtitle') && (lp.placeholder === 'body' || lp.placeholder === 'subtitle'));
        if (match) {
          used.add(match.id);
          Object.assign(match, { x: lp.x, y: lp.y, w: lp.w, h: lp.h, rotation: lp.rotation, placeholder: lp.placeholder });
          if (match.type === 'shape' && lp.type === 'shape') {
            match.text.defaults = { ...lp.text.defaults };
            match.text.vAlign = lp.text.vAlign;
            match.text.fitScale = 1;
          }
        } else {
          const added = { ...structuredCloneSafe(lp), id: uid('el') };
          used.add(added.id);
          s.elements.push(added);
        }
      }
      // Unmatched placeholders are dropped when empty, kept (as plain content) otherwise.
      s.elements = s.elements.filter((e) => !e.placeholder || used.has(e.id) || !(e.type === 'shape' && isEmptyBody(e.text)));
    }
  };
}

/** Change the slide size; optionally scale all content to fit. */
export function setSlideSize(w: number, h: number, scaleContent = true): Recipe {
  return (d) => {
    const sx = w / d.size.w;
    const sy = h / d.size.h;
    d.size = { w, h };
    if (!scaleContent) return;
    const scale = (els: SlideElement[]) => {
      for (const e of els) {
        e.x *= sx;
        e.w *= sx;
        e.y *= sy;
        e.h *= sy;
        if (e.type === 'table') {
          e.colWidths = e.colWidths.map((c) => c * sx);
          e.rows.forEach((r) => (r.h *= sy));
        }
      }
    };
    d.slides.forEach((s) => scale(s.elements));
    d.layouts.forEach((l) => scale(l.elements));
    d.masters.forEach((m) => scale(m.elements));
    d.guides.x = d.guides.x.map((g) => g * sx);
    d.guides.y = d.guides.y.map((g) => g * sy);
  };
}

export function setTheme(theme: Theme): Recipe {
  return (d) => {
    d.theme = structuredCloneSafe(theme);
  };
}

export function renamePresentation(title: string): Recipe {
  return (d) => {
    d.title = title;
  };
}

/* ------------------------------------------------------ layouts/masters */

export function addLayout(masterId: string, name: string, copyFrom?: string, newId?: string): Recipe {
  return (d) => {
    const src = copyFrom ? d.layouts.find((l) => l.id === copyFrom) : undefined;
    const layout: Layout = src
      ? { ...structuredCloneSafe(src), id: newId ?? uid('layout'), name, masterId }
      : { id: newId ?? uid('layout'), name, masterId, elements: [] };
    if (src) remapElements(layout.elements);
    d.layouts.push(layout);
  };
}

export function renameLayout(id: string, name: string): Recipe {
  return (d) => {
    const l = d.layouts.find((x) => x.id === id);
    if (l) l.name = name;
  };
}

export function deleteLayout(id: string): Recipe {
  return (d) => {
    if (d.layouts.length <= 1) return;
    d.layouts = d.layouts.filter((l) => l.id !== id);
    for (const s of d.slides) if (s.layoutId === id) s.layoutId = d.layouts[0].id;
  };
}

/* ------------------------------------------------------------- elements */

export function addElements(ref: ContainerRef, els: SlideElement[], index?: number): Recipe {
  return (d) => {
    const list = containerElements(d, ref);
    const copies = structuredCloneSafe(els);
    if (index === undefined) list.push(...copies);
    else list.splice(index, 0, ...copies);
  };
}

/** Paste copies of elements; ids, groups and connectors are remapped. Returns new ids via `out`. */
export function pasteElements(ref: ContainerRef, els: SlideElement[], offset: number, out: string[]): Recipe {
  return (d) => {
    const copies = structuredCloneSafe(els);
    remapElements(copies);
    for (const c of copies) {
      c.x += offset;
      c.y += offset;
      out.push(c.id);
    }
    containerElements(d, ref).push(...copies);
  };
}

export function deleteElements(ref: ContainerRef, ids: string[]): Recipe {
  return (d) => {
    const c = containerElements(d, ref);
    const keep = c.filter((e) => !ids.includes(e.id));
    c.length = 0;
    c.push(...keep);
    if (ref.kind === 'slide') {
      const s = findSlide(d, ref.id)!;
      s.animations = s.animations.filter((a) => !ids.includes(a.elementId));
    }
  };
}

type ElementPatch = Partial<Omit<SlideElement, 'type' | 'id'>> & Record<string, unknown>;

export function updateElements(ref: ContainerRef, ids: string[], patch: ElementPatch | ((e: SlideElement) => void)): Recipe {
  return (d) => {
    for (const e of containerElements(d, ref)) {
      if (!ids.includes(e.id)) continue;
      if (typeof patch === 'function') patch(e);
      else Object.assign(e, structuredCloneSafe(patch));
    }
  };
}

export function moveElements(ref: ContainerRef, ids: string[], dx: number, dy: number): Recipe {
  return updateElements(ref, ids, (e) => {
    e.x += dx;
    e.y += dy;
  });
}

export interface Geometry { x: number; y: number; w: number; h: number; rotation?: number; flipH?: boolean; flipV?: boolean }

export function setGeometry(ref: ContainerRef, geoms: Record<string, Partial<Geometry> & { crop?: { l: number; t: number; r: number; b: number } }>): Recipe {
  return (d) => {
    for (const e of containerElements(d, ref)) {
      const g = geoms[e.id];
      if (!g) continue;
      for (const [k, v] of Object.entries(g)) if (v !== undefined) (e as any)[k] = k === 'w' || k === 'h' ? Math.max(0, v as number) : v;
      if (e.type === 'table' && (g.w !== undefined || g.h !== undefined)) {
        const tw = e.colWidths.reduce((a, b) => a + b, 0) || 1;
        e.colWidths = e.colWidths.map((c) => (c / tw) * e.w);
        const th = e.rows.reduce((a, r) => a + r.h, 0) || 1;
        e.rows.forEach((r) => (r.h = (r.h / th) * e.h));
      }
    }
  };
}

export type OrderOp = 'front' | 'back' | 'forward' | 'backward';

export function reorder(ref: ContainerRef, ids: string[], op: OrderOp): Recipe {
  return (d) => {
    const list = containerElements(d, ref);
    const sel = list.filter((e) => ids.includes(e.id));
    if (!sel.length) return;
    let arr = [...list];
    if (op === 'front') arr = [...arr.filter((e) => !ids.includes(e.id)), ...sel];
    else if (op === 'back') arr = [...sel, ...arr.filter((e) => !ids.includes(e.id))];
    else if (op === 'forward') {
      for (let i = arr.length - 2; i >= 0; i--) {
        if (ids.includes(arr[i].id) && !ids.includes(arr[i + 1].id)) [arr[i], arr[i + 1]] = [arr[i + 1], arr[i]];
      }
    } else {
      for (let i = 1; i < arr.length; i++) {
        if (ids.includes(arr[i].id) && !ids.includes(arr[i - 1].id)) [arr[i], arr[i - 1]] = [arr[i - 1], arr[i]];
      }
    }
    list.length = 0;
    list.push(...arr);
  };
}

/** Units for align/distribute: groups count as one. */
function units(list: SlideElement[], ids: string[]): SlideElement[][] {
  const out = new Map<string, SlideElement[]>();
  for (const e of list) {
    if (!ids.includes(e.id)) continue;
    const key = e.groupId ?? e.id;
    if (!out.has(key)) out.set(key, []);
    out.get(key)!.push(e);
  }
  return [...out.values()];
}

export type AlignMode = 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom';

export function align(ref: ContainerRef, ids: string[], mode: AlignMode, toSlide: boolean): Recipe {
  return (d) => {
    const list = containerElements(d, ref);
    const us = units(list, ids);
    const boxes = us.map((u) => unionRect(u.map(elementBounds))!);
    const target = toSlide || us.length < 2 ? { x: 0, y: 0, w: d.size.w, h: d.size.h } : unionRect(boxes)!;
    us.forEach((u, i) => {
      const b = boxes[i];
      let dx = 0;
      let dy = 0;
      if (mode === 'left') dx = target.x - b.x;
      if (mode === 'center') dx = target.x + target.w / 2 - (b.x + b.w / 2);
      if (mode === 'right') dx = target.x + target.w - (b.x + b.w);
      if (mode === 'top') dy = target.y - b.y;
      if (mode === 'middle') dy = target.y + target.h / 2 - (b.y + b.h / 2);
      if (mode === 'bottom') dy = target.y + target.h - (b.y + b.h);
      u.forEach((e) => {
        e.x += dx;
        e.y += dy;
      });
    });
  };
}

export function distribute(ref: ContainerRef, ids: string[], axis: 'h' | 'v'): Recipe {
  return (d) => {
    const list = containerElements(d, ref);
    const us = units(list, ids).map((u) => ({ u, b: unionRect(u.map(elementBounds))! }));
    if (us.length < 3) return;
    const key = axis === 'h' ? 'x' : 'y';
    const size = axis === 'h' ? 'w' : 'h';
    us.sort((a, b) => a.b[key] - b.b[key]);
    const first = us[0].b;
    const last = us[us.length - 1].b;
    const total = us.reduce((a, x) => a + x.b[size], 0);
    const gap = (last[key] + last[size] - first[key] - total) / (us.length - 1);
    let pos = first[key];
    for (const { u, b } of us) {
      const delta = pos - b[key];
      u.forEach((e) => (e[key] += delta));
      pos += b[size] + gap;
    }
  };
}

export function group(ref: ContainerRef, ids: string[], groupId = uid('grp')): Recipe {
  return (d) => {
    const list = containerElements(d, ref);
    if (list.filter((e) => ids.includes(e.id)).length < 2) return;
    const lastIdx = Math.max(...list.map((e, i) => (ids.includes(e.id) ? i : -1)));
    const before = list.slice(0, lastIdx + 1).filter((e) => !ids.includes(e.id));
    const sel = list.filter((e) => ids.includes(e.id));
    const after = list.slice(lastIdx + 1);
    sel.forEach((e) => (e.groupId = groupId));
    list.length = 0;
    list.push(...before, ...sel, ...after);
  };
}

export function ungroup(ref: ContainerRef, ids: string[]): Recipe {
  return updateElements(ref, ids, (e) => {
    e.groupId = null;
  });
}

/** Flip horizontally/vertically around the selection centre. */
export function flip(ref: ContainerRef, ids: string[], axis: 'h' | 'v'): Recipe {
  return (d) => {
    const list = containerElements(d, ref).filter((e) => ids.includes(e.id));
    const b = unionRect(list.map(elementBounds));
    if (!b) return;
    for (const e of list) {
      if (axis === 'h') {
        e.flipH = !e.flipH;
        e.x = b.x + b.x + b.w - (e.x + e.w);
        if (e.rotation) e.rotation = (360 - e.rotation) % 360;
      } else {
        e.flipV = !e.flipV;
        e.y = b.y + b.y + b.h - (e.y + e.h);
        if (e.rotation) e.rotation = (360 - e.rotation) % 360;
      }
    }
  };
}

/* ----------------------------------------------------------------- text */

/** Replace the text body of a shape, or of a table cell when `cell` is given. */
export function setText(ref: ContainerRef, id: string, body: TextBody, cell?: [number, number]): Recipe {
  return (d) => {
    const e = findElement(d, ref, id);
    if (!e) return;
    const copy = structuredCloneSafe(body);
    if (cell && e.type === 'table') e.rows[cell[0]].cells[cell[1]].text = copy;
    else if (e.type === 'shape') e.text = copy;
  };
}

function eachBody(e: SlideElement, fn: (b: TextBody) => TextBody) {
  if (e.type === 'shape') e.text = fn(e.text);
  if (e.type === 'table') e.rows.forEach((r) => r.cells.forEach((c) => (c.text = fn(c.text))));
}

/** Apply a run style to all text of the given elements. */
export function styleText(ref: ContainerRef, ids: string[], patch: { [K in keyof RunStyle]?: RunStyle[K] | null }): Recipe {
  return updateElements(ref, ids, (e) => eachBody(e, (b) => applyRunStyle(b, null, patch)));
}

export function styleParagraphs(ref: ContainerRef, ids: string[], patch: Partial<Paragraph>): Recipe {
  return updateElements(ref, ids, (e) => eachBody(e, (b) => applyParagraphProps(b, null, patch)));
}

export function clearTextFormatting(ref: ContainerRef, ids: string[]): Recipe {
  return updateElements(ref, ids, (e) => eachBody(e, (b) => clearFormatting(b, null)));
}

export function setTextBodyProps(ref: ContainerRef, ids: string[], patch: Partial<Omit<TextBody, 'paragraphs'>>): Recipe {
  return updateElements(ref, ids, (e) => eachBody(e, (b) => ({ ...b, ...structuredCloneSafe(patch) })));
}

/* ---------------------------------------------------------------- table */

function table(d: Presentation, ref: ContainerRef, id: string): TableElement | null {
  const e = findElement(d, ref, id);
  return e && e.type === 'table' ? e : null;
}

function blankLike(c: TableCell): TableCell {
  const cell = tableCell('');
  cell.text.defaults = { ...c.text.defaults };
  cell.text.insets = [...c.text.insets] as TableCell['text']['insets'];
  const r0 = c.text.paragraphs[0]?.runs[0];
  if (r0) {
    const { text: _t, ...style } = r0;
    cell.text.paragraphs[0].runs[0] = { ...style, text: '' };
  }
  cell.fill = c.fill;
  return cell;
}

export function insertTableRow(ref: ContainerRef, id: string, at: number): Recipe {
  return (d) => {
    const t = table(d, ref, id);
    if (!t) return;
    const src = t.rows[Math.min(Math.max(at - 1, 0), t.rows.length - 1)] ?? t.rows[0];
    const srcRow = at === 0 && t.rows.length > 1 ? t.rows[1] : src;
    t.rows.splice(at, 0, { h: srcRow.h, cells: srcRow.cells.map(blankLike) });
    t.h += srcRow.h;
  };
}

export function deleteTableRow(ref: ContainerRef, id: string, at: number): Recipe {
  return (d) => {
    const t = table(d, ref, id);
    if (!t || t.rows.length <= 1) return;
    t.h -= t.rows[at].h;
    t.rows.splice(at, 1);
  };
}

export function insertTableColumn(ref: ContainerRef, id: string, at: number): Recipe {
  return (d) => {
    const t = table(d, ref, id);
    if (!t) return;
    const srcIdx = Math.min(Math.max(at - 1, 0), t.colWidths.length - 1);
    const newW = t.w / (t.colWidths.length + 1);
    const scale = (t.w - newW) / t.w;
    t.colWidths = t.colWidths.map((c) => c * scale);
    t.colWidths.splice(at, 0, newW);
    t.rows.forEach((r) => r.cells.splice(at, 0, blankLike(r.cells[srcIdx])));
  };
}

export function deleteTableColumn(ref: ContainerRef, id: string, at: number): Recipe {
  return (d) => {
    const t = table(d, ref, id);
    if (!t || t.colWidths.length <= 1) return;
    const removed = t.colWidths[at];
    t.colWidths.splice(at, 1);
    const tw = t.colWidths.reduce((a, b) => a + b, 0);
    t.colWidths = t.colWidths.map((c) => (c / tw) * (tw + removed));
    t.rows.forEach((r) => r.cells.splice(at, 1));
  };
}

export function setCellFill(ref: ContainerRef, id: string, cells: [number, number][] | 'all', fill: string | null): Recipe {
  return (d) => {
    const t = table(d, ref, id);
    if (!t) return;
    t.rows.forEach((r, ri) => r.cells.forEach((c, ci) => {
      if (cells === 'all' || cells.some(([a, b]) => a === ri && b === ci)) c.fill = fill;
    }));
  };
}

/* ----------------------------------------------------------- animations */

export function addAnimation(slideId: string, anim: Omit<Animation, 'id'>, id = uid('anim')): Recipe {
  return (d) => {
    findSlide(d, slideId)?.animations.push({ ...anim, id });
  };
}

export function updateAnimation(slideId: string, animId: string, patch: Partial<Animation>): Recipe {
  return (d) => {
    const a = findSlide(d, slideId)?.animations.find((x) => x.id === animId);
    if (a) Object.assign(a, patch);
  };
}

export function removeAnimation(slideId: string, animId: string): Recipe {
  return (d) => {
    const s = findSlide(d, slideId);
    if (s) s.animations = s.animations.filter((a) => a.id !== animId);
  };
}

export function moveAnimation(slideId: string, animId: string, delta: number): Recipe {
  return (d) => {
    const s = findSlide(d, slideId);
    if (!s) return;
    const i = s.animations.findIndex((a) => a.id === animId);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= s.animations.length) return;
    [s.animations[i], s.animations[j]] = [s.animations[j], s.animations[i]];
  };
}

/* --------------------------------------------------------------- guides */

export function setGuides(x: number[], y: number[]): Recipe {
  return (d) => {
    d.guides = { x: [...x], y: [...y] };
  };
}

/* --------------------------------------------------------------- assets */

export function addAsset(asset: Presentation['assets'][string]): Recipe {
  return (d) => {
    d.assets[asset.id] = { ...asset };
  };
}

/* ----------------------------------------------------------- connectors */

function refreshList(list: SlideElement[]) {
  if (!list.some((e) => e.type === 'line' && e.connector)) return;
  const byId = new Map(list.map((e) => [e.id, e]));
  for (const e of list) {
    if (e.type !== 'line' || !e.connector) continue;
    const ln = e as LineElement;
    const c = ln.connector!;
    const [a0, b0] = [
      { x: ln.flipH ? ln.x + ln.w : ln.x, y: ln.flipV ? ln.y + ln.h : ln.y },
      { x: ln.flipH ? ln.x : ln.x + ln.w, y: ln.flipV ? ln.y : ln.y + ln.h },
    ];
    let a = a0;
    let b = b0;
    if (c.start) {
      const t = byId.get(c.start.elementId);
      if (t) a = connectionSite(t, c.start.site);
      else c.start = null;
    }
    if (c.end) {
      const t = byId.get(c.end.elementId);
      if (t) b = connectionSite(t, c.end.site);
      else c.end = null;
    }
    if (a !== a0 || b !== b0) {
      const g = lineFromEnds(a, b);
      if (Math.abs(g.x - ln.x) > 0.01 || Math.abs(g.y - ln.y) > 0.01 || Math.abs(g.w - ln.w) > 0.01 || Math.abs(g.h - ln.h) > 0.01 || g.flipH !== !!ln.flipH || g.flipV !== !!ln.flipV) {
        Object.assign(ln, g);
        ln.rotation = 0;
      }
    }
  }
}

/** Re-route connectors whose attached shapes moved. Only writes when something changed. */
export function refreshConnectors(d: Presentation) {
  for (const s of d.slides) refreshList(s.elements);
  for (const l of d.layouts) refreshList(l.elements);
  for (const m of d.masters) refreshList(m.elements);
}

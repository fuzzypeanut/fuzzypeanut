/**
 * Visual pagination.
 *
 * The document is edited as one continuous ProseMirror view whose width equals the page's text width.
 * After each change we measure the natural layout and insert invisible spacer widgets wherever content
 * would cross a page's bottom margin, pushing it to the top of the next page. Paragraphs are split
 * between lines or rows of long tables. Rules and images move as a whole. Page backgrounds, headers and footers are
 * drawn behind the text by the UI from the resulting page count.
 *
 * Coordinates: editor y = 0 is the top of page 1's text area. Page i's text area spans
 * [i * pitch, i * pitch + contentHeight), where pitch = pageHeight + gap.
 */
import { Plugin, PluginKey, type EditorState } from 'prosemirror-state';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';
import { pageGeometry, type PageGeometry, type PageSetup } from '../model/page';

export interface PaginationState {
  decorations: DecorationSet;
  pageCount: number;
  /** Document position at which each page starts (page 0 starts at 0). */
  pageStarts: number[];
}

export const paginationKey = new PluginKey<PaginationState>('pagination');

export interface PaginationOptions {
  /** Vertical gap between pages in CSS px. Set to 0 while printing. */
  gap: number;
  /** Called whenever the layout changes. */
  onLayout?: (s: PaginationState) => void;
}

type UnitKind = 'text' | 'block' | 'table' | 'row' | 'break';
interface Unit {
  pos: number;
  node: PMNode;
  kind: UnitKind;
  columns?: number;
}

const CONTAINERS = new Set(['bullet_list', 'ordered_list', 'list_item']);

/** Flattens the document into the blocks that pagination places. */
export function layoutUnits(doc: PMNode): Unit[] {
  const units: Unit[] = [];
  const walk = (node: PMNode, base: number) => {
    node.forEach((child, offset) => {
      const pos = base + offset;
      const name = child.type.name;
      if (name === 'page_break') units.push({ pos, node: child, kind: 'break' });
      else if (child.isTextblock) units.push({ pos, node: child, kind: 'text' });
      else if (name === 'table') units.push({ pos, node: child, kind: 'table' });
      else if (CONTAINERS.has(name)) walk(child, pos + 1);
      else units.push({ pos, node: child, kind: 'block' });
    });
  };
  walk(doc, 0);
  return units;
}

/** Where a spacer for a unit goes: before the outermost list/item that the unit begins. */
export function spacerAnchor(doc: PMNode, pos: number): number {
  let $p = doc.resolve(pos);
  let anchor = pos;
  for (let d = $p.depth; d > 0; d--) {
    if (!CONTAINERS.has($p.node(d).type.name) || $p.index(d) !== 0) break;
    anchor = $p.before(d);
    $p = doc.resolve(anchor);
    d = $p.depth + 1;
  }
  return anchor;
}

function blockSpacer(height: number): HTMLElement {
  const el = document.createElement('div');
  el.className = 'fp-page-spacer';
  el.contentEditable = 'false';
  el.style.height = `${height}px`;
  el.setAttribute('aria-hidden', 'true');
  return el;
}

function inlineSpacer(height: number): HTMLElement {
  const el = document.createElement('span');
  el.className = 'fp-page-spacer fp-page-spacer-inline';
  el.contentEditable = 'false';
  el.style.display = 'block';
  el.style.height = `${height}px`;
  el.setAttribute('aria-hidden', 'true');
  return el;
}

function rowSpacer(height: number, columns: number): HTMLElement {
  const row = document.createElement('tr');
  row.className = 'fp-table-page-spacer';
  row.contentEditable = 'false';
  row.setAttribute('aria-hidden', 'true');
  const cell = row.insertCell();
  cell.colSpan = columns;
  cell.style.height = height + 'px';
  return row;
}

interface LineBox {
  top: number;
  bottom: number;
}

/** Visual line boxes of a text block, in editor coordinates. Floated images are ignored. */
function lineBoxes(dom: HTMLElement, toY: (v: number) => number): LineBox[] {
  const rects: LineBox[] = [];
  const range = document.createRange();
  const walker = document.createTreeWalker(dom, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeType === Node.TEXT_NODE) {
      if (!n.nodeValue) continue;
      range.selectNodeContents(n);
      for (const r of range.getClientRects()) if (r.height > 0) rects.push({ top: toY(r.top), bottom: toY(r.bottom) });
    } else if ((n as HTMLElement).tagName === 'IMG') {
      const img = n as HTMLImageElement;
      if (img.classList.contains('fp-img-left') || img.classList.contains('fp-img-right')) continue;
      const r = img.getBoundingClientRect();
      if (r.height > 0) rects.push({ top: toY(r.top), bottom: toY(r.bottom) });
    }
  }
  rects.sort((a, b) => a.top - b.top);
  const lines: LineBox[] = [];
  for (const r of rects) {
    const last = lines[lines.length - 1];
    if (last && (r.top + r.bottom) / 2 < last.bottom) {
      last.top = Math.min(last.top, r.top);
      last.bottom = Math.max(last.bottom, r.bottom);
    } else lines.push({ ...r });
  }
  return lines;
}

/** The first document position whose character is drawn below `afterY` within a text block. */
function lineStartPos(view: EditorView, blockPos: number, node: PMNode, afterY: number, toY: (v: number) => number): number {
  let lo = blockPos + 1;
  let hi = blockPos + 1 + node.content.size;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    let c: { top: number; bottom: number };
    try {
      c = view.coordsAtPos(mid, 1);
    } catch {
      return -1;
    }
    if (toY((c.top + c.bottom) / 2) > afterY) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

export interface LayoutResult {
  decorations: Decoration[];
  pageCount: number;
  pageStarts: number[];
}

/** Measures the view (which must currently have no spacers) and computes the spacers needed. */
export function computeLayout(view: EditorView, g: PageGeometry, gap: number): LayoutResult {
  const doc = view.state.doc;
  const root = view.dom as HTMLElement;
  const rootRect = root.getBoundingClientRect();
  const scale = root.offsetHeight ? rootRect.height / root.offsetHeight || 1 : 1;
  const toY = (v: number) => (v - rootRect.top) / scale;
  const pitch = g.height + gap;
  const contentH = g.contentHeight;
  const TOL = 1.5;

  const decorations: Decoration[] = [];
  const pageStarts = [0];
  let page = 0;
  let shift = 0;
  let forceNext = false;

  const addSpacer = (anchor: number, height: number, inline: boolean, columns?: number) => {
    height = Math.max(0, height);
    const key = `pg${columns ?? (inline ? 'i' : 'b')}-${Math.round(height)}`;
    decorations.push(
      Decoration.widget(anchor, () => columns ? rowSpacer(height, columns) : inline ? inlineSpacer(height) : blockSpacer(height), {
        side: -1,
        key,
        ignoreSelection: true,
        marks: [],
      }),
    );
    shift += height;
    page++;
    pageStarts.push(anchor);
  };

  /** Places a block whose top is `top`: if it falls in a margin or gap, pushes it to the next page. */
  const settle = (top: number, anchor: number, columns?: number): number => {
    const p = Math.max(page, Math.floor(top / pitch));
    while (page < p) {
      page++;
      pageStarts.push(anchor);
    }
    if (top - page * pitch > contentH - TOL) {
      addSpacer(anchor, (page + 1) * pitch - top, false, columns);
      return page * pitch;
    }
    return top;
  };

  const units = layoutUnits(doc).flatMap(unit => {
    if (unit.kind !== 'table') return [unit];
    const table = view.nodeDOM(unit.pos) as HTMLElement | null;
    if (!table || table.getBoundingClientRect().height / scale <= contentH) return [unit];
    // A row boundary is safe only if no cell spans across it.
    const rows: Unit[] = [];
    let merged = false;
    unit.node.forEach((node, offset) => {
      let columns = 0;
      node.forEach(cell => {
        columns += cell.attrs.colspan;
        merged ||= cell.attrs.rowspan > 1;
      });
      rows.push({ node, pos: unit.pos + offset + 1, kind:'row', columns });
    });
    return merged ? [unit] : rows;
  });
  for (const unit of units) {
    const dom = view.nodeDOM(unit.pos) as HTMLElement | null;
    if (!dom || dom.nodeType !== 1) continue;
    const rect = dom.getBoundingClientRect();
    let top = toY(rect.top) + shift;
    let bottom = toY(rect.bottom) + shift;
    const anchor = spacerAnchor(doc, unit.pos);

    if (forceNext) {
      forceNext = false;
      const target = (page + 1) * pitch;
      if (top < target) {
        const moveBy = target - top;
        addSpacer(anchor, moveBy, false, unit.columns);
        top += moveBy;
        bottom += moveBy;
      } else {
        const before = shift;
        top = settle(top, anchor, unit.columns);
        bottom += shift - before;
      }
    } else {
      const before = shift;
      top = settle(top, anchor, unit.columns);
      bottom += shift - before;
    }

    if (unit.kind === 'break') {
      forceNext = true;
      continue;
    }

    const limit = () => page * pitch + contentH;
    if (bottom <= limit() + TOL) continue;

    const atPageTop = top <= page * pitch + TOL;
    if (unit.kind !== 'text') {
      if (!atPageTop && bottom - top <= contentH) {
        addSpacer(anchor, (page + 1) * pitch - top, false, unit.columns);
      }
      continue;
    }

    // Split a paragraph between lines.
    const startShift = shift;
    const lines = lineBoxes(dom, toY);
    if (!lines.length) {
      if (!atPageTop) addSpacer(anchor, (page + 1) * pitch - top, false);
      continue;
    }
    for (let i = 0; i < lines.length; i++) {
      const lt = lines[i].top + shift;
      const lb = lines[i].bottom + shift;
      if (lb <= limit() + TOL) continue;
      if (i === 0) {
        if (top > page * pitch + TOL) addSpacer(anchor, (page + 1) * pitch - top, false);
        continue;
      }
      const naturalPrevBottom = lines[i - 1].bottom;
      const pos = lineStartPos(view, unit.pos, unit.node, naturalPrevBottom, toY);
      if (pos <= unit.pos + 1 || pos >= unit.pos + 1 + unit.node.content.size) {
        if (shift === startShift && top > page * pitch + TOL) addSpacer(anchor, (page + 1) * pitch - top, false);
        break;
      }
      addSpacer(pos, (page + 1) * pitch - lt, true);
    }
  }

  return { decorations, pageCount: page + 1, pageStarts };
}

export function createPagination(options: PaginationOptions) {
  let frame = 0;
  let viewRef: EditorView | null = null;

  const run = (view: EditorView) => {
    if (view.isDestroyed) return;
    if (view.composing) {
      schedule(view);
      return;
    }
    const current = paginationKey.getState(view.state)!;
    if (current.decorations !== DecorationSet.empty) {
      view.dispatch(view.state.tr.setMeta(paginationKey, { clear: true }).setMeta('addToHistory', false));
    }
    const g = pageGeometry(view.state.doc.attrs.page as PageSetup);
    const result = computeLayout(view, g, options.gap);
    const decorations = DecorationSet.create(view.state.doc, result.decorations);
    view.dispatch(
      view.state.tr
        .setMeta(paginationKey, { decorations, pageCount: result.pageCount, pageStarts: result.pageStarts })
        .setMeta('addToHistory', false),
    );
    options.onLayout?.(paginationKey.getState(view.state)!);
  };

  const schedule = (view: EditorView) => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      run(view);
    });
  };

  const plugin = new Plugin<PaginationState>({
    key: paginationKey,
    state: {
      init: () => ({ decorations: DecorationSet.empty, pageCount: 1, pageStarts: [0] }),
      apply(tr, value) {
        const meta = tr.getMeta(paginationKey);
        if (meta?.clear) return { ...value, decorations: DecorationSet.empty };
        if (meta?.decorations) return meta as PaginationState;
        if (tr.docChanged) return { ...value, decorations: value.decorations.map(tr.mapping, tr.doc) };
        return value;
      },
    },
    props: {
      decorations: (state: EditorState) => paginationKey.getState(state)!.decorations,
    },
    view(view) {
      viewRef = view;
      const onLoad = (e: Event) => {
        if ((e.target as HTMLElement).tagName === 'IMG') schedule(view);
      };
      view.dom.addEventListener('load', onLoad, true);
      const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
      const onFonts = () => schedule(view);
      fonts?.addEventListener?.('loadingdone', onFonts);
      fonts?.ready.then(onFonts);
      schedule(view);
      return {
        update(v, prev) {
          if (v.state.doc !== prev.doc) schedule(v);
        },
        destroy() {
          cancelAnimationFrame(frame);
          frame = 0;
          view.dom.removeEventListener('load', onLoad, true);
          fonts?.removeEventListener?.('loadingdone', onFonts);
          viewRef = null;
        },
      };
    },
  });

  return {
    plugin,
    options,
    /** Re-runs layout synchronously (e.g. before printing). */
    relayout() {
      if (viewRef) {
        cancelAnimationFrame(frame);
        frame = 0;
        run(viewRef);
      }
    },
    schedule() {
      if (viewRef) schedule(viewRef);
    },
  };
}

export type Pagination = ReturnType<typeof createPagination>;

/** The page index containing document position `pos`. */
export function pageOfPos(state: PaginationState, pos: number): number {
  let p = 0;
  for (let i = 1; i < state.pageStarts.length; i++) if (state.pageStarts[i] <= pos) p = i;
  return p;
}

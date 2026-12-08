// Editing commands: pure functions that turn user intent into model ops.
// Kept independent of the UI so they can be tested without a browser.
import { parseInput, formatValue, MONTHS, DAYS, isDateFormat } from '../engine/format';
import { rewriteRefs, shiftFormula, type RefInfo } from '../engine/parser';
import { compareScalars } from '../engine/functions/registry';
import { cellKey, keyCol, keyRow, rectContains, type Rect, type Scalar } from '../engine/types';
import type { Workbook } from './workbook';
import type { Sheet } from './sheet';
import type { Border, Cell, CellStyle, Op } from './types';

// ---------------------------------------------------------------- helpers

export function clampRect(s: Sheet, r: Rect): Rect {
  return { r1: r.r1, c1: r.c1, r2: Math.min(r.r2, s.meta.dims.rows - 1), c2: Math.min(r.c2, s.meta.dims.cols - 1) };
}

export function forEachCell(r: Rect, fn: (row: number, col: number) => void) {
  for (let i = r.r1; i <= r.r2; i++) for (let j = r.c1; j <= r.c2; j++) fn(i, j);
}

/** Visit existing cells within a rect (efficient for large, sparse rects). */
export function forEachExisting(s: Sheet, r: Rect, fn: (row: number, col: number, cell: Cell) => void) {
  const area = (r.r2 - r.r1 + 1) * (r.c2 - r.c1 + 1);
  if (area > s.cells.size * 2) {
    for (const [k, c] of s.cells) {
      const row = keyRow(k), col = keyCol(k);
      if (rectContains(r, row, col)) fn(row, col, c);
    }
  } else forEachCell(r, (row, col) => {
    const c = s.get(row, col);
    if (c) fn(row, col, c);
  });
}

function withStyle(cell: Cell | undefined, style: CellStyle | undefined): Cell | null {
  const c: Cell = { ...(cell ?? {}) };
  if (style && Object.keys(style).length) c.s = style;
  else delete c.s;
  return c;
}

function cleanStyle(s: CellStyle): CellStyle | undefined {
  const out: CellStyle = {};
  for (const [k, v] of Object.entries(s)) if (v !== undefined && v !== null && v !== false) (out as Record<string, unknown>)[k] = v;
  if (out.fmt === 'General') delete out.fmt;
  return Object.keys(out).length ? out : undefined;
}

// ---------------------------------------------------------------- input

/** Ops for typing `text` into a cell. Keeps existing formatting. */
export function inputOps(wb: Workbook, sheetId: string, row: number, col: number, text: string): Op[] {
  const s = wb.sheet(sheetId);
  const old = s.get(row, col);
  const style: CellStyle = { ...(old?.s ?? {}) };
  const isText = style.fmt === '@';
  const p = isText ? { value: text === '' ? null : text } as ReturnType<typeof parseInput> : parseInput(text);
  const cell: Cell = {};
  if (p.formula !== undefined) cell.f = p.formula;
  else if (p.value !== null) cell.v = p.value as Cell['v'];
  if (p.format && (!style.fmt || style.fmt === 'General' || (isDateFormat(p.format) !== isDateFormat(style.fmt)))) style.fmt = p.format;
  const st = cleanStyle(style);
  if (st) cell.s = st;
  if (old?.note) cell.note = old.note;
  return [{ t: 'cell', s: sheetId, r: row, c: col, cell }];
}

/** Ops to put the same input in every cell of the given ranges (Ctrl+Enter). */
export function fillInputOps(wb: Workbook, sheetId: string, rects: Rect[], text: string, origin: { row: number; col: number }): Op[] {
  const ops: Op[] = [];
  const s = wb.sheet(sheetId);
  for (const r0 of rects) {
    forEachCell(clampRect(s, r0), (r, c) => {
      const t = text.startsWith('=') ? '=' + shiftFormula(text.slice(1), r - origin.row, c - origin.col) : text;
      ops.push(...inputOps(wb, sheetId, r, c, t));
    });
  }
  return ops;
}

export type ClearWhat = 'values' | 'formats' | 'all' | 'notes';

export function clearOps(wb: Workbook, sheetId: string, rects: Rect[], what: ClearWhat): Op[] {
  const s = wb.sheet(sheetId);
  const ops: Op[] = [];
  for (const r of rects) {
    forEachExisting(s, r, (row, col, c) => {
      let n: Cell | null;
      if (what === 'all') n = null;
      else if (what === 'values') n = { ...(c.s ? { s: c.s } : {}), ...(c.note ? { note: c.note } : {}) };
      else if (what === 'notes') n = { ...c, note: undefined };
      else n = { ...c, s: undefined };
      if (n) for (const k of Object.keys(n) as (keyof Cell)[]) if (n[k] === undefined) delete n[k];
      ops.push({ t: 'cell', s: sheetId, r: row, c: col, cell: n && Object.keys(n).length ? n : null });
    });
  }
  return ops;
}

// ---------------------------------------------------------------- formatting

export function styleOps(wb: Workbook, sheetId: string, rects: Rect[], patch: Partial<CellStyle> | ((s: CellStyle) => CellStyle)): Op[] {
  const s = wb.sheet(sheetId);
  const ops: Op[] = [];
  const seen = new Set<number>();
  for (const r0 of rects) {
    const r = clampRect(s, r0);
    forEachCell(r, (row, col) => {
      const k = cellKey(row, col);
      if (seen.has(k)) return;
      seen.add(k);
      const c = s.get(row, col);
      const cur = c?.s ?? {};
      const next = cleanStyle(typeof patch === 'function' ? patch({ ...cur }) : { ...cur, ...patch });
      if (JSON.stringify(next) === JSON.stringify(c?.s)) return;
      ops.push({ t: 'cell', s: sheetId, r: row, c: col, cell: withStyle(c, next) });
    });
  }
  return ops;
}

export type BorderMode = 'all' | 'outer' | 'inner' | 'horizontal' | 'vertical' | 'top' | 'bottom' | 'left' | 'right' | 'none';

export function borderOps(wb: Workbook, sheetId: string, rects: Rect[], mode: BorderMode, border: Border): Op[] {
  const s = wb.sheet(sheetId);
  const ops: Op[] = [];
  for (const r0 of rects) {
    const r = clampRect(s, r0);
    forEachCell(r, (row, col) => {
      const c = s.get(row, col);
      const b = { ...(c?.s?.borders ?? {}) };
      const top = row === r.r1, bottom = row === r.r2, left = col === r.c1, right = col === r.c2;
      const set = (side: 'top' | 'bottom' | 'left' | 'right', on: boolean) => {
        if (on) b[side] = border;
      };
      switch (mode) {
        case 'none': delete b.top; delete b.bottom; delete b.left; delete b.right; break;
        case 'all': set('top', true); set('bottom', true); set('left', true); set('right', true); break;
        case 'outer': set('top', top); set('bottom', bottom); set('left', left); set('right', right); break;
        case 'inner': set('bottom', !bottom); set('right', !right); break;
        case 'horizontal': set('bottom', !bottom); break;
        case 'vertical': set('right', !right); break;
        case 'top': set('top', top); break;
        case 'bottom': set('bottom', bottom); break;
        case 'left': set('left', left); break;
        case 'right': set('right', right); break;
      }
      const st = cleanStyle({ ...(c?.s ?? {}), borders: Object.keys(b).length ? b : undefined });
      ops.push({ t: 'cell', s: sheetId, r: row, c: col, cell: withStyle(c, st) });
    });
  }
  return ops;
}

/** Increase/decrease displayed decimals of a numeric format. */
export function adjustDecimals(fmt: string | undefined, delta: number, sample: Scalar): string {
  let f = fmt && fmt !== 'General' ? fmt : '';
  if (!f) {
    const decs = typeof sample === 'number' ? Math.min(10, (String(sample).split('.')[1] ?? '').length) : 0;
    f = decs ? '0.' + '0'.repeat(decs) : '0';
  }
  if (isDateFormat(f)) return f;
  return f
    .split(';')
    .map((sec) => {
      const m = /([0#,]*[0#])(\.([0#]*))?/.exec(sec);
      if (!m) return sec;
      const nd = Math.max(0, (m[3]?.length ?? 0) + delta);
      return sec.slice(0, m.index) + m[1] + (nd ? '.' + '0'.repeat(nd) : '') + sec.slice(m.index + m[0].length);
    })
    .join(';');
}

// ---------------------------------------------------------------- merges

export function mergeOps(wb: Workbook, sheetId: string, rects: Rect[], mode: 'all' | 'horizontal' | 'vertical' | 'unmerge'): Op[] {
  const s = wb.sheet(sheetId);
  let merges = s.meta.merges.filter((m) => !rects.some((r) => m.r1 <= r.r2 && r.r1 <= m.r2 && m.c1 <= r.c2 && r.c1 <= m.c2));
  const ops: Op[] = [];
  if (mode !== 'unmerge') {
    const add: Rect[] = [];
    for (const r0 of rects) {
      const r = clampRect(s, r0);
      if (mode === 'all') add.push(r);
      else if (mode === 'horizontal') for (let i = r.r1; i <= r.r2; i++) add.push({ r1: i, r2: i, c1: r.c1, c2: r.c2 });
      else for (let j = r.c1; j <= r.c2; j++) add.push({ r1: r.r1, r2: r.r2, c1: j, c2: j });
    }
    for (const m of add) {
      if (m.r1 === m.r2 && m.c1 === m.c2) continue;
      merges.push(m);
      // Only the top-left value is kept.
      forEachExisting(s, m, (row, col, c) => {
        if (row === m.r1 && col === m.c1) return;
        if (c.v !== undefined || c.f !== undefined) ops.push({ t: 'cell', s: sheetId, r: row, c: col, cell: c.s ? { s: c.s } : null });
      });
    }
  }
  merges = merges.filter((m) => m.r1 !== m.r2 || m.c1 !== m.c2);
  ops.push({ t: 'meta', s: sheetId, key: 'merges', value: merges });
  return ops;
}

// ---------------------------------------------------------------- clipboard

export interface ClipData {
  sheetId: string;
  rect: Rect;
  cells: (Cell | null)[][];
  text: string;
  html: string;
  cut: boolean;
}

function tsvEscape(t: string): string {
  return /[\t\n"]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
}

function escapeHtml(t: string): string {
  return t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function styleCss(st?: CellStyle): string {
  if (!st) return '';
  const p: string[] = [];
  if (st.bold) p.push('font-weight:bold');
  if (st.italic) p.push('font-style:italic');
  if (st.underline || st.strike) p.push(`text-decoration:${[st.underline ? 'underline' : '', st.strike ? 'line-through' : ''].join(' ').trim()}`);
  if (st.color) p.push(`color:${st.color}`);
  if (st.fill) p.push(`background-color:${st.fill}`);
  if (st.halign) p.push(`text-align:${st.halign}`);
  if (st.font) p.push(`font-family:${st.font}`);
  if (st.size) p.push(`font-size:${st.size}pt`);
  return p.join(';');
}

export function copyData(wb: Workbook, sheetId: string, rect: Rect, cut = false): ClipData {
  const s = wb.sheet(sheetId);
  const r = clampRect(s, rect);
  const cells: (Cell | null)[][] = [];
  const lines: string[] = [];
  let html = '<meta charset="utf-8"><table style="border-collapse:collapse">';
  for (let i = r.r1; i <= r.r2; i++) {
    if (s.rows.hidden2.has(i)) continue; // skip rows hidden by a filter
    const row: (Cell | null)[] = [];
    const texts: string[] = [];
    html += '<tr>';
    for (let j = r.c1; j <= r.c2; j++) {
      const c = s.get(i, j) ?? null;
      row.push(c);
      const t = wb.displayText(sheetId, i, j);
      texts.push(tsvEscape(t));
      html += `<td style="${escapeHtml(styleCss(c?.s))}">${escapeHtml(t).replace(/\n/g, '<br>')}</td>`;
    }
    html += '</tr>';
    cells.push(row);
    lines.push(texts.join('\t'));
  }
  html += '</table>';
  return { sheetId, rect: r, cells, text: lines.join('\n'), html, cut };
}

/** Parse TSV (as produced by spreadsheets) into a grid of strings. */
export function parseTSV(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = '';
  let q = false;
  const t = text.replace(/\r\n?/g, '\n');
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (q) {
      if (ch === '"') {
        if (t[i + 1] === '"') {
          cur += '"';
          i++;
        } else q = false;
      } else cur += ch;
      continue;
    }
    if (ch === '"' && cur === '') q = true;
    else if (ch === '\t') {
      row.push(cur);
      cur = '';
    } else if (ch === '\n') {
      row.push(cur);
      rows.push(row);
      row = [];
      cur = '';
    } else cur += ch;
  }
  if (cur !== '' || row.length) {
    row.push(cur);
    rows.push(row);
  }
  return rows;
}

/** Parse an HTML table from the clipboard into text + basic styles. */
export function parseHTMLTable(html: string): { text: string; style?: CellStyle }[][] | null {
  if (typeof document === 'undefined' || html.length > 4_000_000) return null;
  const template = document.createElement('template');
  template.innerHTML = html;
  const table = template.content.querySelector('table');
  if (!table) return null;
  const out: { text: string; style?: CellStyle }[][] = [];
  const occupied = new Set<string>();
  table.querySelectorAll('tr').forEach((tr, ri) => {
    const row = (out[ri] ??= []);
    let ci = 0;
    tr.querySelectorAll('td,th').forEach((td) => {
      while (occupied.has(`${ri},${ci}`)) ci++;
      const el = td as HTMLElement;
      const st: CellStyle = {};
      const css = el.style;
      const fw = css.fontWeight || (el.querySelector('b,strong') ? 'bold' : '');
      if (fw === 'bold' || Number(fw) >= 600 || td.tagName === 'TH') st.bold = true;
      if (css.fontStyle === 'italic' || el.querySelector('i,em')) st.italic = true;
      if (css.textDecoration.includes('underline')) st.underline = true;
      if (css.textDecoration.includes('line-through')) st.strike = true;
      if (css.color) st.color = cssColorToHex(css.color);
      if (css.backgroundColor && !/transparent|rgba\(0, 0, 0, 0\)/.test(css.backgroundColor)) st.fill = cssColorToHex(css.backgroundColor);
      if (['left', 'center', 'right'].includes(css.textAlign)) st.halign = css.textAlign as CellStyle['halign'];
      const text = (el.innerText ?? el.textContent ?? '').replace(/ /g, ' ');
      const br = el.innerHTML.includes('<br') ? el.innerHTML.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '') : null;
      row[ci] = { text: br !== null ? decodeEntities(br) : text.trim(), style: Object.keys(st).length ? st : undefined };
      const rs = Math.max(1, Math.min(100, Math.trunc(Number(el.getAttribute('rowspan') ?? 1)) || 1));
      const cs = Math.max(1, Math.min(100, Math.trunc(Number(el.getAttribute('colspan') ?? 1)) || 1));
      for (let a = 0; a < rs; a++) for (let b = 0; b < cs; b++) if (a || b) occupied.add(`${ri + a},${ci + b}`);
      ci += cs;
    });
  });
  for (const row of out) for (let i = 0; i < row.length; i++) row[i] ??= { text: '' };
  return out.length ? out : null;
}

function decodeEntities(s: string): string {
  const t = document.createElement('textarea');
  t.innerHTML = s;
  return t.value;
}

export function cssColorToHex(c: string): string {
  const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(c);
  if (!m) return c;
  return '#' + [m[1], m[2], m[3]].map((x) => Number(x).toString(16).padStart(2, '0')).join('');
}

export type PasteMode = 'all' | 'values' | 'formats' | 'formulas';

/** Ops to paste internal clip data with its top-left at (row, col). */
export function pasteOps(wb: Workbook, sheetId: string, target: Rect, clip: ClipData, mode: PasteMode = 'all'): Op[] {
  const s = wb.sheet(sheetId);
  const h = clip.cells.length;
  const w = clip.cells[0]?.length ?? 0;
  if (!h || !w) return [];
  // Tile when the target is an exact multiple of the clip.
  const th = target.r2 - target.r1 + 1;
  const tw = target.c2 - target.c1 + 1;
  const reps = { r: th % h === 0 && th > h ? th / h : 1, c: tw % w === 0 && tw > w ? tw / w : 1 };
  const ops: Op[] = [];
  const dest = new Set<number>();
  for (let ri = 0; ri < reps.r; ri++)
    for (let ci = 0; ci < reps.c; ci++)
      for (let i = 0; i < h; i++)
        for (let j = 0; j < w; j++) {
          const r = target.r1 + ri * h + i;
          const c = target.c1 + ci * w + j;
          dest.add(cellKey(r, c));
          const src = clip.cells[i][j];
          const old = s.get(r, c);
          let cell: Cell | null;
          const dr = r - (clip.rect.r1 + i);
          const dc = c - (clip.rect.c1 + j);
          if (mode === 'formats') cell = { ...(old ?? {}), s: src?.s };
          else if (mode === 'values') {
            const v = src ? wb.value(clip.sheetId, clip.rect.r1 + i, clip.rect.c1 + j) : null;
            cell = { ...(old?.s ? { s: old.s } : {}) };
            if (v !== null && !(typeof v === 'object')) cell.v = v;
            else if (v && typeof v === 'object') cell.v = v.code;
          } else {
            cell = src ? { ...src } : null;
            if (cell?.f !== undefined && !clip.cut) cell.f = shiftFormula(cell.f, dr, dc);
            if (mode === 'formulas' && cell) cell = { ...cell, s: old?.s };
          }
          if (cell) for (const k of Object.keys(cell) as (keyof Cell)[]) if (cell[k] === undefined) delete cell[k];
          ops.push({ t: 'cell', s: sheetId, r, c, cell: cell && Object.keys(cell).length ? cell : null });
        }
  if (clip.cut && wb.hasSheet(clip.sheetId)) {
    const src = wb.sheet(clip.sheetId);
    const dr = target.r1 - clip.rect.r1;
    const dc = target.c1 - clip.rect.c1;
    // Clear the source (except cells being overwritten), then re-point references into the moved block.
    forEachExisting(src, clip.rect, (r, c) => {
      if (clip.sheetId === sheetId && dest.has(cellKey(r, c))) return;
      ops.unshift({ t: 'cell', s: clip.sheetId, r, c, cell: null });
    });
    for (const op of moveRefOps(wb, clip.sheetId, clip.rect, sheetId, dr, dc, ops)) ops.push(op);
  }
  return ops;
}

/** After moving a block, rewrite references to it elsewhere in the workbook. */
function moveRefOps(wb: Workbook, fromSheet: string, rect: Rect, toSheet: string, dr: number, dc: number, pending: Op[]): Op[] {
  const fromName = wb.sheetNameById(fromSheet)!;
  const toName = wb.sheetNameById(toSheet)!;
  const pendingMap = new Map<string, Cell | null>();
  for (const op of pending) if (op.t === 'cell') pendingMap.set(`${op.s}|${op.r}|${op.c}`, op.cell);
  const out: Op[] = [];
  for (const s of wb.sheets) {
    const fix = (f: string) =>
      rewriteRefs(f, (ref: RefInfo) => {
        const refSheet = ref.sheet !== undefined ? wb.sheetByName(ref.sheet)?.id : s.id;
        if (refSheet !== fromSheet || ref.kind === 'cols' || ref.kind === 'rows') return undefined;
        const r1 = Math.min(ref.r1, ref.r2), r2 = Math.max(ref.r1, ref.r2), c1 = Math.min(ref.c1, ref.c2), c2 = Math.max(ref.c1, ref.c2);
        if (!(r1 >= rect.r1 && r2 <= rect.r2 && c1 >= rect.c1 && c2 <= rect.c2)) return undefined;
        const n = { ...ref, r1: ref.r1 + dr, r2: ref.r2 + dr, c1: ref.c1 + dc, c2: ref.c2 + dc };
        if (fromSheet !== toSheet || ref.sheet !== undefined || s.id !== toSheet) n.sheet = toName;
        if (fromSheet === toSheet && s.id === toSheet && ref.sheet === undefined) delete n.sheet;
        void fromName;
        return n;
      });
    const keys = new Set<number>(s.cells.keys());
    for (const op of pending) if (op.t === 'cell' && op.s === s.id) keys.add(cellKey(op.r, op.c));
    for (const k of keys) {
      const r = keyRow(k), c = keyCol(k);
      const pk = `${s.id}|${r}|${c}`;
      const cell = pendingMap.has(pk) ? pendingMap.get(pk) : s.cells.get(k);
      if (!cell || cell.f === undefined) continue;
      const nf = fix(cell.f);
      if (nf !== cell.f) out.push({ t: 'cell', s: s.id, r, c, cell: { ...cell, f: nf } });
    }
  }
  return out;
}

/** Ops to paste external text (TSV/CSV-like grid) or parsed HTML at a target. */
export function pasteTextOps(wb: Workbook, sheetId: string, at: { row: number; col: number }, grid: { text: string; style?: CellStyle }[][], mode: PasteMode = 'all'): Op[] {
  const ops: Op[] = [];
  const s = wb.sheet(sheetId);
  grid.forEach((row, i) =>
    row.forEach((item, j) => {
      const r = at.row + i, c = at.col + j;
      if (mode === 'formats') {
        const old = s.get(r, c);
        ops.push({ t: 'cell', s: sheetId, r, c, cell: withStyle(old, item.style) });
        return;
      }
      const base = inputOps(wb, sheetId, r, c, mode === 'values' && item.text.startsWith('=') ? "'" + item.text : item.text);
      if (item.style && mode === 'all') {
        const op = base[0] as Extract<Op, { t: 'cell' }>;
        op.cell = { ...(op.cell ?? {}), s: cleanStyle({ ...(op.cell?.s ?? {}), ...item.style }) };
      }
      ops.push(...base);
    }),
  );
  return ops;
}

// ---------------------------------------------------------------- autofill

const MONTH_LISTS = [MONTHS, MONTHS.map((m) => m.slice(0, 3))];
const DAY_LISTS = [DAYS, DAYS.map((d) => d.slice(0, 3))];

function listSeries(texts: string[]): ((k: number) => string) | null {
  for (const list of [...MONTH_LISTS, ...DAY_LISTS]) {
    const idx = texts.map((t) => list.findIndex((x) => x.toLowerCase() === t.toLowerCase()));
    if (idx.some((i) => i < 0)) continue;
    const step = idx.length > 1 ? (idx[1] - idx[0] + list.length) % list.length : 1;
    const caseOf = (t: string, s: string) => (t === t.toUpperCase() ? s.toUpperCase() : t === t.toLowerCase() ? s.toLowerCase() : s);
    const n = list.length;
    return (k) => caseOf(texts[0], list[(((idx[0] + step * k) % n) + n) % n]);
  }
  return null;
}

function linearFit(ys: number[]): { a: number; b: number } {
  const n = ys.length;
  if (n === 1) return { a: ys[0], b: 0 };
  const mx = (n - 1) / 2;
  const my = ys.reduce((s, y) => s + y, 0) / n;
  let num = 0, den = 0;
  ys.forEach((y, x) => {
    num += (x - mx) * (y - my);
    den += (x - mx) ** 2;
  });
  const b = num / den;
  return { a: my - b * mx, b };
}

/** Values for one line of autofill. `src` are the source cells in order; k indexes target positions (k >= src.length or < 0). */
function seriesFor(src: (Cell | undefined)[]): (k: number) => Cell | null {
  const n = src.length;
  const cells = src.map((c) => c ?? null);
  const nums = cells.every((c) => c && c.f === undefined && typeof c.v === 'number');
  if (nums && n >= 2) {
    const ys = cells.map((c) => c!.v as number);
    const { a, b } = linearFit(ys);
    return (k) => ({ ...cells[((k % n) + n) % n]!, v: Number((a + b * k).toPrecision(15)) });
  }
  if (nums && n === 1 && isDateFormat(cells[0]!.s?.fmt)) {
    return (k) => ({ ...cells[0]!, v: (cells[0]!.v as number) + k });
  }
  const texts = cells.map((c) => (c && c.f === undefined && typeof c.v === 'string' ? c.v : null));
  if (texts.every((t) => t !== null)) {
    const ls = listSeries(texts as string[]);
    if (ls) return (k) => ({ ...cells[((k % n) + n) % n]!, v: ls(k) });
    const m = (texts as string[]).map((t) => /^(.*?)(\d+)$/.exec(t));
    if (m.every((x) => x && x[1] === m[0]![1])) {
      const ys = m.map((x) => Number(x![2]));
      const { a, b } = n >= 2 ? linearFit(ys) : { a: ys[0], b: 1 };
      const pad = m[0]![2].startsWith('0') ? m[0]![2].length : 0;
      return (k) => {
        const v = Math.round(a + b * k);
        return { ...cells[((k % n) + n) % n]!, v: m[0]![1] + (v < 0 ? String(v) : String(v).padStart(pad, '0')) };
      };
    }
  }
  return (k) => cells[((k % n) + n) % n];
}

/** Ops to autofill from `src` into the larger `dest` rect (which contains src). */
export function fillOps(wb: Workbook, sheetId: string, src: Rect, dest: Rect): Op[] {
  const s = wb.sheet(sheetId);
  const ops: Op[] = [];
  const vertical = dest.c1 === src.c1 && dest.c2 === src.c2;
  if (vertical) {
    const n = src.r2 - src.r1 + 1;
    for (let c = src.c1; c <= src.c2; c++) {
      const line = Array.from({ length: n }, (_, i) => s.get(src.r1 + i, c));
      const f = seriesFor(line);
      for (let r = dest.r1; r <= dest.r2; r++) {
        if (r >= src.r1 && r <= src.r2) continue;
        const k = r - src.r1;
        const srcRow = src.r1 + (((k % n) + n) % n);
        let cell = f(k);
        if (cell?.f !== undefined) cell = { ...cell, f: shiftFormula(cell.f, r - srcRow, 0) };
        ops.push({ t: 'cell', s: sheetId, r, c, cell: cell ? { ...cell } : null });
      }
    }
  } else {
    const n = src.c2 - src.c1 + 1;
    for (let r = src.r1; r <= src.r2; r++) {
      const line = Array.from({ length: n }, (_, j) => s.get(r, src.c1 + j));
      const f = seriesFor(line);
      for (let c = dest.c1; c <= dest.c2; c++) {
        if (c >= src.c1 && c <= src.c2) continue;
        const k = c - src.c1;
        const srcCol = src.c1 + (((k % n) + n) % n);
        let cell = f(k);
        if (cell?.f !== undefined) cell = { ...cell, f: shiftFormula(cell.f, 0, c - srcCol) };
        ops.push({ t: 'cell', s: sheetId, r, c, cell: cell ? { ...cell } : null });
      }
    }
  }
  return ops;
}

// ---------------------------------------------------------------- sorting

export interface SortKey {
  col: number;
  asc: boolean;
}

/** Ops to sort the rows of `rect` (skipping a header row) by keys. */
export function sortOps(wb: Workbook, sheetId: string, rect0: Rect, keys: SortKey[], header = false): Op[] {
  const s = wb.sheet(sheetId);
  const ext = s.usedBounds();
  const rect = { ...rect0, r2: Math.min(rect0.r2, Math.max(ext.rows - 1, rect0.r1)), c2: Math.min(rect0.c2, Math.max(ext.cols - 1, rect0.c1)) };
  const r1 = rect.r1 + (header ? 1 : 0);
  const rows: number[] = [];
  for (let r = r1; r <= rect.r2; r++) if (!s.rows.hidden2.has(r)) rows.push(r);
  const vals = (r: number, c: number) => wb.value(sheetId, r, c);
  const order = [...rows].sort((a, b) => {
    for (const k of keys) {
      const x = vals(a, k.col), y = vals(b, k.col);
      const xe = x === null || x === '', ye = y === null || y === '';
      if (xe && ye) continue;
      if (xe) return 1; // blanks always last
      if (ye) return -1;
      const c = compareScalars(x, y);
      if (c) return k.asc ? c : -c;
    }
    return a - b;
  });
  const ops: Op[] = [];
  order.forEach((srcRow, i) => {
    const dstRow = rows[i];
    if (srcRow === dstRow) return;
    for (let c = rect.c1; c <= rect.c2; c++) {
      const cell = s.get(srcRow, c);
      const moved = cell?.f !== undefined ? { ...cell, f: shiftFormula(cell.f, dstRow - srcRow, 0) } : cell ?? null;
      ops.push({ t: 'cell', s: sheetId, r: dstRow, c, cell: moved ? { ...moved } : null });
    }
  });
  return ops;
}

/** Remove duplicate rows within a rect (by all columns). Returns ops and the number removed. */
export function removeDuplicatesOps(wb: Workbook, sheetId: string, rect: Rect, header = false): { ops: Op[]; removed: number } {
  const s = wb.sheet(sheetId);
  const ext = s.usedBounds();
  const r2 = Math.min(rect.r2, ext.rows - 1);
  const seen = new Set<string>();
  const keep: number[] = [];
  const start = rect.r1 + (header ? 1 : 0);
  for (let r = start; r <= r2; r++) {
    const key: string[] = [];
    for (let c = rect.c1; c <= rect.c2; c++) key.push(wb.displayText(sheetId, r, c).toLowerCase());
    const k = key.join('\u0000');
    if (seen.has(k)) continue;
    seen.add(k);
    keep.push(r);
  }
  const ops: Op[] = [];
  let dst = start;
  for (const src of keep) {
    if (src !== dst)
      for (let c = rect.c1; c <= rect.c2; c++) {
        const cell = s.get(src, c);
        ops.push({ t: 'cell', s: sheetId, r: dst, c, cell: cell?.f !== undefined ? { ...cell, f: shiftFormula(cell.f, dst - src, 0) } : cell ? { ...cell } : null });
      }
    dst++;
  }
  for (let r = dst; r <= r2; r++) for (let c = rect.c1; c <= rect.c2; c++) if (s.get(r, c)) ops.push({ t: 'cell', s: sheetId, r, c, cell: null });
  return { ops, removed: r2 - start + 1 - keep.length };
}

// ---------------------------------------------------------------- find & replace

export interface FindOptions {
  matchCase: boolean;
  entireCell: boolean;
  regex: boolean;
  formulas: boolean; // search formula text instead of displayed values
  allSheets: boolean;
}

export interface FindMatch {
  sheetId: string;
  row: number;
  col: number;
}

function makeMatcher(query: string, o: FindOptions): RegExp | null {
  if (!query) return null;
  let src = o.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (o.entireCell) src = `^(?:${src})$`;
  try {
    return new RegExp(src, o.matchCase ? 'g' : 'gi');
  } catch {
    return null;
  }
}

function searchText(wb: Workbook, sheetId: string, r: number, c: number, cell: Cell, o: FindOptions): string {
  if (o.formulas && cell.f !== undefined) return '=' + cell.f;
  if (cell.f === undefined && cell.v === undefined) return '';
  return wb.displayText(sheetId, r, c);
}

export function findAll(wb: Workbook, query: string, o: FindOptions, sheetId: string): FindMatch[] {
  const re = makeMatcher(query, o);
  if (!re) return [];
  const out: FindMatch[] = [];
  const sheets = o.allSheets ? wb.sheets : [wb.sheet(sheetId)];
  for (const s of sheets) {
    const list: FindMatch[] = [];
    for (const [k, c] of s.cells) {
      const r = keyRow(k), col = keyCol(k);
      const t = searchText(wb, s.id, r, col, c, o);
      re.lastIndex = 0;
      if (t && re.test(t)) list.push({ sheetId: s.id, row: r, col });
    }
    list.sort((a, b) => a.row - b.row || a.col - b.col);
    for (const m of list) out.push(m);
  }
  return out;
}

export function replaceOps(wb: Workbook, matches: FindMatch[], query: string, replacement: string, o: FindOptions): Op[] {
  const re = makeMatcher(query, o);
  if (!re) return [];
  const ops: Op[] = [];
  for (const m of matches) {
    const s = wb.sheet(m.sheetId);
    const c = s.get(m.row, m.col);
    if (!c) continue;
    if (c.f !== undefined) {
      if (!o.formulas) continue;
      const nf = ('=' + c.f).replace(re, replacement);
      ops.push(...inputOps(wb, m.sheetId, m.row, m.col, nf));
    } else {
      const t = wb.inputText(m.sheetId, m.row, m.col);
      re.lastIndex = 0;
      const nt = t.replace(re, replacement);
      if (nt !== t) ops.push(...inputOps(wb, m.sheetId, m.row, m.col, nt));
    }
  }
  return ops;
}

// ---------------------------------------------------------------- selection statistics

export interface SelectionStats {
  sum: number;
  count: number; // non-empty
  numbers: number;
  min: number;
  max: number;
  avg: number;
}

export function selectionStats(wb: Workbook, sheetId: string, rects: Rect[]): SelectionStats | null {
  const s = wb.sheet(sheetId);
  let sum = 0, count = 0, numbers = 0, min = Infinity, max = -Infinity;
  const seen = new Set<number>();
  for (const r0 of rects) {
    const ext = wb.engine.usedBounds(sheetId);
    const r = { ...r0, r2: Math.min(r0.r2, ext.rows - 1), c2: Math.min(r0.c2, ext.cols - 1) };
    if (r.r2 < r.r1 || r.c2 < r.c1) continue;
    const visit = (row: number, col: number) => {
      const k = cellKey(row, col);
      if (seen.has(k) || s.rows.isHidden(row)) return;
      seen.add(k);
      const v = wb.value(sheetId, row, col);
      if (v === null) return;
      count++;
      if (typeof v === 'number') {
        numbers++;
        sum += v;
        if (v < min) min = v;
        if (v > max) max = v;
      }
    };
    if ((r.r2 - r.r1 + 1) * (r.c2 - r.c1 + 1) > 200_000) forEachExisting(s, r, (row, col) => visit(row, col));
    else forEachCell(r, visit);
  }
  if (count === 0) return null;
  return { sum, count, numbers, min, max, avg: numbers ? sum / numbers : 0 };
}

export { formatValue };

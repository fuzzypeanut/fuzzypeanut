// Workbook: sheets, named ranges, undoable operations and the calc engine binding.
import { Engine, type EngineSource, type RawCell, type RecalcStats } from '../engine/engine';
import { rewriteRefs, type RefInfo } from '../engine/parser';
import { formatValue } from '../engine/format';
import { cellKey, keyCol, keyRow, MAX_COLS, MAX_ROWS, type Rect, type Scalar } from '../engine/types';
import { Sheet } from './sheet';
import { clone, type Cell, type NamedRange, type Op, type SheetJSON, type SheetMeta, type WorkbookJSON } from './types';
import { matchesCondition } from './conditions';

export interface Txn {
  label: string;
  inverse: Op[];
  ui?: unknown;
}

export interface ChangeEvent {
  ops: Op[];
  local: boolean;
  stats?: RecalcStats;
}

let idCounter = 0;
export const newId = (p = 'id') => `${p}${Date.now().toString(36)}${(idCounter++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

type Span = [number, number];

/** Adjust an index span for an insert (del=false) or delete of n at i. null = removed. */
export function adjustSpan(a: number, b: number, i: number, n: number, del: boolean): Span | null {
  if (!del) return [a >= i ? a + n : a, b >= i ? b + n : b];
  const e = i + n - 1;
  if (a >= i && b <= e) return null;
  return [a < i ? a : a > e ? a - n : i, b < i ? b : b > e ? b - n : i - 1];
}

export function adjustRect(r: Rect, axis: 'row' | 'col', i: number, n: number, del: boolean): Rect | null {
  if (axis === 'row') {
    const s = adjustSpan(r.r1, r.r2, i, n, del);
    return s ? { ...r, r1: s[0], r2: s[1] } : null;
  }
  const s = adjustSpan(r.c1, r.c2, i, n, del);
  return s ? { ...r, c1: s[0], c2: s[1] } : null;
}

export class Workbook implements EngineSource {
  sheets: Sheet[] = [];
  names = new Map<string, NamedRange>();
  title = 'Untitled spreadsheet';
  engine: Engine;
  undoStack: Txn[] = [];
  redoStack: Txn[] = [];
  private listeners = new Set<(e: ChangeEvent) => void>();
  private byName = new Map<string, Sheet>();
  private byId = new Map<string, Sheet>();
  lastStats: RecalcStats | null = null;
  readOnly = false;

  constructor() {
    this.engine = new Engine(this);
  }

  // ------------------------------------------------------------ EngineSource

  sheetIds() {
    return this.sheets.map((s) => s.id);
  }
  sheetIdByName(name: string) {
    return this.byName.get(name.toLowerCase())?.id;
  }
  sheetNameById(id: string) {
    return this.byId.get(id)?.name;
  }
  sheetCells(sheetId: string): Map<number, RawCell> | undefined {
    return this.byId.get(sheetId)?.cells;
  }
  usedBounds(sheetId: string) {
    return this.byId.get(sheetId)?.usedBounds() ?? { rows: 0, cols: 0 };
  }
  forEachFormula(cb: (sheetId: string, row: number, col: number, f: string) => void) {
    for (const s of this.sheets) for (const [k, c] of s.cells) if (c.f !== undefined) cb(s.id, keyRow(k), keyCol(k), c.f);
  }
  getName(name: string) {
    const n = this.names.get(name.toUpperCase());
    return n && this.byId.has(n.sheetId) ? { sheetId: n.sheetId, rect: n.rect } : undefined;
  }

  // ------------------------------------------------------------ access

  sheet(id: string): Sheet {
    const s = this.byId.get(id);
    if (!s) throw new Error(`No sheet ${id}`);
    return s;
  }
  sheetByName(name: string): Sheet | undefined {
    return this.byName.get(name.toLowerCase());
  }
  hasSheet(id: string) {
    return this.byId.has(id);
  }

  /** Computed value of a cell. */
  value(sheetId: string, row: number, col: number): Scalar {
    return this.engine.value(sheetId, row, col);
  }

  /** Effective number format: explicit, else inferred from the formula. */
  formatOf(sheetId: string, row: number, col: number): string | undefined {
    const c = this.byId.get(sheetId)?.get(row, col);
    return c?.s?.fmt ?? (c?.f !== undefined ? this.engine.inferredFormat(sheetId, row, col) : undefined);
  }

  /** Text shown in the cell. */
  displayText(sheetId: string, row: number, col: number): string {
    return formatValue(this.value(sheetId, row, col), this.formatOf(sheetId, row, col)).text;
  }

  /** What the formula bar shows for a cell. */
  inputText(sheetId: string, row: number, col: number): string {
    const c = this.byId.get(sheetId)?.get(row, col);
    if (!c) return '';
    if (c.f !== undefined) return '=' + c.f;
    if (c.v === undefined || c.v === null) return '';
    if (typeof c.v === 'boolean') return c.v ? 'TRUE' : 'FALSE';
    if (typeof c.v === 'number') {
      const fmt = c.s?.fmt;
      if (fmt && fmt !== 'General') {
        const t = formatValue(c.v, fmt).text;
        // Show dates/times as formatted; percentages as percent; others raw.
        if (/[dmyhs]/i.test(fmt.replace(/"[^"]*"/g, '')) && !/[0#]/.test(fmt)) return t;
        if (fmt.includes('%')) return `${Number((c.v * 100).toPrecision(15))}%`;
      }
      return String(Number(c.v.toPrecision(15)));
    }
    const s = c.v;
    // Text that would otherwise be parsed as a number/formula keeps its apostrophe.
    if (/^[=+\-]/.test(s) && s.length > 1) return "'" + s;
    return s;
  }

  // ------------------------------------------------------------ events

  onChange(fn: (e: ChangeEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit(e: ChangeEvent) {
    for (const l of this.listeners) l(e);
  }

  // ------------------------------------------------------------ transactions

  /** Apply ops as one undoable transaction. */
  apply(ops: Op[], label = 'Edit', ui?: unknown): Txn | null {
    if (!ops.length) return null;
    const inverse = this.applyRaw(ops, true);
    const txn: Txn = { label, inverse, ui };
    this.undoStack.push(txn);
    if (this.undoStack.length > 500) this.undoStack.shift();
    this.redoStack = [];
    return txn;
  }

  /** Apply ops from a collaborator (not added to the undo stack). */
  applyRemote(ops: Op[]) {
    this.applyRaw(ops, false);
  }

  applyCollaborativeCells(ops: Op[]) {
    const changed=new Set(ops.flatMap(op=>op.t==='cell'?[JSON.stringify([op.s,op.r,op.c])]:[]));
    if (ops.some(op=>op.t!=='cell')) throw new Error('Expected cell updates');
    // Keep only local cell transactions that cannot overwrite a peer's edit.
    const unaffected=(txn:Txn)=>txn.inverse.every(op=>op.t==='cell' && !changed.has(JSON.stringify([op.s,op.r,op.c])));
    this.undoStack=this.undoStack.filter(unaffected);
    this.redoStack=this.redoStack.filter(unaffected);
    this.applyRemote(ops);
  }

  undo(): Txn | null {
    const t = this.undoStack.pop();
    if (!t) return null;
    const inv = this.applyRaw(t.inverse, true);
    const redo = { label: t.label, inverse: inv, ui: t.ui };
    this.redoStack.push(redo);
    return t;
  }

  redo(): Txn | null {
    const t = this.redoStack.pop();
    if (!t) return null;
    const inv = this.applyRaw(t.inverse, true);
    this.undoStack.push({ label: t.label, inverse: inv, ui: t.ui });
    return t;
  }

  private applyRaw(ops: Op[], local: boolean): Op[] {
    const invGroups: Op[][] = [];
    const changedCells: { sheetId: string; row: number; col: number }[] = [];
    let rebuild = false;
    for (const op of ops) {
      const inv = this.applyOp(op, changedCells);
      if (op.t !== 'cell' && op.t !== 'size' && op.t !== 'hide' && op.t !== 'meta' && op.t !== 'title') rebuild = true;
      invGroups.push(inv);
    }
    let stats: RecalcStats | undefined;
    if (rebuild) stats = this.engine.rebuild();
    else if (changedCells.length) stats = this.engine.update(changedCells);
    if (stats) this.lastStats = stats;
    this.refreshFilters();
    this.emit({ ops, local, stats });
    const inverse: Op[] = [];
    for (let i = invGroups.length - 1; i >= 0; i--) for (const op of invGroups[i]) inverse.push(op);
    return inverse;
  }

  private indexSheets() {
    this.byName = new Map(this.sheets.map((s) => [s.name.toLowerCase(), s]));
    this.byId = new Map(this.sheets.map((s) => [s.id, s]));
  }

  private applyOp(op: Op, changed: { sheetId: string; row: number; col: number }[]): Op[] {
    switch (op.t) {
      case 'cell': {
        const s = this.sheet(op.s);
        const old = s.get(op.r, op.c) ?? null;
        s.set(op.r, op.c, op.cell);
        if (op.r >= s.meta.dims.rows || op.c >= s.meta.dims.cols) {
          s.meta.dims = { rows: Math.max(s.meta.dims.rows, op.r + 1), cols: Math.max(s.meta.dims.cols, op.c + 1) };
          s.syncAxes();
        }
        changed.push({ sheetId: op.s, row: op.r, col: op.c });
        return [{ t: 'cell', s: op.s, r: op.r, c: op.c, cell: old }];
      }
      case 'size': {
        const s = this.sheet(op.s);
        const key = op.axis === 'row' ? 'rowSizes' : 'colSizes';
        const m = new Map(s.meta[key]);
        const old = m.get(op.i) ?? null;
        if (op.size === null) m.delete(op.i);
        else m.set(op.i, op.size);
        s.meta[key] = [...m];
        s.syncAxes();
        return [{ ...op, size: old }];
      }
      case 'hide': {
        const s = this.sheet(op.s);
        const key = op.axis === 'row' ? 'hiddenRows' : 'hiddenCols';
        const set = new Set(s.meta[key]);
        const old = set.has(op.i);
        if (op.hidden) set.add(op.i);
        else set.delete(op.i);
        s.meta[key] = [...set];
        s.syncAxes();
        return [{ ...op, hidden: old }];
      }
      case 'meta': {
        const s = this.sheet(op.s);
        const old = clone(s.meta[op.key]);
        (s.meta as unknown as Record<string, unknown>)[op.key] = clone(op.value);
        s.syncAxes();
        return [{ t: 'meta', s: op.s, key: op.key, value: old }];
      }
      case 'title': {
        const old = this.title;
        this.title = op.title;
        return [{ t: 'title', title: old }];
      }
      case 'addSheet': {
        const s = Sheet.fromJSON(op.sheet);
        this.sheets.splice(Math.min(op.index, this.sheets.length), 0, s);
        this.indexSheets();
        return [{ t: 'removeSheet', s: s.id }];
      }
      case 'removeSheet': {
        const idx = this.sheets.findIndex((x) => x.id === op.s);
        if (idx < 0) return [];
        const s = this.sheets[idx];
        const json = s.toJSON();
        this.sheets.splice(idx, 1);
        this.indexSheets();
        return [{ t: 'addSheet', sheet: json, index: idx }];
      }
      case 'renameSheet': {
        const s = this.sheet(op.s);
        const oldName = s.name;
        s.name = op.name;
        this.indexSheets();
        this.rewriteAll((ref) => {
          if (ref.sheet !== undefined && ref.sheet.toLowerCase() === oldName.toLowerCase()) return { ...ref, sheet: op.name };
          return undefined;
        }, () => false);
        return [{ t: 'renameSheet', s: op.s, name: oldName }];
      }
      case 'moveSheet': {
        const idx = this.sheets.findIndex((x) => x.id === op.s);
        const [s] = this.sheets.splice(idx, 1);
        this.sheets.splice(op.index, 0, s);
        return [{ t: 'moveSheet', s: op.s, index: idx }];
      }
      case 'name': {
        const key = op.name.toUpperCase();
        const old = this.names.get(key) ?? null;
        if (op.def) this.names.set(key, clone(op.def));
        else this.names.delete(key);
        return [{ t: 'name', name: op.name, def: old }];
      }
      case 'insert':
      case 'delete':
        return this.applyStructural(op);
    }
  }

  /** Rewrite formula references in every cell, chart range and rule formula. Returns the cells changed. */
  private rewriteAll(fn: (ref: RefInfo, onSheet: Sheet) => RefInfo | null | undefined, skipSheet: (s: Sheet) => boolean) {
    for (const s of this.sheets) {
      if (skipSheet(s)) continue;
      const rw = (text: string) => rewriteRefs(text, (ref) => fn(ref, s));
      for (const [k, c] of s.cells) {
        if (c.f === undefined) continue;
        const nf = rw(c.f);
        if (nf !== c.f) s.cells.set(k, { ...c, f: nf });
      }
      const m = s.meta;
      m.charts = m.charts.map((ch) => ({ ...ch, range: rw(ch.range) }));
      m.condFormats = m.condFormats.map((cf) => (cf.type === 'formula' ? { ...cf, values: cf.values.map(rw) } : cf));
      m.validations = m.validations.map((v) => (v.type === 'listRange' || v.type === 'formula' ? { ...v, values: v.values.map(rw) } : v));
    }
  }

  private applyStructural(op: Extract<Op, { t: 'insert' | 'delete' }>): Op[] {
    const target = this.sheet(op.s);
    const del = op.t === 'delete';
    const axis = op.axis;
    // Snapshot for the inverse.
    const beforeFormulas = new Map<string, Map<number, Cell>>();
    for (const s of this.sheets) {
      const m = new Map<number, Cell>();
      for (const [k, c] of s.cells) if (c.f !== undefined) m.set(k, c);
      beforeFormulas.set(s.id, m);
    }
    const beforeMeta = new Map(this.sheets.map((s) => [s.id, clone(s.meta)]));
    const beforeNames = new Map(this.names);
    const deletedCells: [number, number, Cell][] = [];

    // 1. Rewrite references everywhere.
    const adjRef = (ref: RefInfo, onSheet: Sheet): RefInfo | null | undefined => {
      const refSheet = ref.sheet !== undefined ? this.sheetByName(ref.sheet) : onSheet;
      if (refSheet !== target) return undefined;
      if (axis === 'row' && ref.kind === 'cols') return undefined;
      if (axis === 'col' && ref.kind === 'rows') return undefined;
      const r = { ...ref };
      const [a, b] = axis === 'row' ? [Math.min(r.r1, r.r2), Math.max(r.r1, r.r2)] : [Math.min(r.c1, r.c2), Math.max(r.c1, r.c2)];
      const span = adjustSpan(a, b, op.i, op.n, del);
      if (!span) return null;
      if (span[0] === a && span[1] === b) return undefined;
      if (axis === 'row') {
        r.r1 = span[0];
        r.r2 = span[1];
        if (r.kind === 'cell') r.r2 = r.r1;
      } else {
        r.c1 = span[0];
        r.c2 = span[1];
        if (r.kind === 'cell') r.c2 = r.c1;
      }
      if (r.r2 >= MAX_ROWS || r.c2 >= MAX_COLS) return null;
      return r;
    };
    this.rewriteAll(adjRef, () => false);

    // 2. Move cells on the target sheet.
    const moved = new Map<number, Cell>();
    for (const [k, c] of target.cells) {
      const r = keyRow(k);
      const cc = keyCol(k);
      const idx = axis === 'row' ? r : cc;
      let ni = idx;
      if (del) {
        if (idx >= op.i && idx < op.i + op.n) {
          deletedCells.push([r, cc, beforeFormulas.get(target.id)!.get(k) ?? c]);
          continue;
        }
        if (idx >= op.i + op.n) ni = idx - op.n;
      } else if (idx >= op.i) ni = idx + op.n;
      moved.set(axis === 'row' ? cellKey(ni, cc) : cellKey(r, ni), c);
    }
    target.cells = moved;
    target.touch();

    // 3. Adjust metadata.
    const m = target.meta;
    const adj = (r: Rect) => adjustRect(r, axis, op.i, op.n, del);
    const adjIdx = (i: number) => {
      const s = adjustSpan(i, i, op.i, op.n, del);
      return s ? s[0] : null;
    };
    m.merges = m.merges.map(adj).filter((x): x is Rect => !!x && (x.r1 !== x.r2 || x.c1 !== x.c2));
    m.condFormats = m.condFormats
      .map((cf) => ({ ...cf, ranges: cf.ranges.map(adj).filter((x): x is Rect => !!x) }))
      .filter((cf) => cf.ranges.length);
    m.validations = m.validations
      .map((v) => ({ ...v, ranges: v.ranges.map(adj).filter((x): x is Rect => !!x) }))
      .filter((v) => v.ranges.length);
    if (m.filter) {
      const fr = adj(m.filter.rect);
      if (!fr) m.filter = null;
      else {
        const crit: Record<number, (typeof m.filter.criteria)[number]> = {};
        for (const [col, c] of Object.entries(m.filter.criteria)) {
          const nc = axis === 'col' ? adjIdx(Number(col)) : Number(col);
          if (nc !== null) crit[nc] = c;
        }
        m.filter = { ...m.filter, rect: fr, criteria: crit };
      }
    }
    m.comments = m.comments
      .map((t) => {
        const i = adjIdx(axis === 'row' ? t.row : t.col);
        if (i === null) return null;
        return axis === 'row' ? { ...t, row: i } : { ...t, col: i };
      })
      .filter((t): t is NonNullable<typeof t> => !!t);
    const shiftPairs = (pairs: [number, number][]) =>
      pairs.map(([i, v]) => [adjIdx(i), v] as [number | null, number]).filter((p): p is [number, number] => p[0] !== null);
    const shiftList = (list: number[]) => list.map(adjIdx).filter((x): x is number => x !== null);
    if (axis === 'row') {
      m.rowSizes = shiftPairs(m.rowSizes);
      m.hiddenRows = shiftList(m.hiddenRows);
      m.dims = { ...m.dims, rows: Math.max(1, m.dims.rows + (del ? -op.n : op.n)) };
    } else {
      m.colSizes = shiftPairs(m.colSizes);
      m.hiddenCols = shiftList(m.hiddenCols);
      m.dims = { ...m.dims, cols: Math.max(1, m.dims.cols + (del ? -op.n : op.n)) };
    }
    target.syncAxes();

    // Named ranges.
    for (const [k, n] of this.names) {
      if (n.sheetId !== target.id) continue;
      const r = adj(n.rect);
      if (r) this.names.set(k, { ...n, rect: r });
    }

    // 4. Build the inverse.
    const inv: Op[] = [{ t: del ? 'insert' : 'delete', s: op.s, axis, i: op.i, n: op.n }];
    for (const [r, c, cell] of deletedCells) inv.push({ t: 'cell', s: op.s, r, c, cell });
    for (const s of this.sheets) {
      const before = beforeFormulas.get(s.id)!;
      for (const [k, cell] of before) {
        // Position after the inverse runs equals the original position.
        let nk = k;
        if (s === target) {
          const r = keyRow(k), c = keyCol(k);
          const idx = axis === 'row' ? r : c;
          if (del && idx >= op.i && idx < op.i + op.n) continue; // restored above
          const ni = del ? (idx >= op.i + op.n ? idx - op.n : idx) : idx >= op.i ? idx + op.n : idx;
          nk = axis === 'row' ? cellKey(ni, c) : cellKey(r, ni);
        }
        const now = s.cells.get(nk);
        if (now?.f !== cell.f) inv.push({ t: 'cell', s: s.id, r: keyRow(k), c: keyCol(k), cell });
      }
      const bm = beforeMeta.get(s.id)!;
      for (const key of Object.keys(bm) as (keyof SheetMeta)[]) {
        if (key === 'dims') continue;
        if (JSON.stringify(bm[key]) !== JSON.stringify(s.meta[key])) inv.push({ t: 'meta', s: s.id, key, value: bm[key] });
      }
    }
    for (const [k, n] of beforeNames) if (JSON.stringify(this.names.get(k)) !== JSON.stringify(n)) inv.push({ t: 'name', name: n.name, def: n });
    return inv;
  }

  // ------------------------------------------------------------ filters

  /** Recompute rows hidden by each sheet's filter. */
  refreshFilters() {
    for (const s of this.sheets) {
      const f = s.meta.filter;
      const hidden = new Set<number>();
      if (f) {
        for (let r = f.rect.r1 + 1; r <= f.rect.r2; r++) {
          for (const [colStr, crit] of Object.entries(f.criteria)) {
            const col = Number(colStr);
            const text = this.displayText(s.id, r, col);
            if (crit.hidden && crit.hidden.includes(text)) {
              hidden.add(r);
              break;
            }
            if (crit.cond && !matchesCondition(crit.cond.type, crit.cond.values, this.value(s.id, r, col), text)) {
              hidden.add(r);
              break;
            }
          }
        }
      }
      const prev = s.rows.hidden2;
      if (prev.size !== hidden.size || [...hidden].some((h) => !prev.has(h))) {
        s.rows.hidden2 = hidden;
        s.rows.invalidate();
      }
    }
  }

  // ------------------------------------------------------------ (de)serialization

  toJSON(): WorkbookJSON {
    return {
      format: 'fuzzypeanut-sheets',
      version: 1,
      title: this.title,
      sheets: this.sheets.map((s) => s.toJSON()),
      names: [...this.names.values()],
    };
  }

  static fromJSON(j: WorkbookJSON): Workbook {
    const wb = new Workbook();
    wb.load(j);
    return wb;
  }

  /** Replace all content (clears undo history). */
  load(j: WorkbookJSON) {
    this.title = j.title;
    this.sheets = j.sheets.map((s) => Sheet.fromJSON(s));
    if (!this.sheets.length) this.sheets.push(new Sheet(newId('s'), 'Sheet1'));
    this.names = new Map(j.names.map((n) => [n.name.toUpperCase(), n]));
    this.indexSheets();
    this.undoStack = [];
    this.redoStack = [];
    this.lastStats = this.engine.rebuild();
    this.refreshFilters();
    this.emit({ ops: [], local: true, stats: this.lastStats });
  }

  static blank(): Workbook {
    const wb = new Workbook();
    wb.load({ format: 'fuzzypeanut-sheets', version: 1, title: 'Untitled spreadsheet', sheets: [new Sheet(newId('s'), 'Sheet1').toJSON()], names: [] });
    return wb;
  }

  /** A fresh sheet name like "Sheet3". */
  nextSheetName(base = 'Sheet'): string {
    for (let i = 1; ; i++) {
      const n = `${base}${i}`;
      if (!this.sheetByName(n)) return n;
    }
  }
}

export function sheetJSON(name: string, id = newId('s')): SheetJSON {
  return new Sheet(id, name).toJSON();
}

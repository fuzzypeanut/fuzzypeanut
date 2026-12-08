// A worksheet: sparse cell storage plus layout metadata.
import { cellKey, keyCol, keyRow, type Rect } from '../engine/types';
import {
  DEFAULT_COLS, DEFAULT_COL_WIDTH, DEFAULT_ROWS, DEFAULT_ROW_HEIGHT,
  clone, type Cell, type SheetJSON, type SheetMeta,
} from './types';

export function emptyMeta(): SheetMeta {
  return {
    merges: [],
    condFormats: [],
    validations: [],
    charts: [],
    filter: null,
    comments: [],
    frozen: { rows: 0, cols: 0 },
    tabColor: null,
    gridlines: true,
    dims: { rows: DEFAULT_ROWS, cols: DEFAULT_COLS },
    rowSizes: [],
    colSizes: [],
    hiddenRows: [],
    hiddenCols: [],
  };
}

/** Variable-size axis (rows or columns) with fast offset lookups. */
export class Axis {
  sizes = new Map<number, number>();
  hidden = new Set<number>();
  /** Extra hidden set (rows hidden by a filter). */
  hidden2: Set<number> = new Set();
  private prefix: Float64Array | null = null;
  private prefixCount = 0;

  constructor(public count: number, public readonly def: number) {}

  invalidate() {
    this.prefix = null;
  }

  size(i: number): number {
    if (this.hidden.has(i) || this.hidden2.has(i)) return 0;
    return this.sizes.get(i) ?? this.def;
  }

  isHidden(i: number): boolean {
    return this.hidden.has(i) || this.hidden2.has(i);
  }

  private ensure() {
    if (this.prefix && this.prefixCount === this.count) return;
    const p = new Float64Array(this.count + 1);
    let acc = 0;
    for (let i = 0; i < this.count; i++) {
      p[i] = acc;
      acc += this.size(i);
    }
    p[this.count] = acc;
    this.prefix = p;
    this.prefixCount = this.count;
  }

  /** Pixel offset of the start of index i. */
  offset(i: number): number {
    this.ensure();
    if (i <= 0) return 0;
    if (i >= this.count) return this.prefix![this.count] + (i - this.count) * this.def;
    return this.prefix![i];
  }

  total(): number {
    return this.offset(this.count);
  }

  /** Index at a pixel offset. */
  indexAt(px: number): number {
    this.ensure();
    const p = this.prefix!;
    if (px <= 0) return 0;
    if (px >= p[this.count]) return this.count - 1;
    let lo = 0;
    let hi = this.count - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (p[mid] <= px) lo = mid;
      else hi = mid - 1;
    }
    // skip zero-width (hidden) entries
    while (lo < this.count - 1 && this.size(lo) === 0) lo++;
    return lo;
  }
}

export class Sheet {
  cells = new Map<number, Cell>();
  meta: SheetMeta;
  rows: Axis;
  cols: Axis;
  private bounds: { rows: number; cols: number } | null = null;
  /** Merge lookup: covered cell key → merge rect. */
  private mergeMap: Map<number, Rect> | null = null;

  constructor(public id: string, public name: string, meta?: SheetMeta) {
    this.meta = meta ?? emptyMeta();
    this.rows = new Axis(this.meta.dims.rows, DEFAULT_ROW_HEIGHT);
    this.cols = new Axis(this.meta.dims.cols, DEFAULT_COL_WIDTH);
    this.syncAxes();
  }

  /** Re-derive axis state from meta (after meta ops). */
  syncAxes() {
    this.rows.count = this.meta.dims.rows;
    this.cols.count = this.meta.dims.cols;
    this.rows.sizes = new Map(this.meta.rowSizes);
    this.cols.sizes = new Map(this.meta.colSizes);
    this.rows.hidden = new Set(this.meta.hiddenRows);
    this.cols.hidden = new Set(this.meta.hiddenCols);
    this.rows.invalidate();
    this.cols.invalidate();
    this.mergeMap = null;
  }

  get(row: number, col: number): Cell | undefined {
    return this.cells.get(cellKey(row, col));
  }

  set(row: number, col: number, cell: Cell | null) {
    const k = cellKey(row, col);
    const filled = !!cell && (cell.v !== undefined || cell.f !== undefined);
    if (cell === null || isEmptyCell(cell)) this.cells.delete(k);
    else this.cells.set(k, cell);
    // Keep the cached used area when possible (recomputing it scans every cell).
    const b = this.bounds;
    if (!b) return;
    if (filled) this.bounds = { rows: Math.max(b.rows, row + 1), cols: Math.max(b.cols, col + 1) };
    else if (row >= b.rows - 1 || col >= b.cols - 1) this.bounds = null;
  }

  /** Rows/cols extent that contains any value or formula. */
  usedBounds(): { rows: number; cols: number } {
    if (this.bounds) return this.bounds;
    let rows = 0;
    let cols = 0;
    for (const [k, c] of this.cells) {
      if (c.v === undefined && c.f === undefined) continue;
      const r = keyRow(k) + 1;
      const cc = keyCol(k) + 1;
      if (r > rows) rows = r;
      if (cc > cols) cols = cc;
    }
    this.bounds = { rows, cols };
    return this.bounds;
  }

  /** Like usedBounds but including styled cells. */
  extent(): { rows: number; cols: number } {
    let rows = 0;
    let cols = 0;
    for (const k of this.cells.keys()) {
      rows = Math.max(rows, keyRow(k) + 1);
      cols = Math.max(cols, keyCol(k) + 1);
    }
    return { rows, cols };
  }

  touch() {
    this.bounds = null;
    this.mergeMap = null;
  }

  mergeAt(row: number, col: number): Rect | undefined {
    if (!this.meta.merges.length) return undefined;
    if (!this.mergeMap) {
      const m = new Map<number, Rect>();
      for (const r of this.meta.merges)
        for (let i = r.r1; i <= r.r2; i++) for (let j = r.c1; j <= r.c2; j++) m.set(cellKey(i, j), r);
      this.mergeMap = m;
    }
    return this.mergeMap.get(cellKey(row, col));
  }

  toJSON(): SheetJSON {
    const cells: [number, number, Cell][] = [];
    for (const [k, c] of this.cells) cells.push([keyRow(k), keyCol(k), c]);
    return { id: this.id, name: this.name, cells, meta: clone(this.meta) };
  }

  static fromJSON(j: SheetJSON): Sheet {
    const meta = { ...emptyMeta(), ...clone(j.meta) };
    const s = new Sheet(j.id, j.name, meta);
    for (const [r, c, cell] of j.cells) s.cells.set(cellKey(r, c), cell);
    return s;
  }
}

export function isEmptyCell(c: Cell): boolean {
  return (c.v === undefined || c.v === null) && c.f === undefined && !c.s && !c.note;
}

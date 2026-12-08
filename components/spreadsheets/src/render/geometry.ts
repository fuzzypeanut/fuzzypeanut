// Screen geometry of the grid: frozen panes, scrolling, zoom and hit testing.
import type { Sheet } from '../model/sheet';
import type { Rect } from '../engine/types';

export const HEADER_W = 46;
export const HEADER_H = 24;
export const FOOTER_H = 64; // space for "add more rows" below the last row

export interface Region {
  rows: [number, number];
  cols: [number, number];
  clip: { x: number; y: number; w: number; h: number };
}

export type Hit =
  | { area: 'corner' }
  | { area: 'colHeader'; col: number; resize?: number }
  | { area: 'rowHeader'; row: number; resize?: number }
  | { area: 'cell'; row: number; col: number }
  | { area: 'none' };

export class Geometry {
  readonly hw: number;
  readonly hh: number;
  readonly fr: number;
  readonly fc: number;
  readonly fw: number;
  readonly fh: number;

  constructor(
    public sheet: Sheet,
    public zoom: number,
    public scrollX: number,
    public scrollY: number,
    public width: number,
    public height: number,
  ) {
    this.hw = Math.round(HEADER_W * zoom);
    this.hh = Math.round(HEADER_H * zoom);
    this.fr = Math.min(sheet.meta.frozen.rows, sheet.meta.dims.rows);
    this.fc = Math.min(sheet.meta.frozen.cols, sheet.meta.dims.cols);
    this.fw = sheet.cols.offset(this.fc) * zoom;
    this.fh = sheet.rows.offset(this.fr) * zoom;
  }

  colX(c: number): number {
    const x = this.hw + this.sheet.cols.offset(c) * this.zoom;
    return c < this.fc ? x : x - this.scrollX;
  }
  rowY(r: number): number {
    const y = this.hh + this.sheet.rows.offset(r) * this.zoom;
    return r < this.fr ? y : y - this.scrollY;
  }
  colW(c: number): number {
    return this.sheet.cols.size(c) * this.zoom;
  }
  rowH(r: number): number {
    return this.sheet.rows.size(r) * this.zoom;
  }

  /** Content size for the scroll spacer. */
  contentWidth(): number {
    return this.hw + this.sheet.cols.total() * this.zoom + 40;
  }
  contentHeight(): number {
    return this.hh + this.sheet.rows.total() * this.zoom + FOOTER_H;
  }

  /** Visible scrolling range of rows/cols. */
  mainRows(): [number, number] {
    const rows = this.sheet.rows;
    const first = Math.max(this.fr, rows.indexAt((this.scrollY + this.fh) / this.zoom));
    const last = rows.indexAt((this.scrollY + this.height - this.hh) / this.zoom);
    return [first, Math.max(first, last)];
  }
  mainCols(): [number, number] {
    const cols = this.sheet.cols;
    const first = Math.max(this.fc, cols.indexAt((this.scrollX + this.fw) / this.zoom));
    const last = cols.indexAt((this.scrollX + this.width - this.hw) / this.zoom);
    return [first, Math.max(first, last)];
  }

  /** The four panes (frozen corner, top, left, main) with clip rectangles. */
  regions(): Region[] {
    const out: Region[] = [];
    const mr = this.mainRows();
    const mc = this.mainCols();
    const x0 = this.hw, y0 = this.hh;
    const mainW = this.width - x0 - this.fw;
    const mainH = this.height - y0 - this.fh;
    if (this.fr && this.fc) out.push({ rows: [0, this.fr - 1], cols: [0, this.fc - 1], clip: { x: x0, y: y0, w: this.fw, h: this.fh } });
    if (this.fr) out.push({ rows: [0, this.fr - 1], cols: mc, clip: { x: x0 + this.fw, y: y0, w: mainW, h: this.fh } });
    if (this.fc) out.push({ rows: mr, cols: [0, this.fc - 1], clip: { x: x0, y: y0 + this.fh, w: this.fw, h: mainH } });
    out.push({ rows: mr, cols: mc, clip: { x: x0 + this.fw, y: y0 + this.fh, w: mainW, h: mainH } });
    return out;
  }

  /** Screen rectangle of a cell range (no clipping). */
  rectXY(r: Rect): { x: number; y: number; w: number; h: number } {
    const x = this.colX(r.c1);
    const y = this.rowY(r.r1);
    const x2 = this.colX(r.c2) + this.colW(r.c2);
    const y2 = this.rowY(r.r2) + this.rowH(r.r2);
    return { x, y, w: x2 - x, h: y2 - y };
  }

  colAt(x: number): number {
    if (x < this.hw + this.fw) return this.sheet.cols.indexAt((x - this.hw) / this.zoom);
    return Math.max(this.fc, this.sheet.cols.indexAt((x - this.hw + this.scrollX) / this.zoom));
  }
  rowAt(y: number): number {
    if (y < this.hh + this.fh) return this.sheet.rows.indexAt((y - this.hh) / this.zoom);
    return Math.max(this.fr, this.sheet.rows.indexAt((y - this.hh + this.scrollY) / this.zoom));
  }

  hit(x: number, y: number): Hit {
    const edge = 4;
    if (x < this.hw && y < this.hh) return { area: 'corner' };
    if (y < this.hh) {
      const col = this.colAt(x);
      const left = this.colX(col);
      const right = left + this.colW(col);
      if (Math.abs(x - right) <= edge) return { area: 'colHeader', col, resize: col };
      if (Math.abs(x - left) <= edge && col > 0) {
        let p = col - 1;
        while (p > 0 && this.sheet.cols.size(p) === 0) p--;
        return { area: 'colHeader', col, resize: p };
      }
      return { area: 'colHeader', col };
    }
    if (x < this.hw) {
      const row = this.rowAt(y);
      const top = this.rowY(row);
      const bottom = top + this.rowH(row);
      if (Math.abs(y - bottom) <= edge) return { area: 'rowHeader', row, resize: row };
      if (Math.abs(y - top) <= edge && row > 0) {
        let p = row - 1;
        while (p > 0 && this.sheet.rows.size(p) === 0) p--;
        return { area: 'rowHeader', row, resize: p };
      }
      return { area: 'rowHeader', row };
    }
    const contentBottom = this.rowY(this.sheet.meta.dims.rows - 1) + this.rowH(this.sheet.meta.dims.rows - 1);
    if (y > contentBottom) return { area: 'none' };
    return { area: 'cell', row: this.rowAt(y), col: this.colAt(x) };
  }

  /** Scroll position that brings a cell into view. */
  scrollToShow(row: number, col: number): { x: number; y: number } {
    let { scrollX: sx, scrollY: sy } = this;
    if (col >= this.fc) {
      const left = this.sheet.cols.offset(col) * this.zoom - this.fw;
      const right = left + this.colW(col);
      const viewW = this.width - this.hw - this.fw;
      if (left < sx) sx = left;
      else if (right > sx + viewW) sx = Math.min(left, right - viewW);
    }
    if (row >= this.fr) {
      const top = this.sheet.rows.offset(row) * this.zoom - this.fh;
      const bottom = top + this.rowH(row);
      const viewH = this.height - this.hh - this.fh;
      if (top < sy) sy = top;
      else if (bottom > sy + viewH) sy = Math.min(top, bottom - viewH);
    }
    return { x: Math.max(0, sx), y: Math.max(0, sy) };
  }
}

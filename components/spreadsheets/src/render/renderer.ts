// Canvas renderer for the grid. Draws only visible cells; never creates DOM per cell.
import { formatValue, formatGeneral } from '../engine/format';
import { colToName, isError, rectsIntersect, type Rect, type Scalar } from '../engine/types';
import type { Workbook } from '../model/workbook';
import type { Sheet } from '../model/sheet';
import type { CellStyle, Border } from '../model/types';
import { DEFAULT_FONT, DEFAULT_FONT_SIZE } from '../model/types';
import { CondFormatter, isValid, validationAt, type CFStyle } from '../model/rules';
import type { Geometry, Region } from './geometry';

export interface Theme {
  bg: string;
  line: string;
  text: string;
  headerBg: string;
  headerText: string;
  headerLine: string;
  headerSelBg: string;
  headerSelText: string;
  headerAllBg: string;
  selFill: string;
  selBorder: string;
  frozenLine: string;
  note: string;
  comment: string;
  invalid: string;
}

export function readTheme(element: Element): Theme {
  const cs = getComputedStyle(element);
  const g = (n: string) => cs.getPropertyValue(n).trim();
  return {
    bg: g('--grid-bg'), line: g('--grid-line'), text: g('--grid-text'), headerBg: g('--grid-header-bg'),
    headerText: g('--grid-header-text'), headerLine: g('--grid-header-line'), headerSelBg: g('--grid-header-sel-bg'),
    headerSelText: g('--grid-header-sel-text'), headerAllBg: g('--grid-header-all-bg'), selFill: g('--grid-sel-fill'),
    selBorder: g('--grid-sel-border'), frozenLine: g('--grid-frozen-line'), note: g('--grid-note'), comment: g('--grid-comment'),
    invalid: g('--grid-invalid'),
  };
}

export interface Selection {
  ranges: Rect[];
  active: { row: number; col: number };
}

export interface RenderInput {
  wb: Workbook;
  sheet: Sheet;
  geo: Geometry;
  dpr: number;
  theme: Theme;
  cf: CondFormatter;
  selection: Selection;
  editing: boolean;
  highlights: { rect: Rect; color: string }[];
  copyRect: Rect | null;
  dashOffset: number;
  fillPreview: Rect | null;
  showFormulas: boolean;
  showGridlines: boolean;
  findMatch: { row: number; col: number } | null;
}

const PAD = 3;

export function fontFor(st: CellStyle | undefined, zoom: number, bold?: boolean, italic?: boolean): string {
  const size = (st?.size ?? DEFAULT_FONT_SIZE) * (4 / 3) * zoom;
  const fam = st?.font ?? DEFAULT_FONT;
  return `${italic || st?.italic ? 'italic ' : ''}${bold || st?.bold ? 'bold ' : ''}${size.toFixed(2)}px ${JSON.stringify(fam)}, Arial, sans-serif`;
}

/** Break text into lines that fit `width` (word wrapping, explicit newlines). */
export function wrapLines(ctx: CanvasRenderingContext2D, text: string, width: number): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    const words = para.split(/(\s+)/);
    let line = '';
    for (const w of words) {
      const test = line + w;
      if (ctx.measureText(test).width <= width || line === '') {
        if (ctx.measureText(test).width > width && line === '') {
          // break a long word
          let chunk = '';
          for (const ch of w) {
            if (ctx.measureText(chunk + ch).width > width && chunk) {
              out.push(chunk);
              chunk = ch;
            } else chunk += ch;
          }
          line = chunk;
        } else line = test;
      } else {
        out.push(line.trimEnd());
        line = w.trimStart();
      }
    }
    out.push(line.trimEnd());
  }
  return out;
}

interface CellInfo {
  text: string;
  value: Scalar;
  style: CellStyle | undefined;
  cf: CFStyle | null;
  color?: string;
  align: 'left' | 'center' | 'right';
}

export class GridRenderer {
  private ctx: CanvasRenderingContext2D;
  constructor(private canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d', { alpha: false })!;
  }

  private info(inp: RenderInput, r: number, c: number): CellInfo | null {
    const { wb, sheet } = inp;
    const cell = sheet.get(r, c);
    const value = wb.value(sheet.id, r, c);
    const cf = inp.cf.styleFor(sheet, r, c);
    if (!cell && value === null && !cf) return null;
    let text: string;
    let color: string | undefined;
    if (inp.showFormulas && cell?.f !== undefined) text = '=' + cell.f;
    else {
      const f = formatValue(value, wb.formatOf(sheet.id, r, c));
      text = f.text;
      color = f.color;
    }
    const st = cell?.s;
    let align: CellInfo['align'] = st?.halign ?? 'left';
    if (!st?.halign) {
      if (inp.showFormulas && cell?.f !== undefined) align = 'left';
      else if (typeof value === 'number') align = 'right';
      else if (typeof value === 'boolean' || isError(value)) align = 'center';
    }
    return { text, value, style: st, cf, color, align };
  }

  draw(inp: RenderInput) {
    const { geo, dpr, theme } = inp;
    const ctx = this.ctx;
    const W = geo.width, H = geo.height;
    if (this.canvas.width !== Math.round(W * dpr) || this.canvas.height !== Math.round(H * dpr)) {
      this.canvas.width = Math.round(W * dpr);
      this.canvas.height = Math.round(H * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = theme.bg;
    ctx.fillRect(0, 0, W, H);
    ctx.textBaseline = 'alphabetic';

    for (const reg of geo.regions()) this.drawRegion(inp, reg);
    this.drawOverlays(inp);
    this.drawHeaders(inp);
    this.drawFrozenLines(inp);
  }

  // ------------------------------------------------------------ cells

  private drawRegion(inp: RenderInput, reg: Region) {
    const { geo, sheet, theme, wb } = inp;
    const ctx = this.ctx;
    const { clip } = reg;
    if (clip.w <= 0 || clip.h <= 0) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(clip.x, clip.y, clip.w, clip.h);
    ctx.clip();
    const [r1, r2] = reg.rows;
    const [c1, c2] = reg.cols;
    const z = geo.zoom;
    const maxRow = sheet.meta.dims.rows - 1;
    const maxCol = sheet.meta.dims.cols - 1;
    const rEnd = Math.min(r2, maxRow);
    const cEnd = Math.min(c2, maxCol);

    // Collect cell info once.
    const infos = new Map<number, CellInfo | null>();
    const key = (r: number, c: number) => r * 20000 + c;
    const get = (r: number, c: number) => {
      const k = key(r, c);
      if (!infos.has(k)) infos.set(k, this.info(inp, r, c));
      return infos.get(k)!;
    };

    // 1. fills
    for (let r = r1; r <= rEnd; r++) {
      const h = geo.rowH(r);
      if (!h) continue;
      const y = geo.rowY(r);
      for (let c = c1; c <= cEnd; c++) {
        const w = geo.colW(c);
        if (!w) continue;
        if (sheet.mergeAt(r, c)) continue;
        const inf = get(r, c);
        const fill = inf?.cf?.fill ?? inf?.style?.fill;
        if (fill) {
          ctx.fillStyle = fill;
          ctx.fillRect(geo.colX(c), y, w, h);
        }
      }
    }

    // 2. gridlines
    if (inp.showGridlines && sheet.meta.gridlines) {
      ctx.strokeStyle = theme.line;
      ctx.lineWidth = 1;
      ctx.beginPath();
      const xEnd = geo.colX(cEnd) + geo.colW(cEnd);
      const yEnd = geo.rowY(rEnd) + geo.rowH(rEnd);
      for (let r = r1; r <= rEnd; r++) {
        if (!geo.rowH(r)) continue;
        const y = Math.floor(geo.rowY(r) + geo.rowH(r)) - 0.5;
        ctx.moveTo(clip.x, y);
        ctx.lineTo(xEnd, y);
      }
      for (let c = c1; c <= cEnd; c++) {
        if (!geo.colW(c)) continue;
        const x = Math.floor(geo.colX(c) + geo.colW(c)) - 0.5;
        ctx.moveTo(x, clip.y);
        ctx.lineTo(x, yEnd);
      }
      ctx.stroke();
    }

    // 3. text
    for (let r = r1; r <= rEnd; r++) {
      const h = geo.rowH(r);
      if (!h) continue;
      const y = geo.rowY(r);
      for (let c = c1; c <= cEnd; c++) {
        const w = geo.colW(c);
        if (!w || sheet.mergeAt(r, c)) continue;
        const inf = get(r, c);
        if (!inf) continue;
        this.drawCellContent(inp, r, c, { x: geo.colX(c), y, w, h }, inf, (rr, cc) => {
          if (rr !== r || cc < 0 || cc > maxCol || sheet.mergeAt(rr, cc)) return false;
          const v = wb.value(sheet.id, rr, cc);
          return v === null || v === undefined;
        }, c1, cEnd, clip);
      }
    }

    // 4. merged cells intersecting this region
    for (const m of sheet.meta.merges) {
      if (!rectsIntersect(m, { r1, c1, r2: rEnd, c2: cEnd })) continue;
      const rc = geo.rectXY(m);
      const inf = get(m.r1, m.c1);
      ctx.fillStyle = inf?.cf?.fill ?? inf?.style?.fill ?? theme.bg;
      ctx.fillRect(rc.x, rc.y, rc.w - 1, rc.h - 1);
      if (inp.showGridlines && sheet.meta.gridlines) {
        ctx.strokeStyle = theme.line;
        ctx.strokeRect(Math.floor(rc.x) - 0.5, Math.floor(rc.y) - 0.5, Math.round(rc.w), Math.round(rc.h));
      }
      if (inf) this.drawCellContent(inp, m.r1, m.c1, rc, inf, () => false, c1, cEnd, clip);
    }

    // 5. borders
    for (let r = Math.max(0, r1 - 1); r <= rEnd; r++) {
      for (let c = Math.max(0, c1 - 1); c <= cEnd; c++) {
        const st = sheet.get(r, c)?.s;
        if (!st?.borders) continue;
        const m = sheet.mergeAt(r, c);
        const rc = m ? geo.rectXY(m) : { x: geo.colX(c), y: geo.rowY(r), w: geo.colW(c), h: geo.rowH(r) };
        if (!rc.w || !rc.h) continue;
        const b = st.borders;
        if (b.top) this.line(b.top, rc.x, rc.y, rc.x + rc.w, rc.y, z);
        if (b.bottom) this.line(b.bottom, rc.x, rc.y + rc.h, rc.x + rc.w, rc.y + rc.h, z);
        if (b.left) this.line(b.left, rc.x, rc.y, rc.x, rc.y + rc.h, z);
        if (b.right) this.line(b.right, rc.x + rc.w, rc.y, rc.x + rc.w, rc.y + rc.h, z);
      }
    }

    // 6. indicators: notes, comments, invalid data, filter buttons
    const comments = sheet.meta.comments;
    for (let r = r1; r <= rEnd; r++) {
      for (let c = c1; c <= cEnd; c++) {
        const cell = sheet.get(r, c);
        const x = geo.colX(c) + geo.colW(c);
        const y = geo.rowY(r);
        if (!geo.colW(c) || !geo.rowH(r)) continue;
        if (cell?.note) this.triangle(x, y, 6 * z, theme.note);
        if (comments.length && comments.some((t) => !t.resolved && t.row === r && t.col === c)) this.triangle(x, y, 8 * z, theme.comment);
        const rule = sheet.meta.validations.length ? validationAt(sheet, r, c) : undefined;
        if (rule && rule.type !== 'checkbox' && cell && !rule.strict) {
          const v = wb.value(sheet.id, r, c);
          if (!isValid(wb, sheet, rule, r, c, v, wb.displayText(sheet.id, r, c))) this.triangle(geo.colX(c) + 6 * z, y, 6 * z, theme.invalid, true);
        }
      }
    }
    const f = sheet.meta.filter;
    if (f && f.rect.r1 >= r1 && f.rect.r1 <= rEnd) {
      for (let c = Math.max(c1, f.rect.c1); c <= Math.min(cEnd, f.rect.c2); c++) {
        const active = !!f.criteria[c] && ((f.criteria[c].hidden?.length ?? 0) > 0 || !!f.criteria[c].cond);
        this.filterButton(geo.colX(c) + geo.colW(c) - 18 * z, geo.rowY(f.rect.r1) + (geo.rowH(f.rect.r1) - 14 * z) / 2, 14 * z, active, theme);
      }
    }
    ctx.restore();
  }

  private drawCellContent(
    inp: RenderInput, r: number, c: number, rc: { x: number; y: number; w: number; h: number }, inf: CellInfo,
    isEmpty: (r: number, c: number) => boolean, cMin: number, cMax: number, clip: Region['clip'],
  ) {
    const { geo, theme, sheet, wb } = inp;
    const ctx = this.ctx;
    const z = geo.zoom;
    const st = inf.style;
    const rule = sheet.meta.validations.length ? validationAt(sheet, r, c) : undefined;

    // Checkbox cells draw a box instead of TRUE/FALSE.
    if (rule?.type === 'checkbox' && (typeof inf.value === 'boolean' || inf.value === null)) {
      const s = 12 * z;
      const bx = rc.x + (rc.w - s) / 2;
      const by = rc.y + (rc.h - s) / 2;
      ctx.lineWidth = 1.5 * z;
      ctx.strokeStyle = inf.value ? theme.selBorder : theme.headerText;
      if (inf.value) {
        ctx.fillStyle = theme.selBorder;
        ctx.fillRect(bx, by, s, s);
        ctx.strokeStyle = theme.bg;
        ctx.beginPath();
        ctx.moveTo(bx + s * 0.2, by + s * 0.52);
        ctx.lineTo(bx + s * 0.42, by + s * 0.74);
        ctx.lineTo(bx + s * 0.8, by + s * 0.28);
        ctx.stroke();
      } else ctx.strokeRect(bx + 0.5, by + 0.5, s - 1, s - 1);
      return;
    }

    let text = inf.text;
    if (!text) return;
    const bold = st?.bold || inf.cf?.bold;
    const italic = st?.italic || inf.cf?.italic;
    ctx.font = fontFor(st, z, bold, italic);
    const color = inf.cf?.color ?? inf.color ?? st?.color ?? theme.text;
    ctx.fillStyle = isError(inf.value) && !inf.cf?.color && !st?.color ? theme.text : color;
    const pad = PAD * z;
    const dropdown = rule && (rule.type === 'list' || rule.type === 'listRange') && rule.showDropdown !== false;
    const avail = rc.w - pad * 2 - (dropdown ? 14 * z : 0);
    const fontPx = (st?.size ?? DEFAULT_FONT_SIZE) * (4 / 3) * z;
    const lineH = fontPx * 1.25;
    const valign = st?.valign ?? 'bottom';

    if (dropdown) {
      ctx.save();
      ctx.fillStyle = theme.headerText;
      const ax = rc.x + rc.w - 12 * z, ay = rc.y + rc.h / 2 - 2 * z;
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(ax + 7 * z, ay);
      ctx.lineTo(ax + 3.5 * z, ay + 4 * z);
      ctx.fill();
      ctx.restore();
    }

    if (st?.wrap) {
      const lines = wrapLines(ctx, text, Math.max(1, avail));
      const total = lines.length * lineH;
      let y0 = valign === 'top' ? rc.y + pad : valign === 'middle' ? rc.y + (rc.h - total) / 2 : rc.y + rc.h - pad - total;
      ctx.save();
      ctx.beginPath();
      ctx.rect(rc.x, rc.y, rc.w, rc.h);
      ctx.clip();
      for (const ln of lines) {
        y0 += lineH;
        const tw = ctx.measureText(ln).width;
        const x = inf.align === 'left' ? rc.x + pad : inf.align === 'right' ? rc.x + rc.w - pad - tw - (dropdown ? 14 * z : 0) : rc.x + (rc.w - tw) / 2;
        ctx.fillText(ln, x, y0 - lineH * 0.22);
        this.decorate(st, inf, x, y0 - lineH * 0.22, tw, fontPx);
      }
      ctx.restore();
      return;
    }

    text = text.replace(/\n/g, ' ');
    let tw = ctx.measureText(text).width;
    // Numbers never overflow: shrink General numbers, otherwise show ###.
    if (typeof inf.value === 'number' && tw > avail && !inp.showFormulas) {
      const fmt = wb.formatOf(sheet.id, r, c);
      if (!fmt || fmt === 'General') {
        for (let p = 9; p >= 1 && tw > avail; p--) {
          const v = inf.value;
          const abs = Math.abs(v);
          text = abs >= 1e11 || (abs < 1e-4 && abs !== 0) ? v.toExponential(Math.max(0, p - 4)).replace('e', 'E') : String(Number(v.toPrecision(p)));
          tw = ctx.measureText(text).width;
        }
        if (tw > avail) text = formatGeneral(inf.value);
      }
      if (ctx.measureText(text).width > avail) {
        const hw = ctx.measureText('#').width;
        text = '#'.repeat(Math.max(1, Math.floor(avail / hw)));
      }
      tw = ctx.measureText(text).width;
    }

    // Overflow into empty neighbours for text.
    let left = rc.x, right = rc.x + rc.w;
    if (tw > avail && typeof inf.value !== 'number' && !dropdown) {
      const need = tw + pad * 2;
      if (inf.align === 'left' || inf.align === 'center') {
        let cc = c + 1;
        const extra = inf.align === 'center' ? (need - rc.w) / 2 : need - rc.w;
        let got = 0;
        while (got < extra && cc <= Math.min(cMax + 40, sheet.meta.dims.cols - 1) && isEmpty(r, cc)) {
          got += geo.colW(cc);
          cc++;
        }
        right = rc.x + rc.w + got;
      }
      if (inf.align === 'right' || inf.align === 'center') {
        let cc = c - 1;
        const extra = inf.align === 'center' ? (need - rc.w) / 2 : need - rc.w;
        let got = 0;
        while (got < extra && cc >= 0 && isEmpty(r, cc)) {
          got += geo.colW(cc);
          cc--;
        }
        left = rc.x - got;
      }
      void cMin;
      // Erase gridlines under the overflowed text.
      if (right > rc.x + rc.w || left < rc.x) {
        ctx.save();
        ctx.fillStyle = theme.bg;
        const fillOf = (cc: number) => sheet.get(r, cc)?.s?.fill;
        for (let x = rc.x + rc.w, cc = c + 1; x < right - 1; x += geo.colW(cc), cc++) {
          ctx.fillStyle = fillOf(cc) ?? theme.bg;
          ctx.fillRect(x - 1, rc.y, 2, rc.h - 1);
        }
        for (let x = rc.x, cc = c - 1; x > left + 1; cc--) {
          ctx.fillStyle = fillOf(cc) ?? theme.bg;
          ctx.fillRect(x - 1, rc.y, 2, rc.h - 1);
          x -= geo.colW(cc);
        }
        ctx.restore();
        ctx.fillStyle = color;
      }
    }
    void clip;
    const y = valign === 'top' ? rc.y + pad + fontPx * 0.95 : valign === 'middle' ? rc.y + rc.h / 2 + fontPx * 0.36 : rc.y + rc.h - pad - fontPx * 0.18;
    let x: number;
    const innerRight = right - (dropdown ? 14 * z : 0);
    if (inf.align === 'left') x = left === rc.x ? rc.x + pad : left + pad;
    else if (inf.align === 'right') x = innerRight - pad - tw;
    else x = rc.x + (rc.w - tw) / 2;
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, rc.y, right - left, rc.h);
    ctx.clip();
    ctx.fillText(text, x, y);
    this.decorate(st, inf, x, y, tw, fontPx);
    ctx.restore();
  }

  private decorate(st: CellStyle | undefined, inf: CellInfo, x: number, y: number, w: number, fontPx: number) {
    const ctx = this.ctx;
    const u = st?.underline || inf.cf?.underline;
    const s = st?.strike || inf.cf?.strike;
    if (!u && !s) return;
    ctx.save();
    ctx.strokeStyle = ctx.fillStyle as string;
    ctx.lineWidth = Math.max(1, fontPx / 14);
    ctx.beginPath();
    if (u) {
      ctx.moveTo(x, y + fontPx * 0.12);
      ctx.lineTo(x + w, y + fontPx * 0.12);
    }
    if (s) {
      ctx.moveTo(x, y - fontPx * 0.3);
      ctx.lineTo(x + w, y - fontPx * 0.3);
    }
    ctx.stroke();
    ctx.restore();
  }

  private line(b: Border, x1: number, y1: number, x2: number, y2: number, z: number) {
    const ctx = this.ctx;
    ctx.save();
    ctx.strokeStyle = b.color;
    const w = b.style === 'thick' ? 3 : b.style === 'medium' ? 2 : 1;
    ctx.lineWidth = w;
    if (b.style === 'dashed') ctx.setLineDash([4 * z, 2 * z]);
    if (b.style === 'dotted') ctx.setLineDash([1, 2]);
    const off = w % 2 ? 0.5 : 0;
    ctx.beginPath();
    if (b.style === 'double') {
      ctx.lineWidth = 1;
      if (y1 === y2) {
        ctx.moveTo(x1, Math.floor(y1) - 1.5);
        ctx.lineTo(x2, Math.floor(y2) - 1.5);
        ctx.moveTo(x1, Math.floor(y1) + 0.5);
        ctx.lineTo(x2, Math.floor(y2) + 0.5);
      } else {
        ctx.moveTo(Math.floor(x1) - 1.5, y1);
        ctx.lineTo(Math.floor(x2) - 1.5, y2);
        ctx.moveTo(Math.floor(x1) + 0.5, y1);
        ctx.lineTo(Math.floor(x2) + 0.5, y2);
      }
    } else {
      ctx.moveTo(Math.floor(x1) - off, Math.floor(y1) - off);
      ctx.lineTo(Math.floor(x2) - off, Math.floor(y2) - off);
    }
    ctx.stroke();
    ctx.restore();
  }

  private triangle(x: number, y: number, s: number, color: string, leftSide = false) {
    const ctx = this.ctx;
    ctx.fillStyle = color;
    ctx.beginPath();
    if (leftSide) {
      ctx.moveTo(x - s, y);
      ctx.lineTo(x, y);
      ctx.lineTo(x - s, y + s);
    } else {
      ctx.moveTo(x - s, y);
      ctx.lineTo(x, y);
      ctx.lineTo(x, y + s);
    }
    ctx.fill();
  }

  private filterButton(x: number, y: number, s: number, active: boolean, theme: Theme) {
    const ctx = this.ctx;
    ctx.fillStyle = active ? theme.selBorder : theme.headerBg;
    ctx.strokeStyle = theme.headerLine;
    ctx.fillRect(x, y, s, s);
    ctx.strokeRect(x + 0.5, y + 0.5, s - 1, s - 1);
    ctx.fillStyle = active ? theme.bg : theme.headerText;
    ctx.beginPath();
    ctx.moveTo(x + s * 0.2, y + s * 0.3);
    ctx.lineTo(x + s * 0.8, y + s * 0.3);
    ctx.lineTo(x + s * 0.56, y + s * 0.58);
    ctx.lineTo(x + s * 0.56, y + s * 0.8);
    ctx.lineTo(x + s * 0.44, y + s * 0.72);
    ctx.lineTo(x + s * 0.44, y + s * 0.58);
    ctx.fill();
  }

  // ------------------------------------------------------------ overlays

  /** Draw a piece of a range in every pane it intersects. */
  private forPanes(inp: RenderInput, rect: Rect, fn: (rc: { x: number; y: number; w: number; h: number }, edges: { t: boolean; b: boolean; l: boolean; r: boolean }) => void) {
    const { geo, sheet } = inp;
    const ctx = this.ctx;
    const m = sheet.meta.dims;
    for (const reg of geo.regions()) {
      const rowsA = reg.rows[0] < geo.fr ? [0, geo.fr - 1] : [geo.fr, m.rows - 1];
      const colsA = reg.cols[0] < geo.fc ? [0, geo.fc - 1] : [geo.fc, m.cols - 1];
      const piece = { r1: Math.max(rect.r1, rowsA[0]), r2: Math.min(rect.r2, rowsA[1]), c1: Math.max(rect.c1, colsA[0]), c2: Math.min(rect.c2, colsA[1]) };
      if (piece.r1 > piece.r2 || piece.c1 > piece.c2) continue;
      const rc = geo.rectXY(piece);
      ctx.save();
      ctx.beginPath();
      ctx.rect(reg.clip.x, reg.clip.y, reg.clip.w, reg.clip.h);
      ctx.clip();
      fn(rc, { t: piece.r1 === rect.r1, b: piece.r2 === rect.r2, l: piece.c1 === rect.c1, r: piece.c2 === rect.c2 });
      ctx.restore();
    }
  }

  private edgeRect(rc: { x: number; y: number; w: number; h: number }, e: { t: boolean; b: boolean; l: boolean; r: boolean }, lw: number) {
    const ctx = this.ctx;
    const x1 = Math.floor(rc.x) - 0.5, y1 = Math.floor(rc.y) - 0.5, x2 = Math.floor(rc.x + rc.w) - 0.5, y2 = Math.floor(rc.y + rc.h) - 0.5;
    ctx.lineWidth = lw;
    ctx.beginPath();
    if (e.t) { ctx.moveTo(x1, y1); ctx.lineTo(x2, y1); }
    if (e.b) { ctx.moveTo(x1, y2); ctx.lineTo(x2, y2); }
    if (e.l) { ctx.moveTo(x1, y1); ctx.lineTo(x1, y2); }
    if (e.r) { ctx.moveTo(x2, y1); ctx.lineTo(x2, y2); }
    ctx.stroke();
  }

  private expand(sheet: Sheet, r: Rect): Rect {
    // Grow a range to fully include merged cells it touches.
    let out = { ...r };
    for (let changed = true; changed; ) {
      changed = false;
      for (const m of sheet.meta.merges) {
        if (rectsIntersect(m, out) && (m.r1 < out.r1 || m.c1 < out.c1 || m.r2 > out.r2 || m.c2 > out.c2)) {
          out = { r1: Math.min(out.r1, m.r1), c1: Math.min(out.c1, m.c1), r2: Math.max(out.r2, m.r2), c2: Math.max(out.c2, m.c2) };
          changed = true;
        }
      }
    }
    return out;
  }

  private drawOverlays(inp: RenderInput) {
    const { sheet, theme, selection, geo } = inp;
    const ctx = this.ctx;
    const dims = sheet.meta.dims;
    const clampR = (r: Rect): Rect => ({ r1: r.r1, c1: r.c1, r2: Math.min(r.r2, dims.rows - 1), c2: Math.min(r.c2, dims.cols - 1) });

    // formula reference highlights
    for (const h of inp.highlights) {
      this.forPanes(inp, clampR(h.rect), (rc, e) => {
        ctx.fillStyle = h.color + '22';
        ctx.fillRect(rc.x, rc.y, rc.w, rc.h);
        ctx.strokeStyle = h.color;
        this.edgeRect(rc, e, 2);
      });
    }

    // selection fill and borders
    const active = selection.active;
    const activeMerge = sheet.mergeAt(active.row, active.col) ?? { r1: active.row, c1: active.col, r2: active.row, c2: active.col };
    selection.ranges.forEach((r0, i) => {
      const r = this.expand(sheet, clampR(r0));
      const single = r.r1 === r.r2 && r.c1 === r.c2 || (r.r1 === activeMerge.r1 && r.c1 === activeMerge.c1 && r.r2 === activeMerge.r2 && r.c2 === activeMerge.c2);
      this.forPanes(inp, r, (rc, e) => {
        if (!single) {
          ctx.fillStyle = theme.selFill;
          ctx.fillRect(rc.x, rc.y, rc.w, rc.h);
        }
        if (i === selection.ranges.length - 1 && !single) {
          ctx.strokeStyle = theme.selBorder;
          this.edgeRect(rc, e, 1);
        }
      });
    });
    // active cell (white hole + border)
    this.forPanes(inp, activeMerge, (rc, e) => {
      const multi = selection.ranges.some((r) => r.r1 !== r.r2 || r.c1 !== r.c2);
      if (multi) {
        ctx.fillStyle = theme.bg;
        ctx.globalAlpha = 0;
      }
      ctx.globalAlpha = 1;
      ctx.strokeStyle = theme.selBorder;
      if (!inp.editing) this.edgeRect({ x: rc.x, y: rc.y, w: rc.w + 1, h: rc.h + 1 }, e, 2);
    });
    // fill handle
    const last = selection.ranges[selection.ranges.length - 1];
    if (last && !inp.editing) {
      const lr = this.expand(sheet, clampR(last));
      const rc = geo.rectXY({ r1: lr.r2, c1: lr.c2, r2: lr.r2, c2: lr.c2 });
      const hx = rc.x + rc.w, hy = rc.y + rc.h;
      if (hx > geo.hw && hy > geo.hh) {
        ctx.fillStyle = theme.bg;
        ctx.fillRect(hx - 4.5, hy - 4.5, 8, 8);
        ctx.fillStyle = theme.selBorder;
        ctx.fillRect(hx - 3.5, hy - 3.5, 6, 6);
      }
    }
    // fill preview
    if (inp.fillPreview) {
      this.forPanes(inp, clampR(inp.fillPreview), (rc, e) => {
        ctx.strokeStyle = theme.headerText;
        ctx.setLineDash([3, 2]);
        this.edgeRect(rc, e, 1);
        ctx.setLineDash([]);
      });
    }
    // copy marching ants
    if (inp.copyRect) {
      this.forPanes(inp, clampR(inp.copyRect), (rc, e) => {
        ctx.strokeStyle = theme.selBorder;
        ctx.setLineDash([4, 3]);
        ctx.lineDashOffset = -inp.dashOffset;
        this.edgeRect(rc, e, 2);
        ctx.setLineDash([]);
      });
    }
    if (inp.findMatch) {
      const m = inp.findMatch;
      this.forPanes(inp, { r1: m.row, c1: m.col, r2: m.row, c2: m.col }, (rc) => {
        ctx.fillStyle = 'rgba(251, 188, 4, 0.35)';
        ctx.fillRect(rc.x, rc.y, rc.w, rc.h);
      });
    }
  }

  // ------------------------------------------------------------ headers

  private drawHeaders(inp: RenderInput) {
    const { geo, theme, sheet, selection } = inp;
    const ctx = this.ctx;
    const z = geo.zoom;
    const W = geo.width, H = geo.height;
    const dims = sheet.meta.dims;
    ctx.font = `${(11 * z).toFixed(1)}px Arial, sans-serif`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';

    const colSel = (c: number) => selection.ranges.some((r) => c >= r.c1 && c <= r.c2);
    const rowSel = (r: number) => selection.ranges.some((x) => r >= x.r1 && r <= x.r2);
    const colFull = (c: number) => selection.ranges.some((r) => c >= r.c1 && c <= r.c2 && r.r1 === 0 && r.r2 >= dims.rows - 1);
    const rowFull = (row: number) => selection.ranges.some((r) => row >= r.r1 && row <= r.r2 && r.c1 === 0 && r.c2 >= dims.cols - 1);

    // column header
    ctx.fillStyle = theme.headerBg;
    ctx.fillRect(geo.hw, 0, W - geo.hw, geo.hh);
    const colRanges: [number, number, number][] = [];
    if (geo.fc) colRanges.push([0, geo.fc - 1, geo.hw]);
    const mc = geo.mainCols();
    colRanges.push([mc[0], Math.min(mc[1], dims.cols - 1), geo.hw + geo.fw]);
    for (const [a, b, clipX] of colRanges) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(clipX, 0, a < geo.fc ? geo.fw : W - clipX, geo.hh);
      ctx.clip();
      for (let c = a; c <= b; c++) {
        const w = geo.colW(c);
        const x = geo.colX(c);
        if (!w) {
          // hidden column marker
          ctx.fillStyle = theme.headerText;
          ctx.fillRect(x - 1, geo.hh * 0.3, 2, geo.hh * 0.4);
          continue;
        }
        const sel = colSel(c);
        if (sel) {
          ctx.fillStyle = colFull(c) ? theme.headerSelText : theme.headerSelBg;
          ctx.fillRect(x, 0, w, geo.hh);
        }
        ctx.fillStyle = colFull(c) ? theme.bg : sel ? theme.headerSelText : theme.headerText;
        ctx.fillText(colToName(c), x + w / 2, geo.hh / 2 + 0.5);
        ctx.fillStyle = theme.headerLine;
        ctx.fillRect(Math.floor(x + w) - 1, 0, 1, geo.hh);
      }
      ctx.restore();
    }
    ctx.fillStyle = theme.headerLine;
    ctx.fillRect(geo.hw, geo.hh - 1, W - geo.hw, 1);

    // row header
    ctx.fillStyle = theme.headerBg;
    ctx.fillRect(0, geo.hh, geo.hw, H - geo.hh);
    const rowRanges: [number, number, number][] = [];
    if (geo.fr) rowRanges.push([0, geo.fr - 1, geo.hh]);
    const mr = geo.mainRows();
    rowRanges.push([mr[0], Math.min(mr[1], dims.rows - 1), geo.hh + geo.fh]);
    for (const [a, b, clipY] of rowRanges) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, clipY, geo.hw, a < geo.fr ? geo.fh : H - clipY);
      ctx.clip();
      for (let r = a; r <= b; r++) {
        const h = geo.rowH(r);
        const y = geo.rowY(r);
        if (!h) {
          if (sheet.rows.hidden.has(r)) {
            ctx.fillStyle = theme.headerText;
            ctx.fillRect(geo.hw * 0.3, y - 1, geo.hw * 0.4, 2);
          }
          continue;
        }
        const sel = rowSel(r);
        if (sel) {
          ctx.fillStyle = rowFull(r) ? theme.headerSelText : theme.headerSelBg;
          ctx.fillRect(0, y, geo.hw, h);
        }
        ctx.fillStyle = rowFull(r) ? theme.bg : sel ? theme.headerSelText : theme.headerText;
        ctx.fillText(String(r + 1), geo.hw / 2, y + h / 2 + 0.5);
        ctx.fillStyle = theme.headerLine;
        ctx.fillRect(0, Math.floor(y + h) - 1, geo.hw, 1);
      }
      ctx.restore();
    }
    ctx.fillStyle = theme.headerLine;
    ctx.fillRect(geo.hw - 1, geo.hh, 1, H - geo.hh);

    // corner
    ctx.fillStyle = theme.headerBg;
    ctx.fillRect(0, 0, geo.hw, geo.hh);
    ctx.fillStyle = theme.headerLine;
    ctx.fillRect(geo.hw - 1, 0, 1, geo.hh);
    ctx.fillRect(0, geo.hh - 1, geo.hw, 1);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
  }

  private drawFrozenLines(inp: RenderInput) {
    const { geo, theme } = inp;
    const ctx = this.ctx;
    ctx.fillStyle = theme.frozenLine;
    const t = Math.max(3, 4 * geo.zoom);
    if (geo.fc) ctx.fillRect(geo.hw + geo.fw - t / 2, 0, t, geo.height);
    else ctx.fillRect(geo.hw - t, 0, t, geo.hh);
    if (geo.fr) ctx.fillRect(0, geo.hh + geo.fh - t / 2, geo.width, t);
    else ctx.fillRect(0, geo.hh - t, geo.hw, t);
  }
}

/** Measure the width needed to show a cell's content (for auto-fit). */
export function measureCell(ctx: CanvasRenderingContext2D, text: string, st: CellStyle | undefined): number {
  ctx.font = fontFor(st, 1);
  return Math.max(...text.split('\n').map((l) => ctx.measureText(l).width)) + PAD * 2 + 4;
}

export function measureWrappedHeight(ctx: CanvasRenderingContext2D, text: string, st: CellStyle | undefined, width: number): number {
  ctx.font = fontFor(st, 1);
  const lines = wrapLines(ctx, text, Math.max(1, width - PAD * 2));
  const fontPx = (st?.size ?? DEFAULT_FONT_SIZE) * (4 / 3);
  return Math.ceil(lines.length * fontPx * 1.25 + PAD * 2);
}

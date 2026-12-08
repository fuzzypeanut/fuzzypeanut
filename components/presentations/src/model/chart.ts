import type { ChartElement, Theme } from './types';
import type { PathCmd } from './geometry';
import { resolveColor } from './util';

/** Renderer-neutral chart drawing primitives (used by SVG, canvas/PDF and ODP output). */
export type ChartPrim =
  | { t: 'rect'; x: number; y: number; w: number; h: number; fill: string }
  | { t: 'path'; cmds: PathCmd[]; fill: string | null; stroke: string | null; width: number }
  | { t: 'line'; x1: number; y1: number; x2: number; y2: number; stroke: string; width: number }
  | { t: 'text'; x: number; y: number; text: string; size: number; color: string; anchor: 'start' | 'middle' | 'end'; bold?: boolean };

const PIE_KEYS = ['accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6'] as const;

export function pieColor(i: number, theme: Theme): string {
  return theme.colors[PIE_KEYS[i % PIE_KEYS.length]];
}

function niceMax(v: number): { max: number; step: number } {
  if (v <= 0) return { max: 1, step: 0.2 };
  const rough = v / 5;
  const mag = Math.pow(10, Math.floor(Math.log10(rough)));
  const norm = rough / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  return { max: Math.ceil(v / step) * step, step };
}

export function fmtNum(v: number): string {
  if (Math.abs(v) >= 1e6) return (v / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  if (Math.abs(v) >= 1e4) return (v / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
  return String(Math.round(v * 100) / 100);
}

const textW = (s: string, size: number) => s.length * size * 0.56;

export function chartPrims(c: ChartElement, theme: Theme): ChartPrim[] {
  const out: ChartPrim[] = [];
  const fs = c.fontSize * (96 / 72);
  const tc = resolveColor(c.textColor, theme, '#333333');
  const grid = '#d0d4d9';
  let top = 10;
  let bottom = c.h - 10;
  const left = 10;
  const right = c.w - 10;
  if (c.title) {
    out.push({ t: 'text', x: c.w / 2, y: top + fs * 1.2, text: c.title, size: fs * 1.25, color: tc, anchor: 'middle', bold: true });
    top += fs * 1.9;
  }
  const isPie = c.chartType === 'pie';
  const legendItems = isPie ? c.categories.map((name, i) => ({ name, color: pieColor(i, theme) })) : c.series.map((s) => ({ name: s.name, color: resolveColor(s.color, theme) }));
  if (c.legend && legendItems.length) {
    const sw = fs * 0.8;
    const widths = legendItems.map((l) => sw + 6 + textW(l.name, fs) + 16);
    let total = widths.reduce((a, b) => a + b, 0);
    let x = Math.max(left, (c.w - total) / 2);
    const y = bottom - fs * 0.6;
    legendItems.forEach((l, i) => {
      out.push({ t: 'rect', x, y: y - sw * 0.8, w: sw, h: sw, fill: l.color });
      out.push({ t: 'text', x: x + sw + 6, y, text: l.name, size: fs, color: tc, anchor: 'start' });
      x += widths[i];
    });
    total = 0;
    bottom -= fs * 2;
  }
  if (isPie) {
    const vals = (c.series[0]?.values ?? []).map((v) => Math.max(0, v || 0));
    const sum = vals.reduce((a, b) => a + b, 0) || 1;
    const cx = (left + right) / 2;
    const cy = (top + bottom) / 2;
    const r = Math.max(4, Math.min(right - left, bottom - top) / 2 - 4);
    let a0 = -Math.PI / 2;
    vals.forEach((v, i) => {
      const a1 = a0 + (v / sum) * Math.PI * 2;
      out.push({ t: 'path', cmds: arcPath(cx, cy, r, a0, a1), fill: pieColor(i, theme), stroke: '#ffffff', width: 1.5 });
      if (c.dataLabels && v > 0) {
        const am = (a0 + a1) / 2;
        out.push({ t: 'text', x: cx + Math.cos(am) * r * 0.65, y: cy + Math.sin(am) * r * 0.65 + fs * 0.35, text: fmtNum(v), size: fs, color: '#ffffff', anchor: 'middle', bold: true });
      }
      a0 = a1;
    });
    return out;
  }
  const all = c.series.flatMap((s) => s.values.map((v) => v || 0));
  const maxV = Math.max(0, ...all);
  const minV = Math.min(0, ...all);
  const { max, step } = niceMax(Math.max(maxV, -minV));
  const minAxis = minV < 0 ? -Math.ceil(-minV / step) * step : 0;
  const horizontal = c.chartType === 'bar';
  const labelW = Math.max(...[max, minAxis].map((v) => textW(fmtNum(v), fs))) + 8;
  const catLabelW = horizontal ? Math.min((right - left) * 0.3, Math.max(0, ...c.categories.map((s) => textW(s, fs))) + 8) : 0;
  const pl = left + (horizontal ? catLabelW : labelW);
  const pr = right - 6;
  const pt = top + 4;
  const pb = bottom - (horizontal ? fs * 1.6 : fs * 1.6);
  const n = Math.max(1, c.categories.length);
  const range = max - minAxis || 1;
  const valToY = (v: number) => pb - ((v - minAxis) / range) * (pb - pt);
  const valToX = (v: number) => pl + ((v - minAxis) / range) * (pr - pl);
  for (let v = minAxis; v <= max + step / 1000; v += step) {
    if (horizontal) {
      const x = valToX(v);
      out.push({ t: 'line', x1: x, y1: pt, x2: x, y2: pb, stroke: grid, width: 1 });
      out.push({ t: 'text', x, y: pb + fs * 1.3, text: fmtNum(v), size: fs, color: tc, anchor: 'middle' });
    } else {
      const y = valToY(v);
      out.push({ t: 'line', x1: pl, y1: y, x2: pr, y2: y, stroke: grid, width: 1 });
      out.push({ t: 'text', x: pl - 6, y: y + fs * 0.35, text: fmtNum(v), size: fs, color: tc, anchor: 'end' });
    }
  }
  const ns = Math.max(1, c.series.length);
  if (horizontal) {
    const band = (pb - pt) / n;
    const bh = (band * 0.7) / ns;
    c.categories.forEach((cat, ci) => {
      out.push({ t: 'text', x: pl - 6, y: pt + band * (ci + 0.5) + fs * 0.35, text: cat, size: fs, color: tc, anchor: 'end' });
      c.series.forEach((s, si) => {
        const v = s.values[ci] || 0;
        const x0 = valToX(Math.max(0, minAxis));
        const x1 = valToX(v);
        const y = pt + band * ci + band * 0.15 + si * bh;
        out.push({ t: 'rect', x: Math.min(x0, x1), y, w: Math.abs(x1 - x0), h: bh, fill: resolveColor(s.color, theme) });
        if (c.dataLabels) out.push({ t: 'text', x: Math.max(x0, x1) + 4, y: y + bh / 2 + fs * 0.35, text: fmtNum(v), size: fs * 0.9, color: tc, anchor: 'start' });
      });
    });
    return out;
  }
  const band = (pr - pl) / n;
  c.categories.forEach((cat, ci) => {
    out.push({ t: 'text', x: pl + band * (ci + 0.5), y: pb + fs * 1.3, text: cat, size: fs, color: tc, anchor: 'middle' });
  });
  if (c.chartType === 'column') {
    const bw = (band * 0.7) / ns;
    c.series.forEach((s, si) => {
      c.categories.forEach((_, ci) => {
        const v = s.values[ci] || 0;
        const y0 = valToY(Math.max(0, minAxis));
        const y1 = valToY(v);
        const x = pl + band * ci + band * 0.15 + si * bw;
        out.push({ t: 'rect', x, y: Math.min(y0, y1), w: bw, h: Math.abs(y1 - y0), fill: resolveColor(s.color, theme) });
        if (c.dataLabels) out.push({ t: 'text', x: x + bw / 2, y: Math.min(y0, y1) - 4, text: fmtNum(v), size: fs * 0.9, color: tc, anchor: 'middle' });
      });
    });
  } else {
    c.series.forEach((s) => {
      const col = resolveColor(s.color, theme);
      const pts = c.categories.map((_, ci) => [pl + band * (ci + 0.5), valToY(s.values[ci] || 0)] as [number, number]);
      if (pts.length) out.push({ t: 'path', cmds: pts.map(([x, y], i) => [i ? 'L' : 'M', x, y] as PathCmd), fill: null, stroke: col, width: 2.5 });
      pts.forEach(([x, y], ci) => {
        out.push({ t: 'path', cmds: circle(x, y, 3.5), fill: col, stroke: '#ffffff', width: 1 });
        if (c.dataLabels) out.push({ t: 'text', x, y: y - 8, text: fmtNum(s.values[ci] || 0), size: fs * 0.9, color: tc, anchor: 'middle' });
      });
    });
  }
  out.push({ t: 'line', x1: pl, y1: valToY(Math.max(0, minAxis)), x2: pr, y2: valToY(Math.max(0, minAxis)), stroke: '#9aa0a6', width: 1 });
  return out;
}

function circle(cx: number, cy: number, r: number): PathCmd[] {
  const k = 0.5522847498 * r;
  return [['M', cx + r, cy], ['C', cx + r, cy + k, cx + k, cy + r, cx, cy + r], ['C', cx - k, cy + r, cx - r, cy + k, cx - r, cy], ['C', cx - r, cy - k, cx - k, cy - r, cx, cy - r], ['C', cx + k, cy - r, cx + r, cy - k, cx + r, cy], ['Z']];
}

/** Pie slice as cubic béziers (<= 90° per segment). */
function arcPath(cx: number, cy: number, r: number, a0: number, a1: number): PathCmd[] {
  if (a1 - a0 >= Math.PI * 2 - 1e-6) return circle(cx, cy, r);
  const cmds: PathCmd[] = [['M', cx, cy], ['L', cx + r * Math.cos(a0), cy + r * Math.sin(a0)]];
  const segs = Math.max(1, Math.ceil((a1 - a0) / (Math.PI / 2)));
  const da = (a1 - a0) / segs;
  for (let i = 0; i < segs; i++) {
    const s = a0 + i * da;
    const e = s + da;
    const k = (4 / 3) * Math.tan(da / 4) * r;
    cmds.push(['C', cx + r * Math.cos(s) - k * Math.sin(s), cy + r * Math.sin(s) + k * Math.cos(s), cx + r * Math.cos(e) + k * Math.sin(e), cy + r * Math.sin(e) - k * Math.cos(e), cx + r * Math.cos(e), cy + r * Math.sin(e)]);
  }
  cmds.push(['Z']);
  return cmds;
}

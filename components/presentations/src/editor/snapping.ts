/** Smart guides, user guides and grid snapping. Pure functions, unit-testable. */
import type { Rect } from '../model/geometry';

export interface SnapContext {
  slideW: number;
  slideH: number;
  others: Rect[];
  guidesX: number[];
  guidesY: number[];
  smart: boolean;
  grid: number | null;
  threshold: number;
}

export interface SnapResult {
  dx: number;
  dy: number;
  /** Guide lines to display (slide coordinates). */
  lines: { axis: 'x' | 'y'; pos: number; from: number; to: number }[];
}

function candidates(ctx: SnapContext, axis: 'x' | 'y'): { pos: number; rect?: Rect }[] {
  const out: { pos: number; rect?: Rect }[] = [];
  const size = axis === 'x' ? ctx.slideW : ctx.slideH;
  out.push(...(axis === 'x' ? ctx.guidesX : ctx.guidesY).map((pos) => ({ pos })));
  if (ctx.smart) {
    out.push({ pos: 0 }, { pos: size / 2 }, { pos: size });
    for (const r of ctx.others) {
      const a = axis === 'x' ? r.x : r.y;
      const l = axis === 'x' ? r.w : r.h;
      out.push({ pos: a, rect: r }, { pos: a + l / 2, rect: r }, { pos: a + l, rect: r });
    }
  }
  return out;
}

/** Snap a moving box. Points tested: start, centre, end on each axis (or only `edges` when resizing). */
export function snapBox(box: Rect, ctx: SnapContext, edges?: { x?: ('start' | 'center' | 'end')[]; y?: ('start' | 'center' | 'end')[] }): SnapResult {
  const res: SnapResult = { dx: 0, dy: 0, lines: [] };
  for (const axis of ['x', 'y'] as const) {
    const a = axis === 'x' ? box.x : box.y;
    const l = axis === 'x' ? box.w : box.h;
    const which = edges ? edges[axis] ?? [] : ['start', 'center', 'end'];
    const pts = which.map((w) => (w === 'start' ? a : w === 'center' ? a + l / 2 : a + l));
    let best: { d: number; pos: number } | null = null;
    for (const c of candidates(ctx, axis)) {
      for (const p of pts) {
        const d = c.pos - p;
        if (Math.abs(d) <= ctx.threshold && (!best || Math.abs(d) < Math.abs(best.d))) best = { d, pos: c.pos };
      }
    }
    if (best) {
      if (axis === 'x') res.dx = best.d;
      else res.dy = best.d;
      // Line spans the moving box and every rect aligned at that position.
      const moved = axis === 'x' ? { ...box, x: box.x + best.d } : { ...box, y: box.y + best.d };
      const spanRects = [moved, ...ctx.others.filter((r) => {
        const ra = axis === 'x' ? r.x : r.y;
        const rl = axis === 'x' ? r.w : r.h;
        return [ra, ra + rl / 2, ra + rl].some((v) => Math.abs(v - best!.pos) < 0.5);
      })];
      const from = Math.min(...spanRects.map((r) => (axis === 'x' ? r.y : r.x)));
      const to = Math.max(...spanRects.map((r) => (axis === 'x' ? r.y + r.h : r.x + r.w)));
      const full = axis === 'x' ? ctx.slideH : ctx.slideW;
      const isSlideLine = spanRects.length === 1;
      res.lines.push({ axis, pos: best.pos, from: isSlideLine ? 0 : from, to: isSlideLine ? full : to });
    } else if (ctx.grid && pts.length) {
      const g = ctx.grid;
      const p = pts[0];
      const d = Math.round(p / g) * g - p;
      if (axis === 'x') res.dx = d;
      else res.dy = d;
    }
  }
  return res;
}

export function snapPoint(p: { x: number; y: number }, ctx: SnapContext): { x: number; y: number; lines: SnapResult['lines'] } {
  const r = snapBox({ x: p.x, y: p.y, w: 0, h: 0 }, ctx, { x: ['start'], y: ['start'] });
  return { x: p.x + r.dx, y: p.y + r.dy, lines: r.lines };
}

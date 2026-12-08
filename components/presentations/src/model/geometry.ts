import type { ArrowKind, LineElement, ShapeKind, SlideElement } from './types';

/** Renderer-neutral path commands, shared by SVG, canvas/PDF and ODP output. */
export type PathCmd = ['M', number, number] | ['L', number, number] | ['C', number, number, number, number, number, number] | ['Z'];

export interface Pt { x: number; y: number }
export interface Rect { x: number; y: number; w: number; h: number }

const K = 0.5522847498;

function poly(pts: [number, number][]): PathCmd[] {
  const out: PathCmd[] = pts.map(([x, y], i) => (i === 0 ? ['M', x, y] : ['L', x, y]) as PathCmd);
  out.push(['Z']);
  return out;
}

function ellipse(cx: number, cy: number, rx: number, ry: number): PathCmd[] {
  return [
    ['M', cx + rx, cy],
    ['C', cx + rx, cy + ry * K, cx + rx * K, cy + ry, cx, cy + ry],
    ['C', cx - rx * K, cy + ry, cx - rx, cy + ry * K, cx - rx, cy],
    ['C', cx - rx, cy - ry * K, cx - rx * K, cy - ry, cx, cy - ry],
    ['C', cx + rx * K, cy - ry, cx + rx, cy - ry * K, cx + rx, cy],
    ['Z'],
  ];
}

function regular(n: number, w: number, h: number, start = -Math.PI / 2): [number, number][] {
  return Array.from({ length: n }, (_, i) => {
    const a = start + (i * 2 * Math.PI) / n;
    return [w / 2 + (w / 2) * Math.cos(a), h / 2 + (h / 2) * Math.sin(a)] as [number, number];
  });
}

export function shapePath(kind: ShapeKind, w: number, h: number): PathCmd[] {
  const m = Math.min(w, h);
  switch (kind) {
    case 'rect':
      return poly([[0, 0], [w, 0], [w, h], [0, h]]);
    case 'roundRect': {
      const r = m * 0.16667;
      const k = r * (1 - K);
      return [
        ['M', r, 0], ['L', w - r, 0], ['C', w - k, 0, w, k, w, r], ['L', w, h - r], ['C', w, h - k, w - k, h, w - r, h],
        ['L', r, h], ['C', k, h, 0, h - k, 0, h - r], ['L', 0, r], ['C', 0, k, k, 0, r, 0], ['Z'],
      ];
    }
    case 'ellipse':
      return ellipse(w / 2, h / 2, w / 2, h / 2);
    case 'triangle':
      return poly([[w / 2, 0], [w, h], [0, h]]);
    case 'rtTriangle':
      return poly([[0, 0], [w, h], [0, h]]);
    case 'diamond':
      return poly([[w / 2, 0], [w, h / 2], [w / 2, h], [0, h / 2]]);
    case 'parallelogram': {
      const a = m * 0.25;
      return poly([[a, 0], [w, 0], [w - a, h], [0, h]]);
    }
    case 'trapezoid': {
      const a = m * 0.25;
      return poly([[a, 0], [w - a, 0], [w, h], [0, h]]);
    }
    case 'pentagon':
      return poly(regular(5, w, h));
    case 'hexagon': {
      const a = m * 0.25;
      return poly([[a, 0], [w - a, 0], [w, h / 2], [w - a, h], [a, h], [0, h / 2]]);
    }
    case 'octagon': {
      const a = m * 0.29289;
      return poly([[a, 0], [w - a, 0], [w, a], [w, h - a], [w - a, h], [a, h], [0, h - a], [0, a]]);
    }
    case 'star5': {
      const pts: [number, number][] = [];
      for (let i = 0; i < 10; i++) {
        const a = -Math.PI / 2 + (i * Math.PI) / 5;
        const r = i % 2 === 0 ? 0.5 : 0.19;
        pts.push([w / 2 + w * r * Math.cos(a), h * 0.52 + h * r * 1.05 * Math.sin(a)]);
      }
      return poly(pts);
    }
    case 'plus': {
      const a = m * 0.25;
      return poly([[a, 0], [w - a, 0], [w - a, a], [w, a], [w, h - a], [w - a, h - a], [w - a, h], [a, h], [a, h - a], [0, h - a], [0, a], [a, a]]);
    }
    case 'rightArrow': {
      const hl = Math.min(m * 0.5, w);
      return poly([[0, h * 0.25], [w - hl, h * 0.25], [w - hl, 0], [w, h / 2], [w - hl, h], [w - hl, h * 0.75], [0, h * 0.75]]);
    }
    case 'leftArrow': {
      const hl = Math.min(m * 0.5, w);
      return poly([[w, h * 0.25], [hl, h * 0.25], [hl, 0], [0, h / 2], [hl, h], [hl, h * 0.75], [w, h * 0.75]]);
    }
    case 'upArrow': {
      const hl = Math.min(m * 0.5, h);
      return poly([[w * 0.25, h], [w * 0.25, hl], [0, hl], [w / 2, 0], [w, hl], [w * 0.75, hl], [w * 0.75, h]]);
    }
    case 'downArrow': {
      const hl = Math.min(m * 0.5, h);
      return poly([[w * 0.25, 0], [w * 0.75, 0], [w * 0.75, h - hl], [w, h - hl], [w / 2, h], [0, h - hl], [w * 0.25, h - hl]]);
    }
    case 'chevron': {
      const a = Math.min(m * 0.5, w / 2);
      return poly([[0, 0], [w - a, 0], [w, h / 2], [w - a, h], [0, h], [a, h / 2]]);
    }
    case 'homePlate': {
      const a = Math.min(m * 0.5, w);
      return poly([[0, 0], [w - a, 0], [w, h / 2], [w - a, h], [0, h]]);
    }
    case 'wedgeRectCallout':
      return poly([[0, 0], [w, 0], [w, h], [w * 0.5833, h], [w * 0.2917, h * 1.125], [w * 0.1667 + w * 0.0833, h], [0, h]]);
    case 'heart':
      return [
        ['M', w / 2, h * 0.25],
        ['C', w * 0.5, h * 0.05, w * 0.05, -h * 0.05, w * 0.02, h * 0.3],
        ['C', 0, h * 0.55, w * 0.3, h * 0.75, w / 2, h],
        ['C', w * 0.7, h * 0.75, w, h * 0.55, w * 0.98, h * 0.3],
        ['C', w * 0.95, -h * 0.05, w * 0.5, h * 0.05, w / 2, h * 0.25],
        ['Z'],
      ];
  }
}

export function pathToSvg(cmds: PathCmd[]): string {
  const f = (n: number) => Math.round(n * 100) / 100;
  return cmds.map((c) => c[0] + (c.length > 1 ? (c.slice(1) as number[]).map(f).join(' ') : '')).join(' ');
}

/** Line endpoints in slide coordinates (honours flips). */
export function lineEnds(el: Pick<LineElement, 'x' | 'y' | 'w' | 'h' | 'flipH' | 'flipV'>): [Pt, Pt] {
  const x1 = el.flipH ? el.x + el.w : el.x;
  const x2 = el.flipH ? el.x : el.x + el.w;
  const y1 = el.flipV ? el.y + el.h : el.y;
  const y2 = el.flipV ? el.y : el.y + el.h;
  return [{ x: x1, y: y1 }, { x: x2, y: y2 }];
}

export function lineFromEnds(a: Pt, b: Pt): { x: number; y: number; w: number; h: number; flipH: boolean; flipV: boolean } {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y), flipH: b.x < a.x, flipV: b.y < a.y };
}

/** Points of an elbow connector between two endpoints (local or absolute). */
export function elbowPoints(a: Pt, b: Pt): Pt[] {
  const mx = (a.x + b.x) / 2;
  return [a, { x: mx, y: a.y }, { x: mx, y: b.y }, b];
}

/** Arrowhead geometry at `tip`, pointing away from `from`. */
export function arrowHead(kind: ArrowKind, tip: Pt, from: Pt, width: number): { cmds: PathCmd[]; filled: boolean } | null {
  if (kind === 'none') return null;
  const ang = Math.atan2(tip.y - from.y, tip.x - from.x);
  const size = Math.max(6, width * 3.5);
  const rot = (dx: number, dy: number): [number, number] => [
    tip.x + dx * Math.cos(ang) - dy * Math.sin(ang),
    tip.y + dx * Math.sin(ang) + dy * Math.cos(ang),
  ];
  if (kind === 'arrow') {
    const [ax, ay] = rot(-size, -size * 0.6);
    const [bx, by] = rot(-size, size * 0.6);
    return { cmds: [['M', ax, ay], ['L', tip.x, tip.y], ['L', bx, by]], filled: false };
  }
  if (kind === 'triangle') {
    const [ax, ay] = rot(-size, -size * 0.55);
    const [bx, by] = rot(-size, size * 0.55);
    return { cmds: [['M', tip.x, tip.y], ['L', ax, ay], ['L', bx, by], ['Z']], filled: true };
  }
  if (kind === 'diamond') {
    const s = size * 0.6;
    const p = [rot(0, 0), rot(-s, -s * 0.7), rot(-2 * s, 0), rot(-s, s * 0.7)];
    return { cmds: [['M', ...p[0]], ['L', ...p[1]], ['L', ...p[2]], ['L', ...p[3]], ['Z']] as PathCmd[], filled: true };
  }
  const r = size * 0.4;
  const [cx, cy] = rot(-r, 0);
  return { cmds: ellipse(cx, cy, r, r), filled: true };
}

/** How far to pull a line end back so a filled head covers the line cap. */
export function arrowInset(kind: ArrowKind, width: number): number {
  const size = Math.max(6, width * 3.5);
  return kind === 'triangle' ? size * 0.8 : kind === 'diamond' ? size * 1.0 : kind === 'oval' ? size * 0.6 : 0;
}

export function rotatePt(p: Pt, c: Pt, deg: number): Pt {
  const a = (deg * Math.PI) / 180;
  const dx = p.x - c.x;
  const dy = p.y - c.y;
  return { x: c.x + dx * Math.cos(a) - dy * Math.sin(a), y: c.y + dx * Math.sin(a) + dy * Math.cos(a) };
}

/** Axis-aligned bounds of an element, taking rotation into account. */
export function elementBounds(el: Pick<SlideElement, 'x' | 'y' | 'w' | 'h' | 'rotation'>): Rect {
  if (!el.rotation) return { x: el.x, y: el.y, w: el.w, h: el.h };
  const c = { x: el.x + el.w / 2, y: el.y + el.h / 2 };
  const pts = [
    { x: el.x, y: el.y }, { x: el.x + el.w, y: el.y }, { x: el.x + el.w, y: el.y + el.h }, { x: el.x, y: el.y + el.h },
  ].map((p) => rotatePt(p, c, el.rotation));
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
}

export function unionRect(rects: Rect[]): Rect | null {
  if (!rects.length) return null;
  const x = Math.min(...rects.map((r) => r.x));
  const y = Math.min(...rects.map((r) => r.y));
  const x2 = Math.max(...rects.map((r) => r.x + r.w));
  const y2 = Math.max(...rects.map((r) => r.y + r.h));
  return { x, y, w: x2 - x, h: y2 - y };
}

export function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

/** Connection sites (centre of each side), rotated, in slide coordinates. */
export function connectionSite(el: Pick<SlideElement, 'x' | 'y' | 'w' | 'h' | 'rotation'>, site: number): Pt {
  const c = { x: el.x + el.w / 2, y: el.y + el.h / 2 };
  const p = [
    { x: c.x, y: el.y }, { x: el.x + el.w, y: c.y }, { x: c.x, y: el.y + el.h }, { x: el.x, y: c.y },
  ][((site % 4) + 4) % 4];
  return rotatePt(p, c, el.rotation || 0);
}

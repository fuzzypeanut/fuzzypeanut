import { describe, expect, it } from 'vitest';
import { snapBox, snapPoint, type SnapContext } from '../src/editor/snapping';

const ctx = (over: Partial<SnapContext> = {}): SnapContext => ({
  slideW: 960,
  slideH: 540,
  others: [],
  guidesX: [],
  guidesY: [],
  smart: true,
  grid: null,
  threshold: 6,
  ...over,
});

describe('snapping', () => {
  it('snaps a box centre to the slide centre', () => {
    const r = snapBox({ x: 427, y: 100, w: 100, h: 50 }, ctx());
    expect(r.dx).toBe(3); // centre 477 -> 480
    expect(r.lines.some((l) => l.axis === 'x' && l.pos === 480)).toBe(true);
  });

  it('snaps edges to another object and to user guides', () => {
    const r = snapBox({ x: 203, y: 300, w: 50, h: 50 }, ctx({ others: [{ x: 100, y: 10, w: 100, h: 40 }] }));
    expect(r.dx).toBe(-3); // left edge 203 -> right edge 200
    const g = snapBox({ x: 10, y: 118, w: 40, h: 40 }, ctx({ guidesY: [120], smart: false }));
    expect(g.dy).toBe(2);
  });

  it('does not snap beyond the threshold', () => {
    const r = snapBox({ x: 300, y: 300, w: 40, h: 40 }, ctx({ smart: false }));
    expect(r.dx).toBe(0);
    expect(r.dy).toBe(0);
    expect(r.lines).toEqual([]);
  });

  it('snaps points to the grid', () => {
    const p = snapPoint({ x: 41, y: 77 }, ctx({ smart: false, grid: 20 }));
    expect(p.x).toBe(40);
    expect(p.y).toBe(80);
  });
});

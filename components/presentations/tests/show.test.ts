import { describe, expect, it } from 'vitest';
import { ShowController } from '../src/show/controller.svelte';
import { buildSteps, hiddenAfter } from '../src/model/animation';
import { createPresentation, createShape } from '../src/model/defaults';
import type { Presentation } from '../src/model/types';

function deck(): Presentation {
  const p = createPresentation({ title: 'T' });
  const base = p.slides[0];
  const a = createShape('rect', 0, 0, 10, 10);
  const b = createShape('rect', 20, 0, 10, 10);
  const s1 = { ...base, id: 's1', elements: [a, b], animations: [
    { id: 'x1', elementId: a.id, effect: 'fade' as const, trigger: 'with' as const, duration: 300, delay: 0 },
    { id: 'x2', elementId: b.id, effect: 'flyIn' as const, trigger: 'click' as const, duration: 300, delay: 0 },
  ] };
  const s2 = { ...base, id: 's2', elements: [], animations: [], hidden: true };
  const s3 = { ...base, id: 's3', elements: [], animations: [] };
  return { ...p, slides: [s1, s2, s3] };
}

describe('build steps', () => {
  it('groups animations into click steps with an automatic first step', () => {
    const d = deck();
    const { steps, auto } = buildSteps(d.slides[0]);
    expect(auto).toBe(true);
    expect(steps.length).toBe(2);
    const [a, b] = d.slides[0].elements;
    expect(hiddenAfter(d.slides[0], 0)).toEqual(new Set([a.id, b.id]));
    expect(hiddenAfter(d.slides[0], 1)).toEqual(new Set([b.id]));
    expect(hiddenAfter(d.slides[0], 2).size).toBe(0);
  });
});

describe('slideshow navigation', () => {
  it('plays the auto step, then clicks, skips hidden slides, ends, and goes back fully built', () => {
    const c = new ShowController(deck());
    expect(c.slides.map((s) => s.id)).toEqual(['s1', 's3']);
    expect(c.cue.step).toBe(1); // auto step played on entry
    c.forward();
    expect(c.cue).toMatchObject({ index: 0, step: 2, animate: true });
    c.forward();
    expect(c.slide?.id).toBe('s3');
    c.forward();
    expect(c.ended).toBe(true);
    c.back();
    expect(c.ended).toBe(false);
    c.back();
    expect(c.cue).toMatchObject({ index: 0, step: 2 });
    c.back();
    expect(c.cue.step).toBe(1); // cannot undo the automatic step
  });
});

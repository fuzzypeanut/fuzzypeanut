import { writeFileSync, mkdirSync } from 'node:fs';
import { test, expect, openApp, ed } from './fixtures';

/**
 * Performance with a 300-slide deck. Numbers are written to test-results/perf.json
 * and summarised in docs/PERFORMANCE.md. Thresholds are generous so the test
 * catches regressions (e.g. rendering every thumbnail) rather than machine speed.
 */
test('large deck: load, navigation, editing latency, memory, playback', async ({ app }) => {
  const t0 = Date.now();
  await openApp(app, 'large');
  const loadMs = Date.now() - t0;
  const slides = await ed(app, (e) => e.doc.slides.length);
  expect(slides).toBe(300);

  // Only thumbnails near the viewport are rendered.
  const rendered = await app.locator('[data-testid="thumb"] .fp-slide').count();
  expect(rendered).toBeLessThan(40);

  // Slide switching latency (to next painted frame).
  const switchMs: number[] = await app.evaluate(async () => {
    const ed = (globalThis as any).__fpEditor;
    const out: number[] = [];
    for (let i = 0; i < 40; i++) {
      const t = performance.now();
      ed.goToSlide(ed.doc.slides[(i * 7) % ed.doc.slides.length].id);
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
      out.push(performance.now() - t);
    }
    return out;
  });

  // Scroll the slide list to the end: thumbnails render lazily.
  await app.getByTestId('slide-list').evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await expect.poll(() => app.locator('[data-testid="thumb"] .fp-slide').count()).toBeGreaterThan(0);

  // Edit latency: 50 nudges on a shape (command + frame).
  const editMs: number[] = await app.evaluate(async () => {
    const ed = (globalThis as any).__fpEditor;
    const A = (globalThis as any).__fpActions;
    ed.goToSlide(ed.doc.slides[150].id);
    const target = ed.elements.find((e: any) => e.type === 'shape');
    ed.select([target.id]);
    const out: number[] = [];
    for (let i = 0; i < 50; i++) {
      const t = performance.now();
      A.nudge(1, 0);
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
      out.push(performance.now() - t);
    }
    return out;
  });

  // Typing latency in a text box.
  await app.evaluate(() => {
    const ed = (globalThis as any).__fpEditor;
    const t = ed.elements.find((e: any) => e.type === 'shape');
    ed.beginEdit(t.id);
  });
  await app.locator('[contenteditable="true"]').waitFor();
  const typeStart = Date.now();
  await app.keyboard.type('performance test typing', { delay: 0 });
  const typeMs = (Date.now() - typeStart) / 'performance test typing'.length;
  await app.keyboard.press('Escape');

  const undoMs = await app.evaluate(async () => {
    const ed = (globalThis as any).__fpEditor;
    const t = performance.now();
    for (let i = 0; i < 20; i++) ed.undo();
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
    return (performance.now() - t) / 20;
  });

  const memory = await app.evaluate(() => {
    const m = (performance as any).memory;
    return m ? Math.round((m.usedJSHeapSize / 1048576) * 10) / 10 : null;
  });
  const domNodes = await app.evaluate(() => document.getElementsByTagName('*').length);

  // Playback: advance 30 slides in the slideshow and record frame times.
  await app.getByTestId('present').click();
  await app.getByTestId('slideshow').waitFor();
  const t1 = Date.now();
  for (let i = 0; i < 30; i++) await app.keyboard.press('ArrowRight');
  const advanceMs = (Date.now() - t1) / 30;
  await app.waitForTimeout(500);
  const frames: number[] = await app.evaluate(() => (globalThis as any).__fpShowFrames?.() ?? []);
  await app.keyboard.press('Escape');

  const pct = (a: number[], p: number) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor((p / 100) * a.length))] ?? 0;
  const result = {
    measuredAt: new Date().toISOString(),
    slides,
    loadMs,
    thumbnailsRenderedInitially: rendered,
    slideSwitchMs: { p50: pct(switchMs, 50), p95: pct(switchMs, 95) },
    nudgeToFrameMs: { p50: pct(editMs, 50), p95: pct(editMs, 95) },
    typingMsPerChar: Math.round(typeMs * 10) / 10,
    undoMsEach: Math.round(undoMs * 10) / 10,
    jsHeapMB: memory,
    domNodes,
    slideshowAdvanceMs: Math.round(advanceMs * 10) / 10,
    slideshowFrameMs: frames.length ? { p50: pct(frames, 50), p95: pct(frames, 95), frames: frames.length } : null,
  };
  mkdirSync('test-results', { recursive: true });
  writeFileSync('test-results/perf.json', JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));

  expect(result.slideSwitchMs.p95).toBeLessThan(250);
  expect(result.nudgeToFrameMs.p95).toBeLessThan(150);
  expect(domNodes).toBeLessThan(20000);
});

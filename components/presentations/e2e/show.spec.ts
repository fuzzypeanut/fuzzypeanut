import { test, expect, openApp, ed } from './fixtures';

test.describe('delivery', () => {
  test('slideshow: keyboard and pointer navigation, hidden slides skipped, builds, exit', async ({ app }) => {
    await openApp(app, 'welcome');
    const slides: { id: string; hidden: boolean; anims: number }[] = await ed(app, (e) => e.doc.slides.map((s: any) => ({ id: s.id, hidden: s.hidden, anims: s.animations.length })));
    const shown = slides.filter((s) => !s.hidden);
    expect(slides.some((s) => s.hidden)).toBe(true);
    await app.getByTestId('thumb').first().click();
    await app.getByTestId('present').click();
    const show = app.getByTestId('slideshow');
    await expect(show).toBeVisible();
    await expect(app.getByTestId('show-slide')).toHaveAttribute('data-slide-id', shown[0].id);

    // Walk forward through every shown slide, pressing once per build step.
    const visited: string[] = [];
    for (let guard = 0; guard < 80; guard++) {
      const id = await app.getByTestId('show-slide').getAttribute('data-slide-id');
      if (visited[visited.length - 1] !== id) visited.push(id!);
      if (await app.getByTestId('show-end').count()) break;
      await app.keyboard.press('ArrowRight');
      await app.waitForTimeout(30);
    }
    expect(visited).toEqual(shown.map((s) => s.id));
    // Hidden slides never appear.
    for (const s of slides.filter((x) => x.hidden)) expect(visited).not.toContain(s.id);

    // Back, then click to advance.
    await app.keyboard.press('ArrowLeft');
    await expect(app.getByTestId('show-end')).toHaveCount(0);
    await app.keyboard.press('Home');
    await expect(app.getByTestId('show-slide')).toHaveAttribute('data-slide-id', shown[0].id);
    await app.mouse.click(700, 450);
    await expect(app.getByTestId('show-slide')).toHaveAttribute('data-slide-id', shown[1].id);

    // Go to slide by number.
    await app.keyboard.type('1');
    await app.keyboard.press('Enter');
    await expect(app.getByTestId('show-slide')).toHaveAttribute('data-slide-id', slides[0].id);

    await app.keyboard.press('Escape');
    await expect(show).toHaveCount(0);
  });

  test('animations: elements appear step by step', async ({ app }) => {
    await openApp(app, 'welcome');
    const idx = await ed(app, (e) => e.doc.slides.findIndex((s: any) => !s.hidden && s.animations.some((a: any) => a.trigger === 'click')));
    expect(idx).toBeGreaterThanOrEqual(0);
    await app.getByTestId('thumb').nth(idx).click();
    const animated = await ed(app, (e) => e.slide.animations.find((a: any) => a.trigger === 'click').elementId);
    await app.getByTestId('present').click();
    const el = app.locator(`[data-testid="show-slide"] [data-eid="${animated}"]`);
    await expect(el).toBeHidden();
    await app.keyboard.press('ArrowRight');
    await expect(el).toBeVisible();
    await app.keyboard.press('Escape');
  });

  test('presenter view: notes, next preview, timer controls', async ({ app }) => {
    await openApp(app, 'business');
    await app.getByTestId('thumb').first().click();
    const notes = await ed(app, (e) => e.doc.slides[0].notes);
    await app.getByRole('button', { name: 'More presentation options' }).click();
    await app.getByTestId('presenter-view').click();
    await expect(app.getByTestId('presenter-view')).toBeVisible();
    await expect(app.getByTestId('presenter-notes')).toContainText(notes.slice(0, 20));
    await expect(app.getByTestId('presenter-next-preview')).toBeVisible();
    await expect(app.getByTestId('presenter-timer')).toContainText(/00:0\d/);
    await app.waitForTimeout(1200);
    await app.getByTestId('timer-toggle').click();
    const t1 = await app.getByTestId('presenter-timer').innerText();
    await app.waitForTimeout(1200);
    expect(await app.getByTestId('presenter-timer').innerText()).toBe(t1);
    await app.getByTestId('timer-reset').click();
    await expect(app.getByTestId('presenter-timer')).toContainText('00:00');
    await app.getByTestId('presenter-next').click();
    await expect(app.getByTestId('show-counter')).toContainText('Slide 2');
    await app.getByTestId('show-exit').click();
    await expect(app.getByTestId('presenter-view')).toHaveCount(0);
    expect(await ed(app, (e) => e.slideIndex)).toBe(1);
  });

  test('transition and animation previews in the editor', async ({ app }) => {
    await openApp(app, 'welcome');
    await app.getByTestId('toggle-panel').click();
    await app.getByTestId('tab-animate').click();
    await app.getByTestId('prop-transition').selectOption('push');
    await app.getByTestId('preview-transition').click();
    await expect(app.getByTestId('preview-overlay')).toBeVisible();
    await app.getByRole('button', { name: 'Close preview' }).click();

    // Add an animation to a selected shape and preview it.
    const id = await ed(app, (e) => e.elements.find((x: any) => x.type === 'shape').id);
    await ed(app, (e) => e.select([e.elements.find((x: any) => x.type === 'shape').id]));
    const before = await ed(app, (e) => e.slide.animations.length);
    await app.getByTestId('anim-effect').selectOption('flyIn');
    await app.getByTestId('add-animation').click();
    expect(await ed(app, (e) => e.slide.animations.length)).toBe(before + 1);
    expect(await ed(app, (e) => e.slide.animations[e.slide.animations.length - 1].elementId)).toBe(id);
    await app.getByTestId('preview-animation').click();
    await expect(app.getByTestId('preview-overlay')).toBeVisible();
  });
});

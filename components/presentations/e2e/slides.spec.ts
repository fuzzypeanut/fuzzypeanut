import { test, expect, openApp, ed, menu } from './fixtures';

test.describe('slide management', () => {
  test('add, duplicate, delete, reorder, skip, undo and redo', async ({ app }) => {
    await openApp(app, 'business');
    const start = await ed(app, (e) => e.doc.slides.length);
    const thumbs = app.getByTestId('thumb');
    await expect(thumbs).toHaveCount(start);

    await app.getByTestId('add-slide').click();
    await expect(thumbs).toHaveCount(start + 1);
    expect(await ed(app, (e) => e.slideIndex)).toBe(1);

    await thumbs.nth(0).click({ button: 'right' });
    await app.getByTestId('ctx-duplicate-slide').click();
    await expect(thumbs).toHaveCount(start + 2);
    const [a, b] = await ed(app, (e) => [e.doc.slides[0], e.doc.slides[1]].map((s: any) => s.elements.map((x: any) => x.type).join()));
    expect(b).toBe(a);

    await thumbs.nth(1).click({ button: 'right' });
    await app.getByTestId('ctx-delete-slide').click();
    await expect(thumbs).toHaveCount(start + 1);

    const firstId = await ed(app, (e) => e.doc.slides[0].id);
    await thumbs.nth(0).click();
    await app.keyboard.press('Control+ArrowDown');
    expect(await ed(app, (e) => e.doc.slides[1].id)).toBe(firstId);

    await thumbs.nth(1).click({ button: 'right' });
    await app.getByTestId('ctx-skip-slide').click();
    expect(await ed(app, (e) => e.doc.slides[1].hidden)).toBe(true);

    await app.getByTestId('undo').click();
    expect(await ed(app, (e) => e.doc.slides[1].hidden)).toBe(false);
    await app.getByTestId('undo').click();
    expect(await ed(app, (e) => e.doc.slides[0].id)).toBe(firstId);
    await app.getByTestId('redo').click();
    expect(await ed(app, (e) => e.doc.slides[1].id)).toBe(firstId);
  });

  test('drag a thumbnail to reorder', async ({ app }) => {
    await openApp(app, 'business');
    const ids = await ed(app, (e) => e.doc.slides.map((s: any) => s.id));
    const thumbs = app.getByTestId('thumb');
    const from = (await thumbs.nth(0).boundingBox())!;
    const to = (await thumbs.nth(2).boundingBox())!;
    await app.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await app.mouse.down();
    await app.mouse.move(from.x + from.width / 2, from.y + from.height / 2 + 20, { steps: 4 });
    await app.mouse.move(to.x + to.width / 2, to.y + to.height - 4, { steps: 8 });
    await app.mouse.up();
    const after = await ed(app, (e) => e.doc.slides.map((s: any) => s.id));
    expect(after.indexOf(ids[0])).toBe(2);
  });

  test('layouts, backgrounds, themes and page size', async ({ app }) => {
    await openApp(app, 'business');
    await app.getByTestId('tb-layout').click();
    await app.getByRole('menuitem', { name: 'Title only' }).click();
    expect(await ed(app, (e) => e.doc.layouts.find((l: any) => l.id === e.slide.layoutId).name)).toBe('Title only');

    await app.getByTestId('tb-theme').click();
    await app.getByTestId('theme-ocean').click();
    expect(await ed(app, (e) => e.doc.theme.id)).toBe('ocean');

    await app.getByTestId('toggle-panel').click();
    await app.getByTestId('tab-slide').click();
    await app.getByTestId('prop-bg-color').click();
    await app.getByTestId('swatch-ff9900').click();
    expect(await ed(app, (e) => e.slide.background?.color)).toBe('#ff9900');

    await menu(app, 'file', '#menu-page-setup');
    await app.getByTestId('page-size').selectOption('4:3');
    await app.getByTestId('page-apply').click();
    expect(await ed(app, (e) => [e.doc.size.w, e.doc.size.h])).toEqual([960, 720]);
  });

  test('master edits appear on every slide', async ({ app }) => {
    await openApp(app, 'masters');
    await menu(app, 'view', '#menu-master');
    await expect(app.getByTestId('exit-master')).toBeVisible();
    await app.getByTestId('master-thumb').first().click();
    const before = await ed(app, (e) => e.doc.masters[0].elements.length);
    await menu(app, 'insert', 'Shape', '#insert-shape-rect');
    expect(await ed(app, (e) => e.ref.kind)).toBe('master');
    expect(await ed(app, (e) => e.doc.masters[0].elements.length)).toBe(before + 1);
    await app.getByTestId('exit-master').click();
    expect(await app.locator('[data-testid="slide-host"] .fp-decor').count()).toBeGreaterThan(before);
    // Thumbnails render master decorations too.
    await expect.poll(() => app.locator('[data-testid="thumb"] .fp-decor').count()).toBeGreaterThan(0);
  });
});

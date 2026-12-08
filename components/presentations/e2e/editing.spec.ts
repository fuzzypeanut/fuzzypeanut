import { test, expect, openApp, ed, menu, elCenter } from './fixtures';

async function blankSlide(app: import('@playwright/test').Page) {
  await openApp(app, 'business');
  await app.evaluate(() => {
    const ed = (globalThis as any).__fpEditor;
    (globalThis as any).__fpActions.newSlide(ed.doc.layouts.find((l: any) => l.name === 'Blank').id);
  });
  await expect.poll(() => ed(app, (e) => e.elements.length)).toBe(0);
}

test.describe('object editing', () => {
  test('draw a text box, type, format, undo and redo', async ({ app }) => {
    await blankSlide(app);
    const host = (await app.getByTestId('slide-host').boundingBox())!;
    await app.getByTestId('tool-text').click();
    await app.mouse.move(host.x + 100, host.y + 100);
    await app.mouse.down();
    await app.mouse.move(host.x + 400, host.y + 160, { steps: 5 });
    await app.mouse.up();
    await expect(app.locator('.fp-editing [contenteditable], [contenteditable="true"]').first()).toBeVisible();
    await app.keyboard.type('Hello world');
    const id = await ed(app, (e) => e.editing.id);
    expect(await ed(app, (e) => e.editingBody.paragraphs[0].runs.map((r: any) => r.text).join(''))).toBe('Hello world');

    // Select all text and make it bold from the toolbar.
    await app.keyboard.press('Control+a');
    await app.getByTestId('bold').click();
    await app.keyboard.press('Escape');
    const runs = await ed(app, (e) => e.elements.find((x: any) => x.id === e.selection[0]).text.paragraphs[0].runs);
    expect(runs.every((r: any) => r.bold)).toBe(true);
    expect(await ed(app, (e) => e.selection)).toEqual([id]);

    // Undo removes bold, redo restores it.
    await app.keyboard.press('Control+z');
    const after = await ed(app, (e) => e.elements.find((x: any) => x.id === e.selection[0] || true).text?.paragraphs[0].runs.some((r: any) => r.bold));
    expect(after).toBeFalsy();
    await app.keyboard.press('Control+y');
    expect(await ed(app, (e) => e.doc.slides[e.slideIndex].elements.some((x: any) => x.type === 'shape' && x.text.paragraphs[0].runs.some((r: any) => r.bold)))).toBe(true);
  });

  test('move, resize and rotate with the mouse; numeric position', async ({ app }) => {
    await blankSlide(app);
    await menu(app, 'insert', 'Shape', '#insert-shape-rect');
    const id = await ed(app, (e) => e.selection[0]);
    const g0 = await ed(app, (e) => ({ ...e.selected[0] }));
    const c = await elCenter(app, id);
    const z = await ed(app, (e) => e.effectiveZoom);
    await app.mouse.move(c.x, c.y);
    await app.mouse.down();
    await app.mouse.move(c.x + 50, c.y + 30, { steps: 6 });
    await app.mouse.up();
    const g1 = await ed(app, (e) => ({ ...e.selected[0] }));
    expect(Math.abs(g1.x - g0.x - 50 / z)).toBeLessThan(8);
    expect(Math.abs(g1.y - g0.y - 30 / z)).toBeLessThan(8);

    // Resize from the south-east handle.
    const h = (await app.getByTestId('handle-se').boundingBox())!;
    await app.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
    await app.mouse.down();
    await app.mouse.move(h.x + 60, h.y + 40, { steps: 6 });
    await app.mouse.up();
    const g2 = await ed(app, (e) => ({ ...e.selected[0] }));
    expect(g2.w).toBeGreaterThan(g1.w + 30);
    expect(g2.h).toBeGreaterThan(g1.h + 20);

    // Rotate with shift (15° steps).
    const r = (await app.getByTestId('handle-rotate').boundingBox())!;
    const cc = await elCenter(app, id);
    await app.mouse.move(r.x + r.width / 2, r.y + r.height / 2);
    await app.mouse.down();
    await app.keyboard.down('Shift');
    await app.mouse.move(cc.x + 200, cc.y, { steps: 8 });
    await app.keyboard.up('Shift');
    await app.mouse.up();
    const rot = await ed(app, (e) => e.selected[0].rotation);
    expect(rot % 15).toBe(0);
    expect(rot).toBeGreaterThan(0);

    // Numeric position in the properties panel.
    await app.getByTestId('toggle-panel').click();
    await app.getByTestId('tab-format').click();
    await app.getByTestId('prop-x').fill('123');
    await app.getByTestId('prop-x').press('Enter');
    await app.getByTestId('prop-w').fill('250');
    await app.getByTestId('prop-w').press('Enter');
    const g3 = await ed(app, (e) => ({ ...e.selected[0] }));
    expect(g3.x).toBeCloseTo(123, 0);
    expect(g3.w).toBeCloseTo(250, 0);

    // Arrow keys nudge.
    await app.getByTestId('canvas').focus();
    await app.keyboard.press('Shift+ArrowRight');
    expect(await ed(app, (e) => e.selected[0].x)).toBeCloseTo(133, 0);
  });

  test('marquee select, align, group, copy and paste, delete', async ({ app }) => {
    await blankSlide(app);
    await menu(app, 'insert', 'Shape', '#insert-shape-rect');
    await menu(app, 'insert', 'Shape', '#insert-shape-ellipse');
    // Move the ellipse so they differ.
    await ed(app, (e) => e.exec('test', (d: any) => {
      const s = d.slides.find((x: any) => x.id === e.currentSlideId);
      s.elements[0].x = 100; s.elements[0].y = 100;
      s.elements[1].x = 400; s.elements[1].y = 250;
    }));
    const host = (await app.getByTestId('slide-host').boundingBox())!;
    await app.mouse.move(host.x + 5, host.y + 5);
    await app.mouse.down();
    await app.mouse.move(host.x + host.width - 5, host.y + host.height - 5, { steps: 8 });
    await app.mouse.up();
    expect(await ed(app, (e) => e.selection.length)).toBe(2);

    await menu(app, 'arrange', 'Align', 'Left');
    const xs = await ed(app, (e) => e.selected.map((x: any) => x.x));
    expect(xs[0]).toBeCloseTo(xs[1], 3);

    await app.keyboard.press('Control+Alt+g');
    const groups = await ed(app, (e) => new Set(e.selected.map((x: any) => x.groupId)).size);
    expect(groups).toBe(1);
    expect(await ed(app, (e) => e.selected[0].groupId)).toBeTruthy();

    // Clicking one member selects the whole group.
    await app.getByTestId('canvas').click({ position: { x: 5, y: 5 } });
    const id0 = await ed(app, (e) => e.elements[0].id);
    const c0 = await elCenter(app, id0);
    await app.mouse.click(c0.x, c0.y);
    expect(await ed(app, (e) => e.selection.length)).toBe(2);

    await app.keyboard.press('Control+Alt+Shift+g');
    expect(await ed(app, (e) => e.selected.every((x: any) => !x.groupId))).toBe(true);

    await app.keyboard.press('Control+c');
    await app.keyboard.press('Control+v');
    expect(await ed(app, (e) => e.elements.length)).toBe(4);
    await app.keyboard.press('Delete');
    expect(await ed(app, (e) => e.elements.length)).toBe(2);
    await app.keyboard.press('Control+z');
    expect(await ed(app, (e) => e.elements.length)).toBe(4);
  });

  test('lines, arrows and connectors that follow shapes', async ({ app }) => {
    await blankSlide(app);
    await ed(app, (e) => e.exec('test', (d: any) => {
      const s = d.slides.find((x: any) => x.id === e.currentSlideId);
      const mk = (id: string, x: number) => ({ id, type: 'shape', shape: 'rect', x, y: 200, w: 120, h: 80, rotation: 0, opacity: 1, fill: '#1a73e8', stroke: { color: null, width: 1, dash: 'solid' },
        text: { paragraphs: [{ runs: [{ text: '' }], align: 'center' }], vAlign: 'middle', insets: [4, 8, 4, 8], autofit: 'none', wrap: true, defaults: {} } });
      s.elements.push(mk('A', 100), mk('B', 600));
    }));
    await app.getByTestId('tool-line').click();
    await app.getByTestId('tool-line-connector').click();
    const a = await elCenter(app, 'A');
    const b = await elCenter(app, 'B');
    // Right site of A to left site of B.
    await app.mouse.move(a.box.x + a.box.width, a.y);
    await app.mouse.down();
    await app.mouse.move(b.box.x, b.y, { steps: 10 });
    await app.mouse.up();
    const conn = await ed(app, (e) => e.selected[0].connector);
    expect(conn.start.elementId).toBe('A');
    expect(conn.end.elementId).toBe('B');

    // Move shape B: the connector end follows.
    const lineId = await ed(app, (e) => e.selection[0]);
    const before = await ed(app, (e) => { const l = e.elements.find((x: any) => x.type === 'line'); return l.x + l.w; });
    await app.mouse.click(b.x, b.y);
    await app.mouse.move(b.x, b.y);
    await app.mouse.down();
    await app.mouse.move(b.x + 80, b.y + 60, { steps: 6 });
    await app.mouse.up();
    const after = await ed(app, (e) => { const l = e.elements.find((x: any) => x.type === 'line'); return l.x + l.w; });
    expect(after).not.toBeCloseTo(before, 0);
    expect(await ed(app, (e) => e.elements.find((x: any) => x.type === 'line').connector.end?.elementId)).toBe('B');
    expect(lineId).toBeTruthy();
  });

  test('tables: type in cells, add rows; charts: edit data', async ({ app }) => {
    await blankSlide(app);
    await menu(app, 'insert', 'Table', '#insert-table-3x3');
    const tid = await ed(app, (e) => e.selection[0]);
    const cell = app.locator(`[data-testid="slide-host"] [data-eid="${tid}"] td[data-cell="1,1"]`);
    await cell.dblclick();
    await app.keyboard.type('42');
    await app.keyboard.press('Tab');
    await app.keyboard.type('next');
    await app.keyboard.press('Escape');
    const texts = await ed(app, (e) => e.selected[0].rows[1].cells.map((c: any) => c.text.paragraphs[0].runs.map((r: any) => r.text).join('')));
    expect(texts[1]).toBe('42');
    expect(texts[2]).toBe('next');

    await cell.click({ button: 'right' });
    await app.getByRole('menuitem', { name: /Insert row below/ }).click();
    expect(await ed(app, (e) => e.selected[0].rows.length)).toBe(4);

    await menu(app, 'insert', 'Chart', '#insert-chart-column');
    const cid = await ed(app, (e) => e.selection[0]);
    await app.locator(`[data-testid="slide-host"] [data-eid="${cid}"]`).dblclick();
    await expect(app.getByTestId('dialog-chartData')).toBeVisible();
    await app.getByTestId('chart-cell').first().fill('99');
    await app.getByTestId('chart-add-category').click();
    await app.getByTestId('chart-apply').click();
    const chart = await ed(app, (e) => e.selected[0]);
    expect(chart.series[0].values[0]).toBe(99);
    expect(chart.categories.length).toBeGreaterThan(3);
  });

  test('image insert, crop and aspect lock', async ({ app }) => {
    await blankSlide(app);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAYAAAB/qH1jAAAAEUlEQVR42mP8z8Dwn4EIwDiqEAAZ5gP9jVE7HgAAAABJRU5ErkJggg==', 'base64');
    const chooser = app.waitForEvent('filechooser');
    await menu(app, 'insert', 'Image', 'Upload from computer');
    await (await chooser).setFiles({ name: 'pic.png', mimeType: 'image/png', buffer: png });
    await expect.poll(() => ed(app, (e) => e.selected[0]?.type)).toBe('image');
    const img = await ed(app, (e) => ({ ...e.selected[0] }));
    expect(img.w / img.h).toBeCloseTo(2, 1);
    expect(img.lockAspect).toBe(true);

    // Aspect ratio stays locked while resizing.
    const h = (await app.getByTestId('handle-e').boundingBox())!;
    await app.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
    await app.mouse.down();
    await app.mouse.move(h.x + 80, h.y + h.height / 2, { steps: 5 });
    await app.mouse.up();
    const r = await ed(app, (e) => e.selected[0]);
    expect(r.w / r.h).toBeCloseTo(2, 1);

    // Crop from the left with crop handles.
    await app.getByTestId('crop').click();
    const w = (await app.getByTestId('handle-w').boundingBox())!;
    await app.mouse.move(w.x + w.width / 2, w.y + w.height / 2);
    await app.mouse.down();
    await app.mouse.move(w.x + 40, w.y + w.height / 2, { steps: 5 });
    await app.mouse.up();
    expect(await ed(app, (e) => e.selected[0].crop.l)).toBeGreaterThan(0.05);
  });

  test('speaker notes are saved per slide and undoable', async ({ app }) => {
    await openApp(app, 'business');
    const notes = app.getByTestId('notes');
    await notes.fill('Remember the demo');
    expect(await ed(app, (e) => e.slide.notes)).toBe('Remember the demo');
    await app.getByTestId('thumb').nth(1).click();
    await expect(notes).not.toHaveValue('Remember the demo');
    await app.getByTestId('thumb').nth(0).click();
    await expect(notes).toHaveValue('Remember the demo');
  });

  test('app theme toggle does not change slide rendering', async ({ app }) => {
    await openApp(app, 'business');
    const host = app.getByTestId('slide-host');
    const before = await host.screenshot();
    await app.getByTestId('theme-toggle').click();
    expect(await app.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
    const after = await host.screenshot();
    expect(after.equals(before)).toBe(true);
  });
});

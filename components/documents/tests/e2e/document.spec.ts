import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { blank, sample, docJSON, docText, menu, pageCount, MOD } from './fixtures';

// A 200×100 image.
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="#c33"/></svg>');

test('tables: insert from grid, type, add rows and columns, merge, delete', async ({ page }) => {
  await blank(page);
  await page.getByRole('button', { name: 'Insert table' }).dispatchEvent('mousedown');
  await page.getByRole('button', { name: '3 × 2' }).click();
  await expect(page.locator('.fp-editor table tr')).toHaveCount(2);
  await expect(page.locator('.fp-editor table tr').first().locator('td')).toHaveCount(3);
  await page.keyboard.type('A1');
  await page.keyboard.press('Tab');
  await page.keyboard.type('B1');
  await page.locator('.fp-editor td').nth(1).click({ button: 'right' });
  await page.getByRole('menu', { name: 'Context menu' }).getByRole('menuitem', { name: 'Insert row below' }).click();
  await expect(page.locator('.fp-editor table tr')).toHaveCount(3);
  await menu(page, 'Format', 'Table', 'Insert column right');
  await expect(page.locator('.fp-editor table tr').first().locator('td')).toHaveCount(4);
  // Merge the first two cells of the first row with a drag selection.
  const cells = page.locator('.fp-editor table tr').first().locator('td');
  await cells.nth(0).click();
  await page.keyboard.down('Shift');
  await cells.nth(1).click();
  await page.keyboard.up('Shift');
  await menu(page, 'Format', 'Table', 'Merge cells');
  await expect(page.locator('.fp-editor table tr').first().locator('td').first()).toHaveAttribute('colspan', '2');
  await menu(page, 'Format', 'Table', 'Cell background', 'Light blue');
  expect(JSON.stringify(await docJSON(page))).toContain('#dfe7f5');
  await menu(page, 'Format', 'Table', 'Delete table');
  await expect(page.locator('.fp-editor table')).toHaveCount(0);
});

test('images: upload, resize with a handle, wrap and alt text', async ({ page }) => {
  await blank(page);
  await page.keyboard.type('Image here: ');
  await page.locator('#fp-image-input').setInputFiles({ name: 'box.svg', mimeType: 'image/svg+xml', buffer: SVG });
  const img = page.locator('.fp-editor .fp-image img');
  await expect(img).toHaveCount(1);
  await page.locator('.fp-editor .fp-image').click();
  await expect(page.getByRole('toolbar', { name: 'Image options' })).toBeVisible();
  // Natural size is 200×100; drag the bottom-right handle to make it larger.
  const handle = page.locator('.fp-img-handle-se');
  const box = (await handle.boundingBox())!;
  await page.mouse.move(box.x + 4, box.y + 4);
  await page.mouse.down();
  await page.mouse.move(box.x + 104, box.y + 30, { steps: 8 });
  await page.mouse.up();
  const attrs = await page.evaluate(() => {
    let a: any = null;
    (window as any).fpDocs.ed.doc.descendants((n: any) => {
      if (n.type.name === 'image') a = n.attrs;
    });
    return a;
  });
  expect(attrs.width).toBeGreaterThan(280);
  expect(attrs.height).toBeCloseTo(attrs.width / 2, 0);
  await page.getByRole('toolbar', { name: 'Image options' }).getByRole('button', { name: 'Wrap right' }).click();
  await expect(page.locator('.fp-editor .fp-image-right')).toHaveCount(1);
  await page.getByRole('toolbar', { name: 'Image options' }).getByRole('button', { name: 'Alt text' }).click();
  await page.getByRole('dialog', { name: 'Alt text' }).locator('input').fill('A red dot');
  await page.getByRole('dialog', { name: 'Alt text' }).getByRole('button', { name: 'OK' }).click();
  await expect(img).toHaveAttribute('alt', 'A red dot');
  await page.keyboard.press(`${MOD}+z`);
  await expect(img).toHaveAttribute('alt', 'box');
});

test('pagination: content flows onto new pages, page breaks force a page, margins and orientation re-flow', async ({ page }) => {
  await blank(page);
  expect(await pageCount(page)).toBe(1);
  const para = 'All work and no play makes a dull report that keeps going and going so the layout engine must split it across pages. ';
  await page.evaluate((text) => {
    const app = (window as any).fpDocs;
    const view = app.editor.view;
    const tr = view.state.tr.insertText(text.repeat(120));
    view.dispatch(tr);
  }, para);
  await expect.poll(() => pageCount(page)).toBeGreaterThanOrEqual(3);
  const before = await pageCount(page);
  // Every line of text sits inside a page's text area.
  const overflow = await page.evaluate(() => {
    const pages = [...document.querySelectorAll('.fp-page')].map((p) => p.getBoundingClientRect());
    const r = document.createRange();
    const marginTop = 96;
    const marginBottom = 96;
    let bad = 0;
    const walker = document.createTreeWalker(document.querySelector('.fp-editor p')!, NodeFilter.SHOW_TEXT);
    const rects: DOMRect[] = [];
    for (let t = walker.nextNode(); t; t = walker.nextNode()) {
      r.selectNodeContents(t);
      rects.push(...r.getClientRects());
    }
    for (const rect of rects) {
      const pg = pages.find((p) => rect.top >= p.top - 1 && rect.bottom <= p.bottom + 1);
      if (!pg || rect.top < pg.top + marginTop - 4 || rect.bottom > pg.bottom - marginBottom + 4) bad++;
    }
    return bad;
  });
  expect(overflow).toBe(0);
  await page.locator('.fp-editor').press(`${MOD}+End`);
  await page.keyboard.press(`${MOD}+Enter`);
  await page.keyboard.type('After the break');
  await expect.poll(() => pageCount(page)).toBe(before + 1);
  const lastPage = page.locator('.fp-page').last();
  const breakTextTop = await page.locator('.fp-editor p').last().evaluate((el) => el.getBoundingClientRect().top);
  const lastTop = (await lastPage.boundingBox())!.y;
  expect(breakTextTop - lastTop).toBeGreaterThan(80);
  expect(breakTextTop - lastTop).toBeLessThan(110);
  // Landscape + narrow margins hold more text per line but fewer lines per page.
  await menu(page, 'File', 'Page setup…');
  const d = page.getByRole('dialog', { name: 'Page setup' });
  await d.getByLabel('Landscape').check();
  await d.getByRole('button', { name: 'OK' }).click();
  await expect(page.locator('.fp-page').first()).toHaveCSS('width', '1056px');
  await expect.poll(() => pageCount(page)).toBeGreaterThanOrEqual(3);
  await expect(page.locator('.fp-editor-host')).toHaveCSS('width', '864px');
});

test('headers, footers and page numbers', async ({ page }) => {
  await blank(page);
  await page.evaluate(() => {
    const view = (window as any).fpDocs.editor.view;
    view.dispatch(view.state.tr.insertText('Lorem ipsum dolor sit amet. '.repeat(400)));
  });
  await expect.poll(() => pageCount(page)).toBeGreaterThanOrEqual(2);
  await menu(page, 'Insert', 'Page numbers', 'Bottom center, “Page X of Y”');
  const n = await pageCount(page);
  await expect(page.locator('.fp-page').nth(1).locator('.fp-hf').last()).toContainText(`Page 2 of ${n}`);
  await page.locator('.fp-page').first().locator('.fp-hf-zone').first().dblclick();
  await page.getByLabel('header left').fill('Confidential');
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.locator('.fp-page').nth(1).locator('.fp-hf').first()).toContainText('Confidential');
  await menu(page, 'Insert', 'Page numbers', 'Page number options…');
  const d = page.getByRole('dialog', { name: 'Page numbers' });
  await d.getByLabel('Show on first page').uncheck();
  await d.getByLabel('Start at').fill('5');
  await d.getByRole('button', { name: 'Apply' }).click();
  await expect(page.locator('.fp-page').nth(1).locator('.fp-hf').last()).toContainText(`Page 6 of`);
  await expect(page.locator('.fp-page').first().locator('.fp-hf').last()).not.toContainText('Page');
});

test('comments: add, reply, resolve, reopen and delete', async ({ page }) => {
  await blank(page);
  await page.keyboard.type('Please review this sentence carefully.');
  await page.keyboard.press('Shift+Home');
  await page.keyboard.press(`${MOD}+Alt+m`);
  const draft = page.getByRole('textbox', { name: 'New comment' });
  await draft.fill('Is this clear enough?');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(page.locator('.fp-editor .fp-comment').first()).toBeVisible();
  const card = page.locator('.fp-comments-col .card').first();
  await expect(card).toContainText('Is this clear enough?');
  await card.click();
  await card.getByRole('textbox', { name: 'Reply' }).fill('Yes, looks fine.');
  await card.getByRole('button', { name: 'Reply' }).click();
  await expect(card).toContainText('Yes, looks fine.');
  await card.getByRole('button', { name: 'Resolve comment' }).click();
  await expect(page.locator('.fp-editor .fp-comment')).toHaveCount(0);
  await page.getByRole('button', { name: /All comments/ }).click();
  const panel = page.getByRole('complementary', { name: 'All comments' });
  await panel.getByRole('tab', { name: 'Resolved' }).click();
  await panel.getByRole('button', { name: 'Re-open comment' }).click();
  await expect(page.locator('.fp-editor .fp-comment').first()).toBeVisible();
  await page.locator('.fp-comments-col .card').first().getByRole('button', { name: 'More options' }).click();
  await page.getByRole('menuitem', { name: 'Delete thread' }).click();
  await page.getByRole('dialog', { name: 'Delete this comment thread?' }).getByRole('button', { name: 'Delete' }).click();
  await expect(page.locator('.fp-editor .fp-comment')).toHaveCount(0);
  expect(JSON.stringify(await docJSON(page))).not.toContain('"comment"');
});

test('serialization: autosave survives reload; download and import native and HTML', async ({ page }) => {
  await blank(page);
  await page.keyboard.type('Persistent heading');
  await page.keyboard.press(`${MOD}+Alt+2`);
  await page.keyboard.press('Enter');
  await page.keyboard.type('Body text with ');
  await page.keyboard.press(`${MOD}+i`);
  await page.keyboard.type('emphasis');
  await page.locator('#fp-title-input').fill('Saved doc');
  await page.locator('#fp-title-input').press('Enter');
  await expect(page.getByRole('status').filter({ hasText: 'Saved to this device' })).toBeVisible({ timeout: 5000 });
  const url = page.url();
  const before = await docJSON(page);
  await page.goto('about:blank');
  await page.goto(url);
  await expect(page.locator('.fp-editor h2')).toHaveText('Persistent heading');
  await expect(page.locator('#fp-title-input')).toHaveValue('Saved doc');
  expect(await docJSON(page)).toEqual(before);

  const [download] = await Promise.all([page.waitForEvent('download'), menu(page, 'File', 'Download', 'FuzzyPeanut document (.fpdoc)')]);
  expect(download.suggestedFilename()).toBe('Saved doc.fpdoc');
  const bundle = JSON.parse(readFileSync(await download.path(), 'utf8'));
  expect(bundle.format).toBe('fuzzypeanut-document');
  await page.locator('#fp-import-input').setInputFiles({ name: 'copy.fpdoc', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ ...bundle, title: 'Imported copy' })) });
  await expect(page.locator('#fp-title-input')).toHaveValue('Imported copy');
  expect((await docJSON(page)).content).toEqual(before.content);

  const [html] = await Promise.all([page.waitForEvent('download'), menu(page, 'File', 'Download', 'Web page (.html)')]);
  const htmlText = readFileSync(await html.path(), 'utf8');
  expect(htmlText).toContain('<h2>Persistent heading</h2>');
  await page.locator('#fp-import-input').setInputFiles({ name: 'web.html', mimeType: 'text/html', buffer: Buffer.from(htmlText) });
  await expect(page.locator('.fp-toast', { hasText: 'Imported “web.html”' })).toBeVisible();
  await expect(page.locator('.fp-editor h2')).toHaveText('Persistent heading');
  await expect(page.locator('.fp-editor em')).toHaveText('emphasis');

  // The Open dialog lists all three documents.
  await page.keyboard.press(`${MOD}+o`);
  await expect(page.getByRole('dialog', { name: 'Open a document' }).locator('.docs li')).toHaveCount(3);
});

test('version history: name a version and restore it', async ({ page }) => {
  await blank(page);
  await page.keyboard.type('First draft');
  await menu(page, 'File', 'Version history', 'Name current version…');
  const d = page.getByRole('dialog', { name: 'Name current version' });
  await d.locator('input').fill('Draft one');
  await d.getByRole('button', { name: 'Save' }).click();
  await page.locator('.fp-editor').click();
  await page.keyboard.press(`${MOD}+a`);
  await page.keyboard.type('Rewritten');
  await page.getByRole('button', { name: 'Version history' }).click();
  const panel = page.getByRole('complementary', { name: 'Version history' });
  await panel.getByRole('button', { name: /Draft one/ }).click();
  const preview = page.getByRole('dialog', { name: 'Draft one' });
  await expect(preview).toContainText('First draft');
  await preview.getByRole('button', { name: 'Restore this version' }).click();
  await expect.poll(() => docText(page)).toBe('First draft');
  await page.keyboard.press(`${MOD}+z`);
  expect(await docText(page)).toBe('Rewritten');
});

test('outline, word count, zoom, theme, view mode and print preview', async ({ page }) => {
  const errors = await sample(page);
  await menu(page, 'View', 'Show outline');
  const outline = page.getByRole('complementary', { name: 'Document outline' });
  await outline.getByRole('button', { name: 'Appendix A: Definitions' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).fpDocs.ed.selection.$from.parent.textContent)).toBe('Appendix A: Definitions');

  await page.keyboard.press(`${MOD}+Shift+c`);
  const wc = page.getByRole('dialog', { name: 'Word count' });
  await expect(wc).toContainText('Pages');
  await expect(wc.locator('tr').first()).toContainText('4');
  await wc.getByRole('button', { name: 'OK' }).click();

  await page.locator('.dd.w-zoom').dispatchEvent('mousedown');
  await page.getByRole('menuitemcheckbox', { name: '50%', exact: true }).click();
  await expect(page.locator('.fp-stack')).toHaveAttribute('style', /scale\(0\.5\)/);

  await menu(page, 'View', 'Theme', 'Dark');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('.fp-page').first()).toHaveCSS('background-color', 'rgb(255, 255, 255)');

  await menu(page, 'View', 'Mode', 'Viewing');
  await expect(page.locator('.fp-editor')).toHaveAttribute('contenteditable', 'false');
  await menu(page, 'View', 'Mode', 'Editing');
  await expect(page.locator('.fp-editor')).toHaveAttribute('contenteditable', 'true');

  await menu(page, 'File', 'Print preview');
  await expect(page.locator('.fp-preview-bar')).toContainText('4 pages');
  await expect(page.locator('.fp-chrome')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('.fp-chrome')).toHaveCount(1);
  expect(errors).toEqual([]);
});

test('printing lays pages edge to edge at paper size', async ({ page }) => {
  await sample(page);
  await page.evaluate(() => {
    (window as any).__printed = false;
    window.print = () => {
      (window as any).__printed = true;
      const pages = [...document.querySelectorAll('.fp-page')] as HTMLElement[];
      (window as any).__tops = pages.map((p) => p.style.top);
    };
  });
  await page.keyboard.press(`${MOD}+p`);
  expect(await page.evaluate(() => (window as any).__printed)).toBe(true);
  const tops: string[] = await page.evaluate(() => (window as any).__tops);
  expect(tops.slice(0, 3)).toEqual(['0px', '1056px', '2112px']);
  // Gaps come back afterwards.
  await expect.poll(() => page.locator('.fp-page').nth(1).evaluate((el) => (el as HTMLElement).style.top)).toBe('1072px');
});

test('share settings are recorded', async ({ page }) => {
  await blank(page);
  await page.getByRole('button', { name: 'Share' }).click();
  const d = page.getByRole('dialog', { name: /Share/ });
  await d.getByLabel('Email address').fill('colleague@example.com');
  await d.getByLabel('Role for new person').selectOption('commenter');
  await d.getByRole('button', { name: 'Add' }).click();
  await d.getByLabel('General access').selectOption('organization');
  await d.getByRole('button', { name: 'Done' }).click();
  const saved = await page.evaluate(async () => {
    const app = (window as any).fpDocs;
    return app.services.sharing.get(app.docId);
  });
  expect(saved.entries).toEqual([{ email: 'colleague@example.com', role: 'commenter' }]);
  expect(saved.generalAccess).toBe('organization');
});

test('narrow phone layout never scrolls sideways', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await sample(page);
  const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(sideways).toBeLessThanOrEqual(0);
  const pageBox = (await page.locator('.fp-page').first().boundingBox())!;
  expect(pageBox.width).toBeLessThanOrEqual(390);
  await page.locator('.fp-editor p').nth(2).click();
  await page.keyboard.type('Typed on a phone ');
  expect(await docText(page)).toContain('Typed on a phone');
});

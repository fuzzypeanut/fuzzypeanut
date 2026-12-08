import { test, expect } from '@playwright/test';
import { blank, pageCount } from './fixtures';

test('long documents paginate and stay responsive while typing', async ({ page }) => {
  await blank(page);
  // Load a ~600-paragraph document through the app's own import path.
  await page.evaluate(async () => {
    const app = (window as any).fpDocs;
    const LOREM =
      'Teams adopted the shared workspace gradually, starting with meeting notes and moving on to proposals once templates were in place. Adoption was fastest where a single owner curated the folder structure.';
    const content: unknown[] = [];
    for (let i = 0; i < 600; i++) {
      if (i % 20 === 0) content.push({ type: 'paragraph', attrs: { style: 'h1' }, content: [{ type: 'text', text: `Section ${i / 20 + 1}` }] });
      content.push({ type: 'paragraph', content: [{ type: 'text', text: `${i + 1}. ${LOREM}` }] });
    }
    const file = new File([JSON.stringify({ format: 'fuzzypeanut-document', formatVersion: 1, title: 'Long', content: { type: 'doc', content }, comments: [] })], 'long.fpdoc', {
      type: 'application/json',
    });
    await app.importFile(file);
  });
  await expect.poll(() => pageCount(page), { timeout: 10_000 }).toBeGreaterThan(30);
  const pages = await pageCount(page);
  // Measure layout time for a single keystroke in the middle of the document.
  await page.locator('.fp-editor p').nth(300).click();
  const ms = await page.evaluate(async () => {
    const app = (window as any).fpDocs;
    const view = app.editor.view;
    const t0 = performance.now();
    for (let i = 0; i < 10; i++) {
      view.dispatch(view.state.tr.insertText('x'));
      app.editor.pagination.relayout();
    }
    return (performance.now() - t0) / 10;
  });
  console.log(`${pages} pages; edit + full re-pagination: ${ms.toFixed(1)} ms per keystroke`);
  expect(ms).toBeLessThan(120);
});

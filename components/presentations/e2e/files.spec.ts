import { copyFileSync, readFileSync } from 'node:fs';
import JSZip from 'jszip';
import { test, expect, openApp, ed, menu } from './fixtures';

async function download(app: import('@playwright/test').Page, id: string) {
  const dl = app.waitForEvent('download');
  await menu(app, 'file', '#menu-download', `#download-${id}`);
  const d = await dl;
  const path = test.info().outputPath(d.suggestedFilename());
  await d.saveAs(path);
  return { path, name: d.suggestedFilename() };
}

async function closeDialog(app: import('@playwright/test').Page) {
  const dlg = app.locator('[role="dialog"]');
  if (await dlg.count()) await dlg.getByRole('button', { name: 'Close' }).last().click();
}

async function openFile(app: import('@playwright/test').Page, path: string) {
  const chooser = app.waitForEvent('filechooser');
  await menu(app, 'file', '#menu-open-file');
  await (await chooser).setFiles(path);
}

test.describe('import and export', () => {
  for (const fmt of ['pptx', 'odp'] as const) {
    test(`${fmt.toUpperCase()} export is a valid package and re-imports with editable objects`, async ({ app }) => {
      await openApp(app, 'charts');
      const src = await ed(app, (e) => e.doc.slides.map((s: any) => s.elements.map((x: any) => x.type).sort().join(',')));
      const { path, name } = await download(app, fmt);
      expect(name.endsWith(`.${fmt}`)).toBe(true);
      await closeDialog(app);

      const zip = await JSZip.loadAsync(readFileSync(path));
      if (fmt === 'pptx') {
        expect(zip.file('[Content_Types].xml')).toBeTruthy();
        expect(zip.file('ppt/presentation.xml')).toBeTruthy();
        expect(Object.keys(zip.files).filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f)).length).toBe(src.length);
        expect(Object.keys(zip.files).some((f) => f.startsWith('ppt/charts/'))).toBe(true);
      } else {
        expect(await zip.file('mimetype')!.async('string')).toBe('application/vnd.oasis.opendocument.presentation');
        const content = await zip.file('content.xml')!.async('string');
        expect((content.match(/<draw:page /g) ?? []).length).toBe(src.length);
        expect(content).toContain('<table:table');
      }

      await openFile(app, path);
      await expect.poll(() => ed(app, (e) => e.doc.title)).not.toBe('');
      await closeDialog(app);
      const back = await ed(app, (e) => e.doc.slides.map((s: any) => s.elements.map((x: any) => x.type).sort().join(',')));
      expect(back.length).toBe(src.length);
      // Tables and charts stay independently editable in both formats.
      expect(back.join(';')).toContain('table');
      expect(back).toEqual(src);
      expect(back.join(';')).not.toMatch(/^image(,image)*$/);
    });
  }

  test('PDF export has one page per shown slide', async ({ app }) => {
    await openApp(app, 'business');
    const shown = await ed(app, (e) => e.doc.slides.filter((s: any) => !s.hidden).length);
    const { path } = await download(app, 'pdf');
    if (process.env.FP_OFFICE_FIXTURES) copyFileSync(path, `${process.env.FP_OFFICE_FIXTURES}/business-native.pdf`);
    const pdf = readFileSync(path).toString('latin1');
    expect(pdf.startsWith('%PDF')).toBe(true);
    expect((pdf.match(/\/Type \/Page\b/g) ?? []).length).toBe(shown);
  });

  test('native JSON round trip and fidelity report', async ({ app }) => {
    await openApp(app, 'welcome');
    const before = await ed(app, (e) => JSON.stringify(e.doc.slides.map((s: any) => [s.elements.length, s.notes, s.animations.length])));
    const { path } = await download(app, 'json');
    await openFile(app, path);
    await expect.poll(() => ed(app, (e) => JSON.stringify(e.doc.slides.map((s: any) => [s.elements.length, s.notes, s.animations.length])))).toBe(before);

    // The welcome deck has animations, which PPTX export reports as lost.
    await download(app, 'pptx');
    await expect(app.getByTestId('dialog-report')).toBeVisible();
    await expect(app.getByTestId('fidelity-report')).toContainText('nimation');
  });

  test('autosave restores the presentation after reload', async ({ app }) => {
    await openApp(app, 'business');
    const title = app.locator('input[aria-label*="title" i], input.title').first();
    await title.fill('Quarterly review (edited)');
    await title.press('Enter');
    await app.getByTestId('add-slide').click();
    const count = await ed(app, (e) => e.doc.slides.length);
    await expect(app.getByTestId('save-state')).toContainText(/Saved/i, { timeout: 10_000 });
    await app.goto('/index.html');
    await app.locator('[data-testid="app"][data-ready="true"]').waitFor();
    expect(await ed(app, (e) => e.doc.title)).toBe('Quarterly review (edited)');
    expect(await ed(app, (e) => e.doc.slides.length)).toBe(count);
  });

  test('named versions can be saved and restored', async ({ app }) => {
    await openApp(app, 'business');
    await menu(app, 'file', 'Version history', 'See version history');
    await app.getByTestId('version-label').fill('Before cuts');
    await app.getByTestId('save-version').click();
    await expect(app.getByText('Before cuts')).toBeVisible();
    await app.getByRole('button', { name: 'Close' }).last().click();
    const n = await ed(app, (e) => e.doc.slides.length);
    await app.getByTestId('thumb').first().click();
    await app.keyboard.press('Delete');
    expect(await ed(app, (e) => e.doc.slides.length)).toBe(n - 1);
    await menu(app, 'file', 'Version history', 'See version history');
    await app.getByRole('button', { name: 'Restore' }).first().click();
    await expect.poll(() => ed(app, (e) => e.doc.slides.length)).toBe(n);
  });
});

for (const format of ['odp', 'pptx'] as const) {
  test(`edits an Impress-authored ${format.toUpperCase()} in the browser editor before export`, async ({app}) => {
    const folder = process.env.FP_OFFICE_FIXTURES;
    test.skip(!folder, 'Requires the independent Impress fixtures');
    await openApp(app, 'charts');
    await openFile(app, `${folder}/business-${format}-impress.${format}`);
    const heading = app.getByTestId('slide-host').getByText('Quarterly Business Review', {exact:true});
    await expect(heading).toBeVisible();
    await closeDialog(app);
    await heading.dblclick();
    await expect(app.locator('[contenteditable="true"]')).toBeVisible();
    await app.keyboard.press('Control+A');
    await app.keyboard.insertText('Edited in the Presentations browser');
    await app.keyboard.press('Escape');
    const exported = await download(app, format);
    copyFileSync(exported.path, `${folder}/business-${format}-browser.${format}`);
    const zip = await JSZip.loadAsync(readFileSync(exported.path));
    const slide = format === 'odp' ? 'content.xml' : 'ppt/slides/slide1.xml';
    expect(await zip.file(slide)!.async('string')).toContain('Edited in the Presentations browser');
  });
}

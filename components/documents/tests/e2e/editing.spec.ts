import { test, expect } from '@playwright/test';
import { blank, docJSON, docText, menu, MOD } from './fixtures';

test('types text with formatting shortcuts, styles and alignment', async ({ page }) => {
  const errors = await blank(page);
  await page.keyboard.type('Project plan');
  await page.keyboard.press(`${MOD}+Alt+1`);
  await page.keyboard.press('Enter');
  await page.keyboard.type('This is ');
  await page.keyboard.press(`${MOD}+b`);
  await page.keyboard.type('bold');
  await page.keyboard.press(`${MOD}+b`);
  await page.keyboard.type(' and ');
  await page.keyboard.press(`${MOD}+i`);
  await page.keyboard.type('italic');
  await page.keyboard.press(`${MOD}+i`);
  await page.keyboard.press(`${MOD}+Shift+e`);
  await expect(page.locator('.fp-editor h1')).toHaveText('Project plan');
  await expect(page.locator('.fp-editor p strong')).toHaveText('bold');
  await expect(page.locator('.fp-editor p em')).toHaveText('italic');
  const json = await docJSON(page);
  expect(json.content[0].attrs.style).toBe('h1');
  // Enter after a heading starts normal text.
  expect(json.content[1].attrs.style).toBe('normal');
  expect(json.content[1].attrs.align).toBe('center');
  await expect(page.locator('.dd.w-style')).toContainText('Normal text');
  expect(errors).toEqual([]);
});

test('toolbar: font, size, colour and lists', async ({ page }) => {
  await blank(page);
  await page.keyboard.type('Styled words');
  await page.keyboard.press(`${MOD}+a`);
  await page.locator('.dd.w-font').dispatchEvent('mousedown');
  await page.getByRole('option', { name: 'Georgia' }).click();
  await page.locator('.size-input').fill('18');
  await page.locator('.size-input').press('Enter');
  await page.getByRole('button', { name: 'Text colour' }).dispatchEvent('mousedown');
  await page.locator('.fp-popover .sw').nth(12).click();
  const marks = (await docJSON(page)).content[0].content[0].marks.map((m: { type: string }) => m.type).sort();
  expect(marks).toEqual(['color', 'fontFamily', 'fontSize']);
  await expect(page.locator('.size-input')).toHaveValue('18');
  await page.locator('.fp-editor p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('- first item');
  await page.keyboard.press('Enter');
  await page.keyboard.type('second item');
  await page.keyboard.press('Tab');
  await expect(page.locator('.fp-editor ul ul li')).toHaveText('second item');
  await page.keyboard.press('Shift+Tab');
  await page.getByRole('button', { name: 'Numbered list' }).click();
  await expect(page.locator('.fp-editor ol li')).toHaveCount(2);
});

test('undo and redo through keyboard, toolbar and menu', async ({ page }) => {
  await blank(page);
  await page.keyboard.type('One');
  await page.waitForTimeout(700);
  await page.keyboard.type(' two');
  await page.keyboard.press(`${MOD}+a`);
  await page.keyboard.press(`${MOD}+u`);
  await expect(page.locator('.fp-editor u')).toHaveText('One two');
  await page.keyboard.press(`${MOD}+z`);
  await expect(page.locator('.fp-editor u')).toHaveCount(0);
  await page.getByRole('button', { name: 'Undo' }).click();
  expect(await docText(page)).toBe('One');
  await menu(page, 'Edit', 'Redo');
  expect(await docText(page)).toBe('One two');
  await page.keyboard.press(`${MOD}+y`);
  await expect(page.locator('.fp-editor u')).toHaveText('One two');
});

test('links: insert with Ctrl+K, bubble, remove', async ({ page }) => {
  await blank(page);
  await page.keyboard.type('Read the docs');
  await page.keyboard.press('Shift+Home');
  await page.keyboard.press(`${MOD}+k`);
  const dialog = page.getByRole('dialog', { name: 'Insert link' });
  await dialog.getByPlaceholder('Paste a link').fill('example.com/guide');
  await dialog.getByRole('button', { name: 'Apply' }).click();
  await expect(page.locator('.fp-editor a')).toHaveAttribute('href', 'https://example.com/guide');
  await page.locator('.fp-editor a').click();
  const bubble = page.getByRole('dialog', { name: 'Link' });
  await expect(bubble).toContainText('https://example.com/guide');
  await bubble.getByRole('button', { name: 'Remove link' }).click();
  await expect(page.locator('.fp-editor a')).toHaveCount(0);
});

test('find and replace', async ({ page }) => {
  await blank(page);
  await page.keyboard.type('red apple, red cherry, Red wine');
  await page.keyboard.press(`${MOD}+h`);
  await page.locator('#fp-find-input').fill('red');
  await expect(page.locator('.fp-find-match')).toHaveCount(3);
  await page.getByLabel('Match case').check();
  await expect(page.locator('.fp-find-match')).toHaveCount(2);
  await page.getByPlaceholder('Replace with').fill('green');
  await page.getByRole('button', { name: 'Replace all' }).click();
  expect(await docText(page)).toBe('green apple, green cherry, Red wine');
  await page.locator('#fp-find-input').press('Escape');
  await expect(page.locator('#fp-find-input')).toHaveCount(0);
  await page.keyboard.press(`${MOD}+z`);
  expect(await docText(page)).toBe('red apple, red cherry, Red wine');
});

test('clipboard: copy and paste formatted and plain text', async ({ page }) => {
  await blank(page);
  await page.keyboard.type('Copy ');
  await page.keyboard.press(`${MOD}+b`);
  await page.keyboard.type('me');
  await page.keyboard.press(`${MOD}+a`);
  await page.keyboard.press(`${MOD}+c`);
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.press(`${MOD}+v`);
  await expect(page.locator('.fp-editor strong')).toHaveCount(2);
  await page.keyboard.press('Enter');
  await page.keyboard.press(`${MOD}+Shift+v`);
  await expect(page.locator('.fp-editor strong')).toHaveCount(2);
  expect(await docText(page)).toBe('Copy meCopy meCopy me');
});

test('context menu and search the menus', async ({ page }) => {
  await blank(page);
  await page.keyboard.type('Hello');
  await page.keyboard.press(`${MOD}+a`);
  await page.keyboard.press(`${MOD}+b`);
  await page.locator('.fp-editor p').click({ button: 'right' });
  const cm = page.getByRole('menu', { name: 'Context menu' });
  await expect(cm).toBeVisible();
  await page.keyboard.press(`${MOD}+a`);
  await cm.getByRole('menuitem', { name: /Clear formatting/ }).click();
  await expect(cm).toHaveCount(0);
  await expect(page.locator('.fp-editor strong')).toHaveCount(0);
  await page.keyboard.press(`${MOD}+a`);
  await page.keyboard.press('Alt+/');
  await page.getByRole('combobox', { name: 'Search the menus' }).fill('strikethrough');
  await page.keyboard.press('Enter');
  await expect(page.locator('.fp-editor s')).toHaveText('Hello');
});

test('keyboard shortcuts dialog lists shortcuts', async ({ page }) => {
  await blank(page);
  await page.keyboard.press(`${MOD}+/`);
  const d = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await expect(d).toContainText('Bold');
  await d.getByPlaceholder('Search keyboard shortcuts').fill('page break');
  await expect(d.locator('dt')).toHaveText(['Page break']);
});

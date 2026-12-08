import { expect, type Page } from '@playwright/test';

export const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

/** Opens a blank document and focuses the text. Returns a live list of page errors. */
export async function blank(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/#new');
  await expect(page.locator('.fp-editor')).toBeVisible();
  await expect(page.locator('.fp-loading')).toHaveCount(0);
  await page.locator('.fp-editor').click();
  return errors;
}

/** Opens the bundled sample report (4 pages). */
export async function sample(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/#sample');
  await expect(page.locator('.fp-editor')).toBeVisible();
  await expect(page.locator('.fp-loading')).toHaveCount(0);
  await expect(page.locator('.fp-page')).toHaveCount(4);
  return errors;
}

/** Reads state from the running app (exposed as window.fpDocs). */
export const docJSON = (page: Page) => page.evaluate(() => (window as any).fpDocs.ed.doc.toJSON());
export const docText = (page: Page) => page.evaluate(() => (window as any).fpDocs.ed.doc.textContent as string);
export const pageCount = (page: Page) => page.locator('.fp-page').count();

/** Opens a menu-bar menu and follows a path of item labels, clicking the last. */
export async function menu(page: Page, top: string, ...path: string[]) {
  await page.getByRole('navigation', { name: 'Menu bar' }).getByRole('button', { name: top, exact: true }).dispatchEvent('mousedown');
  for (let i = 0; i < path.length; i++) {
    const el = page.locator('.fp-menu').last().locator('.fp-menu-item', { has: page.locator('.fp-menu-label', { hasText: new RegExp(`^${escape(path[i])}$`) }) }).first();
    if (i < path.length - 1) await el.hover();
    else await el.click();
  }
}

function escape(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

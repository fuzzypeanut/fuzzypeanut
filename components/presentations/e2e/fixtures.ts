import { test as base, expect, type Page } from '@playwright/test';
import { readFileSync, existsSync } from 'node:fs';
import { join, extname, normalize } from 'node:path';

const DIST = join(process.cwd(), 'dist');
const TYPES: Record<string, string> = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.json': 'application/json', '.ico': 'image/x-icon',
};

/** Serve dist/ for http://fp.test/* without a server process. */
async function serveDist(page: Page) {
  await page.context().route('http://fp.test/**', (route) => {
    const url = new URL(route.request().url());
    let p = decodeURIComponent(url.pathname);
    if (p.endsWith('/')) p += 'index.html';
    const file = normalize(join(DIST, p));
    if (!file.startsWith(DIST) || !existsSync(file)) return route.fulfill({ status: 404, body: 'not found' });
    return route.fulfill({ status: 200, body: readFileSync(file), headers: { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' } });
  });
}

export const test = base.extend<{ app: Page }>({
  app: async ({ page }, use) => {
    await serveDist(page);
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await use(page);
    expect(errors, 'uncaught page errors').toEqual([]);
  },
});

export { expect };

/** Open the editor with a sample deck (or the welcome deck) and wait until it is ready. */
export async function openApp(page: Page, sample = 'welcome', extra = '') {
  await page.goto(`/index.html?sample=${sample}${extra}`);
  await page.locator('[data-testid="app"][data-ready="true"]').waitFor();
}

/** Open a menu-bar menu and click through items (submenus open on hover). '#id' targets a test id. */
export async function menu(page: Page, id: string, ...items: string[]) {
  await page.getByTestId(`menu-${id}`).click();
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const loc = it.startsWith('#') ? page.getByTestId(it.slice(1)) : page.getByRole('menuitem', { name: it, exact: false }).first();
    if (i < items.length - 1) await loc.hover();
    else await loc.click();
  }
}

/** Evaluate a function against the editor store inside the page. */
export function ed<T>(page: Page, fn: (ed: any) => T): Promise<T> {
  return page.evaluate(`(${fn.toString()})(globalThis.__fpEditor)`) as Promise<T>;
}

/** Centre of the rendered element with a model id, in page coordinates. */
export async function elCenter(page: Page, id: string) {
  const box = await page.locator(`[data-testid="slide-host"] [data-eid="${id}"]`).boundingBox();
  if (!box) throw new Error(`element ${id} not visible`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
}

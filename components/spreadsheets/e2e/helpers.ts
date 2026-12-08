import { expect, type Page } from '@playwright/test';

export async function open(page: Page, query = '') {
  await page.goto('./' + query);
  await expect(page.locator('.app[data-ready="true"]')).toBeVisible();
  await page.waitForTimeout(100);
}

/** Parse "B3" into 0-based row/col. */
export function rc(ref: string) {
  const m = /^([A-Z]+)(\d+)$/.exec(ref)!;
  let c = 0;
  for (const ch of m[1]) c = c * 26 + ch.charCodeAt(0) - 64;
  return { row: Number(m[2]) - 1, col: c - 1 };
}

/** Screen position of a cell centre, using the app's own geometry (zoom/scroll/freeze aware). */
export async function cellPoint(page: Page, ref: string, dx = 0, dy = 0) {
  const { row, col } = rc(ref);
  const box = (await page.getByTestId('grid-canvas').boundingBox())!;
  const p = await page.evaluate(
    ([r, c]) => {
      const a = (window as any).__fpSheets;
      const s = a.sheet;
      const z = a.zoom;
      const scroller = document.querySelector('.scroller') as HTMLElement;
      const fr = s.meta.frozen.rows, fc = s.meta.frozen.cols;
      const x = 46 * z + s.cols.offset(c) * z - (c < fc ? 0 : scroller.scrollLeft) + (s.cols.size(c) * z) / 2;
      const y = 24 * z + s.rows.offset(r) * z - (r < fr ? 0 : scroller.scrollTop) + (s.rows.size(r) * z) / 2;
      return { x, y };
    },
    [row, col],
  );
  return { x: box.x + p.x + dx, y: box.y + p.y + dy };
}

export async function clickCell(page: Page, ref: string, opts: { shift?: boolean; button?: 'left' | 'right' } = {}) {
  const p = await cellPoint(page, ref);
  if (opts.shift) await page.keyboard.down('Shift');
  await page.mouse.click(p.x, p.y, { button: opts.button ?? 'left' });
  if (opts.shift) await page.keyboard.up('Shift');
}

/** Select a cell and type a value, committing with Enter. */
export async function enter(page: Page, ref: string, text: string) {
  await clickCell(page, ref);
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
}

export async function shown(page: Page, ref: string, sheet?: string): Promise<string> {
  const { row, col } = rc(ref);
  return page.evaluate(
    ([r, c, sh]) => {
      const a = (window as any).__fpSheets;
      const sid = sh ? a.wb.sheetIdByName(sh) : a.sheetId;
      return a.wb.displayText(sid, r, c);
    },
    [row, col, sheet ?? ''] as [number, number, string],
  );
}

export async function raw(page: Page, ref: string): Promise<string> {
  const { row, col } = rc(ref);
  return page.evaluate(([r, c]) => (window as any).__fpSheets.wb.inputText((window as any).__fpSheets.sheetId, r, c), [row, col]);
}

export async function menu(page: Page, top: string, ...path: string[]) {
  await page.getByTestId(`menu-${top.toLowerCase()}`).click();
  for (let i = 0; i < path.length; i++) {
    // Search the most recently opened (deepest) menu.
    const item = page.locator('.menu').last().locator('.item', { hasText: path[i] }).first();
    if (i < path.length - 1) await item.hover();
    else await item.click();
  }
}

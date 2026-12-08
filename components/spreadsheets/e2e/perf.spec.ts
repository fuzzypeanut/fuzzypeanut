// Browser responsiveness on the 50,000-row example. Results go to test-results/perf-browser.json.
import { test, expect } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { enter, shown } from './helpers';

test('large dataset: load, scroll and edit responsiveness', async ({ page }) => {
  test.setTimeout(120_000);
  const results: Record<string, number> = {};
  const t0 = Date.now();
  await page.goto('./?example=large');
  await expect(page.locator('.app[data-ready="true"]')).toBeVisible({ timeout: 60_000 });
  results['open example (generate + calculate + first paint), ms'] = Date.now() - t0;

  await page.getByTestId('sheet-tab').nth(1).click();
  // Scroll through the sheet and time each frame the grid takes to repaint.
  const frames = await page.evaluate(async () => {
    const scroller = document.querySelector('.scroller') as HTMLElement;
    const times: number[] = [];
    let last = performance.now();
    for (let i = 0; i < 120; i++) {
      scroller.scrollTop += 900;
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      const now = performance.now();
      times.push(now - last);
      last = now;
    }
    times.sort((a, b) => a - b);
    return { median: times[Math.floor(times.length / 2)], p95: times[Math.floor(times.length * 0.95)], max: times[times.length - 1], rowsScrolled: Math.round(scroller.scrollTop / 21) };
  });
  results['scroll: median frame, ms'] = Math.round(frames.median * 10) / 10;
  results['scroll: 95th percentile frame, ms'] = Math.round(frames.p95 * 10) / 10;
  results['scroll: rows travelled'] = frames.rowsScrolled;

  // Jump to the end with the keyboard.
  await page.keyboard.press('Control+Home');
  const tJump = Date.now();
  await page.keyboard.press('Control+ArrowDown');
  await expect(page.getByTestId('name-box')).toHaveValue('A50001');
  results['Ctrl+Down to row 50,001, ms'] = Date.now() - tJump;

  // Edit an input and wait for the dependent summary to change.
  await page.keyboard.press('Control+Home');
  await page.getByTestId('sheet-tab').first().click();
  const before = await shown(page, 'B9');
  await page.getByTestId('sheet-tab').nth(1).click();
  const tEdit = Date.now();
  await enter(page, 'D2', '5000');
  results['edit input → recalculated (incl. UI), ms'] = Date.now() - tEdit;
  results['engine recalc for that edit, ms'] = await page.evaluate(() => Math.round((window as any).__fpSheets.wb.lastStats.ms));
  await page.getByTestId('sheet-tab').first().click();
  expect(await shown(page, 'B9')).not.toBe(before);

  results['DOM elements in page'] = await page.evaluate(() => document.querySelectorAll('*').length);
  mkdirSync('test-results', { recursive: true });
  writeFileSync('test-results/perf-browser.json', JSON.stringify(results, null, 2));
  console.log(results);
  expect(results['DOM elements in page']).toBeLessThan(1500);
});

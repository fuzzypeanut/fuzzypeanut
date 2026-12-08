import { test, expect } from '@playwright/test';

test('loads without console errors and renders the grid', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto('./');
  await expect(page.locator('.app[data-ready="true"]')).toBeVisible();
  await expect(page.getByTestId('grid-canvas')).toBeVisible();
  await page.screenshot({ path: 'test-results/smoke-blank.png' });
  await page.goto('./?example=sales');
  await expect(page.locator('.app[data-ready="true"]')).toBeVisible();
  await page.waitForTimeout(500);
  await page.screenshot({ path: 'test-results/smoke-sales.png' });
  expect(errors).toEqual([]);
});

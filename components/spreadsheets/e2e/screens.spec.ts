// Visual snapshots for manual review (not pixel-compared).
import { test, expect } from '@playwright/test';

test('screens', async ({ page }) => {
  await page.goto('./?example=inventory');
  await expect(page.locator('.app[data-ready="true"]')).toBeVisible();
  await page.waitForTimeout(300);
  await page.screenshot({ path: 'test-results/screen-inventory.png' });
  await page.getByTestId('theme-toggle').click();
  await page.getByTestId('sheet-tab').nth(1).click();
  await page.waitForTimeout(300);
  await page.screenshot({ path: 'test-results/screen-summary-dark.png' });
  await page.getByTestId('theme-toggle').click();
  await page.goto('./?example=financial');
  await expect(page.locator('.app[data-ready="true"]')).toBeVisible();
  await page.waitForTimeout(300);
  await page.screenshot({ path: 'test-results/screen-financial.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: 'test-results/screen-phone.png' });
  const sideways = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(sideways).toBe(false);
});

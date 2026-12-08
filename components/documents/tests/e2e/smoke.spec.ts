import { test, expect } from '@playwright/test';
import { sample } from './fixtures';

test('opens the sample report without errors and keeps the menus keyboard-accessible', async ({ page }) => {
  const errors = await sample(page);
  await expect(page.locator('.fp-editor table')).toHaveCount(1);
  await expect(page.locator('.fp-editor .fp-image img')).toHaveCount(2);
  await expect(page.locator('.fp-comments-col .card')).toHaveCount(1);
  // Second page shows the running header; the first page uses its own first-page footer.
  await expect(page.locator('.fp-page').nth(1).locator('.fp-hf').first()).toContainText('Quarterly Operations Review');
  await expect(page.locator('.fp-page').first().locator('.fp-hf').last()).toContainText('Internal');
  // Keyboard navigation through the menu bar.
  const fileBtn = page.getByRole('navigation', { name: 'Menu bar' }).getByRole('button', { name: 'File', exact: true });
  await fileBtn.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menu', { name: 'File' })).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('menu', { name: 'Edit' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.fp-menu')).toHaveCount(0);
  await page.screenshot({ path: 'test-results/sample-report.png' });
  expect(errors).toEqual([]);
});

test('opens the Zoom toolbar menu from the keyboard', async ({ page }) => {
  await page.goto('/#new');
  await page.locator('.fp-editor').waitFor();
  const zoom = page.locator('button[title="Zoom"]');
  await zoom.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menu')).toBeVisible();
});

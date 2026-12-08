import { test, expect, openApp } from './fixtures';

test('editor loads the welcome deck', async ({ app }) => {
  await openApp(app);
  await expect(app.getByTestId('thumb').first()).toBeVisible();
  await expect(app.getByTestId('slide-host')).toBeVisible();
  await expect(app.getByRole('contentinfo')).toContainText('Slide 1 of');
});

for (const width of [768, 390]) {
  test(`usable at ${width} px wide`, async ({ app }) => {
    await app.setViewportSize({ width, height: 800 });
    await openApp(app);
    const overflow = await app.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    const host = (await app.getByTestId('slide-host').boundingBox())!;
    expect(host.width).toBeGreaterThan(width * 0.3);
    await expect(app.getByTestId('present')).toBeVisible();
    await app.screenshot({ path: test.info().outputPath(`narrow-${width}.png`) });
  });
}

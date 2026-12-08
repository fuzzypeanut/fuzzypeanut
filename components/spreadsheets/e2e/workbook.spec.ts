import { test, expect, type Page } from '@playwright/test';
import { open, enter, shown, raw, clickCell, cellPoint, menu } from './helpers';

async function paste(page: Page, text: string, html = '') {
  await page.evaluate(
    ([t, h]) => {
      const dt = new DataTransfer();
      dt.setData('text/plain', t);
      if (h) dt.setData('text/html', h);
      document.querySelector('[data-testid="cell-editor"]')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    },
    [text, html],
  );
}

async function copyEvent(page: Page): Promise<{ text: string; html: string }> {
  return page.evaluate(() => {
    const dt = new DataTransfer();
    document.querySelector('[data-testid="cell-editor"]')!.dispatchEvent(new ClipboardEvent('copy', { clipboardData: dt, bubbles: true, cancelable: true }));
    return { text: dt.getData('text/plain'), html: dt.getData('text/html') };
  });
}

test.describe('clipboard and fill', () => {
  test('copy produces TSV + HTML and pasting adjusts relative references', async ({ page }) => {
    await open(page);
    await enter(page, 'A1', '1');
    await enter(page, 'A2', '2');
    await enter(page, 'B1', '=A1*10');
    await clickCell(page, 'A1');
    await clickCell(page, 'B2', { shift: true });
    const data = await copyEvent(page);
    expect(data.text).toBe('1\t10\n2\t');
    expect(data.html).toContain('<table');
    await clickCell(page, 'D5');
    await paste(page, data.text, data.html);
    expect(await raw(page, 'E5')).toBe('=D5*10');
    expect(await shown(page, 'E5')).toBe('10');
  });

  test('pasting from an external spreadsheet (TSV and HTML table)', async ({ page }) => {
    await open(page);
    await clickCell(page, 'A1');
    await paste(page, 'Name\tAmount\nAlice\t1,200\nBob\t$300.50');
    expect(await shown(page, 'A1')).toBe('Name');
    expect(await shown(page, 'B2')).toBe('1,200');
    expect(await shown(page, 'B3')).toBe('$300.50');
    await clickCell(page, 'D1');
    await paste(page, 'x', '<table><tr><td style="font-weight:bold;background-color:rgb(255, 0, 0)">Head</td><td>42</td></tr></table>');
    expect(await shown(page, 'D1')).toBe('Head');
    expect(await shown(page, 'E1')).toBe('42');
    const st = await page.evaluate(() => (window as any).__fpSheets.sheet.get(0, 3).s);
    expect(st.bold).toBe(true);
    expect(st.fill).toBe('#ff0000');
  });

  test('cut and paste moves cells and re-points references', async ({ page }) => {
    await open(page);
    await enter(page, 'A1', '5');
    await enter(page, 'B1', '=A1+1');
    await clickCell(page, 'A1');
    await page.keyboard.press('Control+x');
    await clickCell(page, 'C3');
    await page.keyboard.press('Control+v');
    expect(await shown(page, 'A1')).toBe('');
    expect(await shown(page, 'C3')).toBe('5');
    expect(await raw(page, 'B1')).toBe('=C3+1');
  });

  test('fill handle extends a numeric series and copies formulas', async ({ page }) => {
    await open(page);
    await enter(page, 'A1', '2');
    await enter(page, 'A2', '4');
    await enter(page, 'B1', '=A1*3');
    await enter(page, 'B2', '=A2*3');
    await clickCell(page, 'A1');
    await clickCell(page, 'B2', { shift: true });
    const handle = await cellPoint(page, 'B2', 50, 10);
    const target = await cellPoint(page, 'B5');
    await page.mouse.move(handle.x - 1, handle.y - 1);
    await page.mouse.down();
    await page.mouse.move(target.x, target.y, { steps: 5 });
    await page.mouse.up();
    expect(await shown(page, 'A5')).toBe('10');
    expect(await raw(page, 'B5')).toBe('=A5*3');
    expect(await shown(page, 'B5')).toBe('30');
  });
});

test.describe('rows, columns and sheets', () => {
  test('insert and delete rows keep formulas correct', async ({ page }) => {
    await open(page);
    await enter(page, 'A1', '1');
    await enter(page, 'A2', '2');
    await enter(page, 'A3', '=SUM(A1:A2)');
    await clickCell(page, 'A2');
    await menu(page, 'Insert', '1 row above');
    expect(await raw(page, 'A4')).toBe('=SUM(A1:A3)');
    await enter(page, 'A2', '10');
    expect(await shown(page, 'A4')).toBe('13');
    await clickCell(page, 'A2');
    await menu(page, 'Edit', 'Delete', 'Row 2');
    expect(await raw(page, 'A3')).toBe('=SUM(A1:A2)');
    expect(await shown(page, 'A3')).toBe('3');
  });

  test('hide, resize and freeze', async ({ page }) => {
    await open(page);
    await clickCell(page, 'B1');
    await menu(page, 'View', 'Freeze', '1 row');
    let frozen = await page.evaluate(() => (window as any).__fpSheets.sheet.meta.frozen);
    expect(frozen.rows).toBe(1);
    const hdr = (await page.getByTestId('grid-canvas').boundingBox())!;
    await page.mouse.click(hdr.x + 46 + 150, hdr.y + 12, { button: 'right' });
    await page.locator('.menu .item', { hasText: 'Hide column B' }).click();
    const hidden = await page.evaluate(() => (window as any).__fpSheets.sheet.cols.isHidden(1));
    expect(hidden).toBe(true);
    await page.keyboard.press('Control+z');
    expect(await page.evaluate(() => (window as any).__fpSheets.sheet.cols.isHidden(1))).toBe(false);
    // drag-resize column A
    await page.mouse.move(hdr.x + 46 + 100, hdr.y + 12);
    await page.mouse.down();
    await page.mouse.move(hdr.x + 46 + 160, hdr.y + 12, { steps: 4 });
    await page.mouse.up();
    const w = await page.evaluate(() => (window as any).__fpSheets.sheet.cols.size(0));
    expect(w).toBeGreaterThan(150);
    frozen = await page.evaluate(() => (window as any).__fpSheets.sheet.meta.frozen);
    expect(frozen.rows).toBe(1);
  });

  test('add, rename, duplicate, reorder and delete sheets; cross-sheet references follow', async ({ page }) => {
    await open(page);
    await enter(page, 'A1', '7');
    await page.getByTestId('add-sheet').click();
    await expect(page.getByTestId('sheet-tab')).toHaveCount(2);
    await enter(page, 'A1', '=Sheet1!A1*2');
    expect(await shown(page, 'A1')).toBe('14');
    await page.getByTestId('sheet-tab').first().dblclick();
    await expect(page.locator('input.rename')).toBeFocused();
    await page.keyboard.press('Control+a');
    await page.keyboard.type('Data 2024');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('sheet-tab').first()).toContainText('Data 2024');
    await page.getByTestId('sheet-tab').nth(1).click();
    expect(await raw(page, 'A1')).toBe("='Data 2024'!A1*2");
    await page.getByTestId('sheet-tab').nth(1).click({ button: 'right' });
    await page.locator('.menu .item', { hasText: 'Duplicate' }).click();
    await expect(page.getByTestId('sheet-tab')).toHaveCount(3);
    await page.getByTestId('sheet-tab').nth(2).click({ button: 'right' });
    await page.locator('.menu .item', { hasText: 'Move left' }).click();
    await expect(page.getByTestId('sheet-tab').nth(1)).toContainText('Copy of Sheet2');
    await page.getByTestId('sheet-tab').first().click({ button: 'right' });
    await page.locator('.menu .item', { hasText: 'Delete' }).click();
    await page.getByTestId('confirm-ok').click();
    await expect(page.getByTestId('sheet-tab')).toHaveCount(2);
    await page.getByTestId('sheet-tab').last().click();
    expect(await shown(page, 'A1')).toBe('#REF!');
    await page.keyboard.press('Control+z');
    await expect(page.getByTestId('sheet-tab')).toHaveCount(3);
  });
});

test.describe('data tools', () => {
  test('find and replace', async ({ page }) => {
    await open(page);
    await enter(page, 'A1', 'apple pie');
    await enter(page, 'A2', 'banana');
    await enter(page, 'A3', 'apple tart');
    await page.keyboard.press('Control+h');
    await page.getByTestId('find-input').fill('apple');
    await page.getByTestId('replace-input').fill('cherry');
    await page.getByTestId('replace-all').click();
    expect(await shown(page, 'A1')).toBe('cherry pie');
    expect(await shown(page, 'A3')).toBe('cherry tart');
    expect(await shown(page, 'A2')).toBe('banana');
  });

  test('sort range with header and filter by values', async ({ page }) => {
    await open(page);
    const rows = [['Name', 'Score'], ['Cara', '70'], ['Abe', '95'], ['Bo', '80']];
    for (let i = 0; i < rows.length; i++) {
      await enter(page, `A${i + 1}`, rows[i][0]);
      await enter(page, `B${i + 1}`, rows[i][1]);
    }
    await clickCell(page, 'B2');
    await menu(page, 'Data', 'Sort range');
    await page.getByRole('button', { name: 'Sort', exact: true }).click();
    expect([await shown(page, 'A2'), await shown(page, 'A3'), await shown(page, 'A4')]).toEqual(['Cara', 'Bo', 'Abe']);
    await clickCell(page, 'A1');
    await page.getByRole('button', { name: 'Create a filter' }).click();
    const btn = await cellPoint(page, 'B1', 40, 0);
    await page.mouse.click(btn.x, btn.y);
    await expect(page.getByTestId('filter-menu')).toBeVisible();
    await page.getByTestId('filter-menu').getByText('80').click();
    await page.getByTestId('filter-ok').click();
    const hidden = await page.evaluate(() => [...(window as any).__fpSheets.sheet.rows.hidden2]);
    expect(hidden).toEqual([2]);
  });

  test('named range from the name box', async ({ page }) => {
    await open(page);
    await enter(page, 'A1', '3');
    await enter(page, 'A2', '4');
    await clickCell(page, 'A1');
    await clickCell(page, 'A2', { shift: true });
    await page.getByTestId('name-box').fill('Totals');
    await page.getByTestId('name-box').press('Enter');
    await enter(page, 'C1', '=SUM(Totals)');
    expect(await shown(page, 'C1')).toBe('7');
    await clickCell(page, 'E5');
    await page.getByTestId('name-box').fill('Totals');
    await page.getByTestId('name-box').press('Enter');
    await expect(page.getByTestId('name-box')).toHaveValue('Totals');
  });

  test('merge cells', async ({ page }) => {
    await open(page);
    await enter(page, 'A1', 'Title');
    await clickCell(page, 'A1');
    await clickCell(page, 'C1', { shift: true });
    await page.getByRole('button', { name: 'Merge cells', exact: true }).click();
    const merges = await page.evaluate(() => (window as any).__fpSheets.sheet.meta.merges);
    expect(merges).toEqual([{ r1: 0, c1: 0, r2: 0, c2: 2 }]);
    await clickCell(page, 'B1');
    await expect(page.getByTestId('name-box')).toHaveValue('A1');
  });

  test('conditional formatting rule', async ({ page }) => {
    await open(page);
    await enter(page, 'A1', '5');
    await enter(page, 'A2', '50');
    await clickCell(page, 'A1');
    await clickCell(page, 'A2', { shift: true });
    await menu(page, 'Format', 'Conditional formatting');
    await page.getByTestId('cf-add').click();
    await page.getByTestId('cf-type').selectOption('gt');
    await page.getByTestId('cf-value-0').fill('10');
    await page.getByTestId('cf-save').click();
    const styles = await page.evaluate(() => {
      const a = (window as any).__fpSheets;
      return a.sheet.meta.condFormats.length;
    });
    expect(styles).toBe(1);
  });

  test('dropdown validation and checkbox', async ({ page }) => {
    await open(page);
    await clickCell(page, 'A1');
    await menu(page, 'Data', 'Data validation');
    await page.getByTestId('dv-add').click();
    await page.getByTestId('dv-items').fill('Red, Green, Blue');
    await page.getByTestId('dv-save').click();
    const arrow = await cellPoint(page, 'A1', 42, 0);
    await page.mouse.click(arrow.x, arrow.y);
    await page.getByTestId('validation-dropdown').getByText('Green').click();
    expect(await shown(page, 'A1')).toBe('Green');
    await enter(page, 'A1', 'Purple');
    await expect(page.getByRole('dialog', { name: 'Invalid input' })).toBeVisible();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    expect(await shown(page, 'A1')).toBe('Green');
    await clickCell(page, 'C1');
    await menu(page, 'Insert', 'Checkbox');
    await clickCell(page, 'C1');
    expect(await page.evaluate(() => (window as any).__fpSheets.wb.value((window as any).__fpSheets.sheetId, 0, 2))).toBe(true);
  });

  test('insert and edit a chart', async ({ page }) => {
    await open(page);
    const data = [['Month', 'Sales'], ['Jan', '10'], ['Feb', '20'], ['Mar', '15']];
    for (let i = 0; i < data.length; i++) {
      await enter(page, `A${i + 1}`, data[i][0]);
      await enter(page, `B${i + 1}`, data[i][1]);
    }
    await clickCell(page, 'A1');
    await page.getByTestId('tb-chart').click();
    await expect(page.getByTestId('chart')).toHaveCount(1);
    await page.getByTestId('chart-type').selectOption('pie');
    const t = await page.evaluate(() => (window as any).__fpSheets.sheet.meta.charts[0]);
    expect(t.type).toBe('pie');
    expect(t.range).toBe('A1:B4');
    const box = (await page.getByTestId('chart').boundingBox())!;
    await page.mouse.move(box.x + 40, box.y + 60);
    await page.mouse.down();
    await page.mouse.move(box.x + 140, box.y + 160, { steps: 4 });
    await page.mouse.up();
    const moved = await page.evaluate(() => (window as any).__fpSheets.sheet.meta.charts[0]);
    expect(moved.x).toBeGreaterThan(t.x + 50);
  });

  test('notes and comments', async ({ page }) => {
    await open(page);
    await clickCell(page, 'B2');
    await page.keyboard.press('Shift+F2');
    await page.getByTestId('note-input').fill('Check this');
    await page.getByRole('button', { name: 'Save' }).click();
    expect(await page.evaluate(() => (window as any).__fpSheets.sheet.get(1, 1).note)).toBe('Check this');
    await menu(page, 'Insert', 'Comment');
    await page.getByTestId('comment-input').fill('Looks wrong');
    await page.getByTestId('comment-save').click();
    await expect(page.getByTestId('side-panel')).toContainText('Looks wrong');
  });

  test('theme and zoom controls', async ({ page }) => {
    await open(page);
    await page.getByTestId('theme-toggle').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', /dark|light/);
    const theme = await page.locator('html').getAttribute('data-theme');
    await page.getByLabel('Zoom', { exact: true }).selectOption('150');
    expect(await page.evaluate(() => (window as any).__fpSheets.zoom)).toBe(1.5);
    await page.getByTestId('theme-toggle').click();
    expect(await page.locator('html').getAttribute('data-theme')).not.toBe(theme);
  });

  test('selection statistics in the status bar', async ({ page }) => {
    await open(page);
    await enter(page, 'A1', '10');
    await enter(page, 'A2', '20');
    await enter(page, 'A3', 'x');
    await clickCell(page, 'A1');
    await clickCell(page, 'A3', { shift: true });
    await expect(page.getByTestId('selection-stats')).toContainText('Sum: 30');
  });
});

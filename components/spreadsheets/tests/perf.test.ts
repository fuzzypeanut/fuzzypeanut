// Performance measurements on realistic data. Results are written to
// test-results/perf-engine.json and summarised in docs/PERFORMANCE.md.
import { describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { Workbook } from '../src/model/workbook';
import { largeExample } from '../src/examples/examples';
import { exportXLSX, importXLSX } from '../src/io/xlsx';
import { set, v } from './helpers';

const results: Record<string, number> = {};
function time<T>(name: string, fn: () => T): T {
  const t = performance.now();
  const r = fn();
  results[name] = Math.round((performance.now() - t) * 10) / 10;
  return r;
}

describe('large workbook performance', () => {
  it('50,000-row dataset: load, incremental edit, structural edit, XLSX round trip', async () => {
    const json = time('build example JSON (50k rows)', () => largeExample(50_000));
    const wb = time('load + full calculation', () => Workbook.fromJSON(json));
    const cells = wb.sheets.reduce((n, s) => n + s.cells.size, 0);
    results['populated cells'] = cells;
    results['formula cells'] = wb.engine.formulaCount();
    expect(cells).toBeGreaterThan(400_000);
    const total = v(wb, 'Summary!B9') as number;
    expect(v(wb, 'Summary!B11')).toBeCloseTo(total, 6);

    // Change one unit count: recalculates the row and the SUMIFS that depend on it.
    time('edit one input cell (incremental recalc)', () => set(wb, 'Transactions!D2', 1000));
    results['cells recalculated by that edit'] = wb.lastStats!.evaluated;
    expect(wb.lastStats!.evaluated).toBeLessThan(40);
    expect(v(wb, 'Summary!B11')).not.toBe(total);

    time('edit a formula in a summary cell', () => set(wb, 'Summary!G4', '=AVERAGE(Transactions!F:F)'));
    time('insert a row at the top of the data (full rebuild)', () =>
      wb.apply([{ t: 'insert', s: wb.sheetByName('Transactions')!.id, axis: 'row', i: 1, n: 1 }]),
    );
    expect(wb.sheetByName('Transactions')!.get(2, 5)!.f).toBe('D3*E3');
    time('undo the row insert', () => wb.undo());

    const { data } = await (async () => {
      const t = performance.now();
      const r = await exportXLSX(wb);
      results['XLSX export'] = Math.round(performance.now() - t);
      return r;
    })();
    results['XLSX size (KB)'] = Math.round(data.byteLength / 1024);
    const t2 = performance.now();
    const back = await importXLSX(data, 'perf');
    results['XLSX import (parse)'] = Math.round(performance.now() - t2);
    const wb2 = time('XLSX import (load + calc)', () => Workbook.fromJSON(back.doc));
    expect(v(wb2, 'Summary!B9')).toBeCloseTo(v(wb, 'Summary!B9') as number, 6);

    mkdirSync('test-results', { recursive: true });
    writeFileSync('test-results/perf-engine.json', JSON.stringify(results, null, 2));
    console.table(results);
  }, 120_000);
});

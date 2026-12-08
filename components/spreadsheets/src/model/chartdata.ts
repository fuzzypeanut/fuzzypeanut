// Turns a chart's source range into labelled numeric series.
import { formatValue } from '../engine/format';
import { parseRangeRef } from './a1';
import type { Workbook } from './workbook';
import type { Chart } from './types';

export interface Series {
  name: string;
  values: (number | null)[];
}

export interface ChartData {
  categories: string[];
  xValues: (number | null)[]; // scatter x values
  series: Series[];
  format?: string;
  error?: string;
}

export function chartData(wb: Workbook, sheetId: string, chart: Chart): ChartData {
  const ref = parseRangeRef(chart.range);
  const empty = (error: string): ChartData => ({ categories: [], xValues: [], series: [], error });
  if (!ref) return empty('The data range is not valid.');
  const sid = ref.sheet ? wb.sheetIdByName(ref.sheet) : sheetId;
  if (!sid) return empty(`Sheet "${ref.sheet}" does not exist.`);
  const used = wb.engine.usedBounds(sid);
  const r = { ...ref.rect, r2: Math.min(ref.rect.r2, Math.max(ref.rect.r1, used.rows - 1)), c2: Math.min(ref.rect.c2, Math.max(ref.rect.c1, used.cols - 1)) };
  if (r.r2 - r.r1 > 20_000) r.r2 = r.r1 + 20_000;
  const v = (row: number, col: number) => wb.value(sid, row, col);
  const text = (row: number, col: number) => wb.displayText(sid, row, col);
  const dataR1 = r.r1 + (chart.headers ? 1 : 0);
  const firstSeriesCol = r.c1 + (chart.labels || chart.type === 'scatter' ? 1 : 0);
  const categories: string[] = [];
  const xValues: (number | null)[] = [];
  for (let row = dataR1; row <= r.r2; row++) {
    categories.push(chart.labels || chart.type === 'scatter' ? text(row, r.c1) : String(row - dataR1 + 1));
    const x = v(row, r.c1);
    xValues.push(typeof x === 'number' ? x : null);
  }
  const series: Series[] = [];
  for (let col = firstSeriesCol; col <= r.c2; col++) {
    const values: (number | null)[] = [];
    for (let row = dataR1; row <= r.r2; row++) {
      const x = v(row, col);
      values.push(typeof x === 'number' ? x : null);
    }
    series.push({ name: chart.headers ? text(r.r1, col) || `Series ${series.length + 1}` : `Series ${series.length + 1}`, values });
  }
  if (!series.length) return { categories, xValues, series, error: chart.type === 'scatter' ? 'Scatter charts need an X column and at least one Y column.' : 'Add at least one column of numbers.' };
  const format = wb.formatOf(sid, dataR1, firstSeriesCol);
  return { categories, xValues, series, format };
}

/** Round axis bounds to readable tick steps. */
export function niceScale(min: number, max: number, ticks = 5): { min: number; max: number; step: number } {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { min: 0, max: 1, step: 0.2 };
  // Treat floating-point residue near zero (e.g. a loan balance of -1e-10) as zero.
  const span = Math.max(Math.abs(min), Math.abs(max));
  if (Math.abs(min) < span * 1e-9) min = 0;
  if (Math.abs(max) < span * 1e-9) max = 0;
  if (min === max) {
    if (min === 0) return { min: 0, max: 1, step: 0.2 };
    min = Math.min(0, min);
    max = Math.max(0, max);
  }
  const range = max - min;
  const raw = range / ticks;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  return { min: Math.floor(min / step) * step, max: Math.ceil(max / step) * step, step };
}

export function tickLabel(n: number, fmt?: string): string {
  if (fmt && !/[dmyhs]/i.test(fmt.replace(/"[^"]*"/g, ''))) {
    const compact = fmt.replace(/\.0+/g, '');
    return formatValue(n, Math.abs(n) >= 1000 ? compact : fmt).text;
  }
  const a = Math.abs(n);
  if (a >= 1e9) return `${+(n / 1e9).toFixed(1)}B`;
  if (a >= 1e6) return `${+(n / 1e6).toFixed(1)}M`;
  if (a >= 1e4) return `${+(n / 1e3).toFixed(1)}K`;
  return String(+n.toPrecision(6));
}

export const PALETTE = ['#1a73e8', '#e8710a', '#188038', '#d93025', '#9334e6', '#12b5cb', '#f9ab00', '#5f6368'];

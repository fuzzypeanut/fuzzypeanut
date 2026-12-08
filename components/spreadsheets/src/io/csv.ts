// RFC 4180 CSV parsing and writing.
import { parseInput } from '../engine/format';
import { Sheet } from '../model/sheet';
import { newId, type Workbook } from '../model/workbook';
import type { Cell, WorkbookJSON } from '../model/types';
import { DEFAULT_COLS, DEFAULT_ROWS } from '../model/types';
import { cellKey } from '../engine/types';

export function detectDelimiter(text: string): string {
  const sample = text.slice(0, 10_000).split(/\r?\n/).slice(0, 20);
  let best = ',';
  let bestScore = -1;
  for (const d of [',', '\t', ';', '|']) {
    const counts = sample.map((l) => l.split(d).length - 1).filter((n) => n > 0);
    if (!counts.length) continue;
    const consistent = counts.filter((n) => n === counts[0]).length;
    const score = consistent * 10 + counts[0];
    if (score > bestScore) {
      bestScore = score;
      best = d;
    }
  }
  return best;
}

export function parseCSV(text: string, delimiter = detectDelimiter(text)): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = '';
  let q = false;
  let i = 0;
  if (text.charCodeAt(0) === 0xfeff) i = 1; // BOM
  for (; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cur += '"';
          i++;
        } else q = false;
      } else cur += ch;
      continue;
    }
    if (ch === '"') q = true;
    else if (ch === delimiter) {
      row.push(cur);
      cur = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cur);
      rows.push(row);
      row = [];
      cur = '';
    } else cur += ch;
  }
  if (cur !== '' || row.length) {
    row.push(cur);
    rows.push(row);
  }
  return rows;
}

function esc(v: string, d: string): string {
  return v.includes(d) || /["\r\n]/.test(v) || /^\s|\s$/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
}

/** CSV of a sheet's displayed values (what a user sees). */
export function sheetToCSV(wb: Workbook, sheetId: string, delimiter = ','): string {
  const s = wb.sheet(sheetId);
  const b = wb.engine.usedBounds(sheetId);
  const lines: string[] = [];
  for (let r = 0; r < b.rows; r++) {
    const parts: string[] = [];
    for (let c = 0; c < b.cols; c++) {
      const scalar = wb.value(sheetId, r, c);
      const text = wb.displayText(sheetId, r, c);
      // Prevent a text cell from becoming an executable formula in a CSV consumer.
      parts.push(esc(typeof scalar === 'string' && /^\s*[=+@-]/.test(text) ? "'" + text : text, delimiter));
    }
    lines.push(parts.join(delimiter));
  }
  void s;
  return lines.join('\r\n') + (lines.length ? '\r\n' : '');
}

/** Build a one-sheet workbook from CSV text. Values are typed like user input. */
export function csvToWorkbook(text: string, title: string, sheetName = 'Sheet1', delimiter?: string): WorkbookJSON {
  const rows = parseCSV(text, delimiter);
  if (rows.length>1_048_576 || rows.some(row=>row.length>16_384) || rows.reduce((count,row)=>count+row.length,0)>450_000) throw new Error('Delimited file exceeds the workbook size limit.');
  const s = new Sheet(newId('s'), sheetName);
  let maxC = 0;
  rows.forEach((row, r) => {
    maxC = Math.max(maxC, row.length);
    row.forEach((t, c) => {
      if (t === '') return;
      const p = parseInput(t);
      // CSV formulas are imported as formulas only if they start with '='.
      const cell: Cell = p.formula !== undefined ? { f: p.formula } : { v: p.value as Cell['v'] };
      if (p.format) cell.s = { fmt: p.format };
      s.cells.set(cellKey(r, c), cell);
    });
  });
  s.meta.dims = { rows: Math.max(DEFAULT_ROWS, rows.length + 100), cols: Math.max(DEFAULT_COLS, maxC + 2) };
  return { format: 'fuzzypeanut-sheets', version: 1, title, sheets: [s.toJSON()], names: [] };
}

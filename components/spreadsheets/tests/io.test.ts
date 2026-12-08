// File interoperability: CSV and XLSX round trips through the real ExcelJS reader/writer.
import { describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import { Workbook } from '../src/model/workbook';
import { exportXLSX, importXLSX } from '../src/io/xlsx';
import { csvToWorkbook, parseCSV, sheetToCSV } from '../src/io/csv';
import { book, set, v, show } from './helpers';
import { financialExample, inventoryExample, budgetExample, salesExample } from '../src/examples/examples';

async function roundTrip(wb: Workbook): Promise<{ wb: Workbook; report: { lost: string[]; notes: string[] } }> {
  const { data } = await exportXLSX(wb);
  const res = await importXLSX(data, 'rt');
  return { wb: Workbook.fromJSON(res.doc), report: res.report };
}

describe('CSV', () => {
  it('parses quotes, embedded delimiters, newlines and BOM', () => {
    const rows = parseCSV('﻿a,"b,c","line1\nline2","he said ""hi"""\r\n1,2,3,4\r\n');
    expect(rows).toEqual([
      ['a', 'b,c', 'line1\nline2', 'he said "hi"'],
      ['1', '2', '3', '4'],
    ]);
  });

  it('detects semicolon and tab delimiters', () => {
    expect(parseCSV('a;b;c\n1;2;3')[1]).toEqual(['1', '2', '3']);
    expect(parseCSV('a\tb\n1\t2')[0]).toEqual(['a', 'b']);
  });

  it('round-trips displayed values and types numbers/dates on import', () => {
    const wb = book({ A1: 'Name', B1: 'Amount', A2: 'Widget, large', B2: '$1,234.50', A3: 'Quote "x"', B3: '=B2*2', C2: '2024-01-15' });
    const csv = sheetToCSV(wb, wb.sheets[0].id);
    expect(csv).toBe('Name,Amount,\r\n"Widget, large","$1,234.50",2024-01-15\r\n"Quote ""x""","$2,469.00",\r\n');
    const back = Workbook.fromJSON(csvToWorkbook(csv, 'x'));
    expect(v(back, 'B2')).toBe(1234.5);
    expect(v(back, 'B3')).toBe(2469);
    expect(v(back, 'C2')).toBe(45306);
    expect(v(back, 'A2')).toBe('Widget, large');
  });
});

describe('XLSX round trip (ExcelJS writer → ExcelJS reader)', () => {
  it('preserves values, formulas, results and number formats', async () => {
    const wb = book({ A1: 10, A2: 20, A3: '=SUM(A1:A2)', B1: '12.5%', B2: '2024-02-29', B3: '=B2+1', C1: 'text', C2: true, C3: '=XLOOKUP(20,A1:A2,A1:A2)' });
    const { wb: back } = await roundTrip(wb);
    expect(back.sheets[0].get(2, 0)!.f).toBe('SUM(A1:A2)');
    expect(v(back, 'A3')).toBe(30);
    expect(show(back, 'B1')).toBe('12.5%');
    expect(show(back, 'B2')).toBe('2024-02-29');
    expect(v(back, 'B3')).toBe(45352);
    expect(v(back, 'C1')).toBe('text');
    expect(v(back, 'C2')).toBe(true);
    expect(back.sheets[0].get(2, 2)!.f).toBe('XLOOKUP(20,A1:A2,A1:A2)');
    expect(v(back, 'C3')).toBe(20);
  });

  it('writes _xlfn prefixes and cached results that Excel reads', async () => {
    const wb = book({ A1: 3, A2: '=IFS(A1>2,"big",TRUE,"small")' });
    const { data } = await exportXLSX(wb);
    const x = new ExcelJS.Workbook();
    await x.xlsx.load(data);
    const c = x.worksheets[0].getCell('A2');
    expect((c.value as { formula: string }).formula).toBe('_xlfn.IFS(A1>2,"big",TRUE,"small")');
    expect((c.value as { result: unknown }).result).toBe('big');
  });

  it('preserves styles, merges, sizes, hidden rows, freeze panes and notes', async () => {
    const wb = book({ A1: 'Head', B2: 5 });
    const s = wb.sheets[0];
    wb.apply([
      { t: 'cell', s: s.id, r: 0, c: 0, cell: { v: 'Head', note: 'A note', s: { bold: true, italic: true, color: '#ff0000', fill: '#00ff00', halign: 'center', valign: 'middle', wrap: true, font: 'Georgia', size: 14, borders: { bottom: { style: 'thick', color: '#0000ff' } } } } },
      { t: 'meta', s: s.id, key: 'merges', value: [{ r1: 0, c1: 0, r2: 0, c2: 2 }] },
      { t: 'size', s: s.id, axis: 'col', i: 1, size: 180 },
      { t: 'size', s: s.id, axis: 'row', i: 1, size: 40 },
      { t: 'hide', s: s.id, axis: 'row', i: 4, hidden: true },
      { t: 'meta', s: s.id, key: 'frozen', value: { rows: 1, cols: 1 } },
      { t: 'meta', s: s.id, key: 'tabColor', value: '#d93025' },
    ]);
    const { wb: back } = await roundTrip(wb);
    const b = back.sheets[0];
    const st = b.get(0, 0)!.s!;
    expect(st).toMatchObject({ bold: true, italic: true, color: '#ff0000', fill: '#00ff00', halign: 'center', valign: 'middle', wrap: true, font: 'Georgia', size: 14 });
    expect(st.borders?.bottom).toEqual({ style: 'thick', color: '#0000ff' });
    expect(b.get(0, 0)!.note).toBe('A note');
    expect(b.meta.merges).toEqual([{ r1: 0, c1: 0, r2: 0, c2: 2 }]);
    expect(Math.abs(b.cols.size(1) - 180)).toBeLessThanOrEqual(2);
    expect(Math.abs(b.rows.size(1) - 40)).toBeLessThanOrEqual(1);
    expect(b.rows.isHidden(4)).toBe(true);
    expect(b.meta.frozen).toEqual({ rows: 1, cols: 1 });
    expect(b.meta.tabColor).toBe('#d93025');
  });

  it('preserves multiple sheets, cross-sheet formulas and named ranges', async () => {
    const wb = Workbook.fromJSON(budgetExample());
    const before = v(wb, 'Annual!F8');
    const { wb: back } = await roundTrip(wb);
    expect(back.sheets.map((s) => s.name)).toEqual(['Annual', 'Q1', 'Q2', 'Q3', 'Q4']);
    expect(v(back, 'Annual!F8')).toBe(before);
    expect(back.sheetByName('Annual')!.get(1, 1)!.f).toBe('Q1!C2');
    const fin = Workbook.fromJSON(financialExample());
    const rt = await roundTrip(fin);
    expect([...rt.wb.names.keys()].sort()).toEqual(['PRINCIPAL', 'RATE', 'YEARS']);
    expect(v(rt.wb, 'Loan!B8')).toBeCloseTo(v(fin, 'Loan!B8') as number, 9);
  });

  it('preserves data validation and conditional formatting rules', async () => {
    const wb = Workbook.fromJSON(inventoryExample());
    const { wb: back } = await roundTrip(wb);
    const s = back.sheetByName('Inventory')!;
    const list = s.meta.validations.find((x) => x.type === 'list');
    expect(list?.values).toEqual(['Hardware', 'Electrical', 'Plumbing', 'Garden', 'Paint']);
    expect(list?.ranges[0]).toEqual({ r1: 1, c1: 2, r2: 120, c2: 2 });
    const types = s.meta.condFormats.map((c) => c.type).sort();
    expect(types).toEqual(['colorScale', 'eq', 'eq']);
  });

  it('reports what XLSX cannot carry', async () => {
    const wb = Workbook.fromJSON(salesExample());
    const { report } = await exportXLSX(wb);
    expect(report.lost.join(' ')).toMatch(/Charts are not exported/);
    const rt = await roundTrip(wb);
    expect(rt.report.notes.join(' ')).toMatch(/Charts, images, pivot tables/);
  });

  it('reads a workbook authored directly with ExcelJS (shared formulas, rich text, dates)', async () => {
    const x = new ExcelJS.Workbook();
    const ws = x.addWorksheet('Data');
    ws.getCell('A1').value = 1;
    ws.getCell('A2').value = 2;
    ws.getCell('B1').value = { formula: 'A1*10', result: 10 } as ExcelJS.CellFormulaValue;
    ws.getCell('B2').value = { sharedFormula: 'B1', result: 20 } as ExcelJS.CellSharedFormulaValue;
    ws.getCell('C1').value = { richText: [{ text: 'Hello ' }, { text: 'world', font: { bold: true } }] };
    ws.getCell('D1').value = new Date(Date.UTC(2024, 0, 15));
    ws.getCell('D1').numFmt = 'yyyy-mm-dd';
    ws.getCell('E1').value = { formula: 'FORECAST.ETS(1,A1:A2,A1:A2)', result: 0 } as ExcelJS.CellFormulaValue;
    const buf = await x.xlsx.writeBuffer();
    const res = await importXLSX(buf as ArrayBuffer, 'authored');
    const back = Workbook.fromJSON(res.doc);
    expect(v(back, 'B2')).toBe(20);
    expect(back.sheets[0].get(1, 1)!.f).toBe('A2*10');
    expect(v(back, 'C1')).toBe('Hello world');
    expect(show(back, 'D1')).toBe('2024-01-15');
    expect(v(back, 'E1')).toBe('#NAME?');
    expect(res.report.lost.join(' ')).toMatch(/FORECAST\.ETS/);
    expect(res.report.notes.join(' ')).toMatch(/Rich text/);
    set(back, 'A1', 5);
    expect(v(back, 'B1')).toBe(50);
  });
});

it('rejects unsupported 1904 date workbooks before presenting recalculated values', async () => {
  const xlsx=new ExcelJS.Workbook();
  xlsx.properties.date1904=true;
  xlsx.addWorksheet('Dates').getCell('A1').value={formula:'DATE(2024,1,1)',result:43830};
  const data=await xlsx.xlsx.writeBuffer();
  await expect(importXLSX(data,'Legacy date system')).rejects.toThrow(/1904 date system/);
});

it('rejects truncated XLSX archives', async () => {
  const {data}=await exportXLSX(book({A1:1}));
  await expect(importXLSX(data.slice(0,-30),'Truncated')).rejects.toThrow(/XLSX archive/);
});

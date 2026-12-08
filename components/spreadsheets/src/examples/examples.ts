// Example workbooks built in code (no binary fixtures to maintain).
import { parseInput } from '../engine/format';
import { cellKey, keyCol, keyRow, type Rect } from '../engine/types';
import { parseA1 } from '../model/a1';
import { emptyMeta } from '../model/sheet';
import { newId } from '../model/workbook';
import type { Cell, CellStyle, Chart, SheetJSON, SheetMeta, WorkbookJSON, NamedRange } from '../model/types';

class SheetBuilder {
  id = newId('s');
  cells = new Map<number, Cell>();
  meta: SheetMeta = emptyMeta();
  constructor(public name: string) {}

  /** Set a cell from user-style input ("=A1*2", "12%", "2024-01-31", "text"). */
  set(addr: string, input: string | number | boolean, style?: CellStyle): this {
    const r = parseA1(addr)!;
    return this.put(r.r1, r.c1, input, style);
  }
  put(row: number, col: number, input: string | number | boolean, style?: CellStyle): this {
    let cell: Cell;
    if (typeof input !== 'string') cell = { v: input };
    else {
      const p = parseInput(input);
      cell = p.formula !== undefined ? { f: p.formula } : { v: p.value as Cell['v'] };
      if (p.format) cell.s = { fmt: p.format };
    }
    const k = cellKey(row, col);
    const old = this.cells.get(k);
    const s = { ...(old?.s ?? {}), ...(cell.s ?? {}), ...(style ?? {}) };
    if (Object.keys(s).length) cell.s = s;
    this.cells.set(k, cell);
    return this;
  }
  row(addr: string, values: (string | number | boolean | null)[], style?: CellStyle): this {
    const r = parseA1(addr)!;
    values.forEach((v, i) => {
      if (v !== null) this.put(r.r1, r.c1 + i, v, style);
    });
    return this;
  }
  style(range: string, style: CellStyle): this {
    const r = parseA1(range)!;
    for (let i = r.r1; i <= r.r2; i++)
      for (let j = r.c1; j <= r.c2; j++) {
        const k = cellKey(i, j);
        const c = this.cells.get(k) ?? {};
        this.cells.set(k, { ...c, s: { ...(c.s ?? {}), ...style } });
      }
    return this;
  }
  width(col: number, px: number): this {
    this.meta.colSizes.push([col, px]);
    return this;
  }
  rect(range: string): Rect {
    return parseA1(range)!;
  }
  chart(c: Omit<Chart, 'id'>): this {
    this.meta.charts.push({ id: newId('ch'), ...c });
    return this;
  }
  json(): SheetJSON {
    const cells: [number, number, Cell][] = [];
    for (const [k, c] of this.cells) cells.push([keyRow(k), keyCol(k), c]);
    return { id: this.id, name: this.name, cells, meta: this.meta };
  }
}

function book(title: string, sheets: SheetBuilder[], names: NamedRange[] = []): WorkbookJSON {
  return { format: 'fuzzypeanut-sheets', version: 1, title, sheets: sheets.map((s) => s.json()), names };
}

const HEADER: CellStyle = { bold: true, fill: '#e8f0fe', color: '#174ea6' };
const TITLE: CellStyle = { bold: true, size: 14 };
const MONEY = '$#,##0.00';

/** Deterministic pseudo-random numbers (mulberry32). */
function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------- financial

export function financialExample(): WorkbookJSON {
  const loan = new SheetBuilder('Loan');
  loan.set('A1', 'Loan amortization', TITLE);
  loan.row('A3', ['Principal', 250000], {});
  loan.row('A4', ['Annual rate', '6.25%']);
  loan.row('A5', ['Years', 30]);
  loan.row('A6', ['Payments per year', 12]);
  loan.row('A8', ['Monthly payment', '=PMT(Rate/B6,Years*B6,Principal)']);
  loan.row('A9', ['Total paid', '=-B8*Years*B6']);
  loan.row('A10', ['Total interest', '=B9-Principal']);
  loan.style('B3', { fmt: MONEY }).style('B8:B10', { fmt: MONEY, bold: true });
  loan.style('A3:A10', { bold: true });
  loan.row('D3', ['Period', 'Payment', 'Interest', 'Principal', 'Balance'], HEADER);
  const n = 360;
  for (let i = 1; i <= n; i++) {
    const r = 3 + i;
    loan.put(r - 1, 3, i);
    loan.put(r - 1, 4, `=-$B$8`, { fmt: MONEY });
    loan.put(r - 1, 5, `=-IPMT(Rate/$B$6,D${r},Years*$B$6,Principal)`, { fmt: MONEY });
    loan.put(r - 1, 6, `=-PPMT(Rate/$B$6,D${r},Years*$B$6,Principal)`, { fmt: MONEY });
    loan.put(r - 1, 7, i === 1 ? `=Principal-G${r}` : `=H${r - 1}-G${r}`, { fmt: MONEY });
  }
  loan.width(0, 150).width(1, 120).width(4, 110).width(5, 110).width(6, 110).width(7, 120);
  loan.meta.frozen = { rows: 3, cols: 0 };
  loan.chart({ type: 'line', range: 'H3:H363', title: 'Remaining balance', headers: true, labels: false, legend: 'none', x: 960, y: 70, w: 480, h: 280 });
  loan.meta.condFormats.push({ id: newId('cf'), ranges: [loan.rect('F4:F363')], type: 'formula', values: ['F4>G4'], style: { color: '#c5221f' } });

  const inv = new SheetBuilder('Investment');
  inv.set('A1', 'Project appraisal', TITLE);
  inv.row('A3', ['Discount rate', '9%']);
  inv.row('A5', ['Year', 'Date', 'Cash flow'], HEADER);
  const flows = [-120000, 28000, 35000, 41000, 39000, 30000];
  inv.set('D5', 'Cumulative', HEADER);
  flows.forEach((f, i) => inv.row(`A${6 + i}`, [i, `=DATE(2025+A${6 + i},1,1)`, f, `=SUM($C$6:C${6 + i})`]));
  inv.style('C6:D11', { fmt: MONEY });
  inv.row('A13', ['NPV', '=NPV(B3,C7:C11)+C6']);
  inv.row('A14', ['IRR', '=IRR(C6:C11)']);
  inv.row('A15', ['XNPV', '=XNPV(B3,C6:C11,B6:B11)']);
  inv.row('A16', ['XIRR', '=XIRR(C6:C11,B6:B11)']);
  inv.row('A17', ['Payback year', '=MATCH(TRUE,D6:D11>=0,0)-1']);
  inv.style('B13', { fmt: MONEY }).style('B15', { fmt: MONEY }).style('B14', { fmt: '0.00%' }).style('B16', { fmt: '0.00%' });
  inv.style('A13:A17', { bold: true });
  inv.row('F5', ['Depreciation year', 'Straight line', 'Declining', 'Sum of years'], HEADER);
  for (let y = 1; y <= 5; y++) inv.row(`F${5 + y}`, [y, '=SLN(50000,5000,5)', `=DDB(50000,5000,5,F${5 + y})`, `=SYD(50000,5000,5,F${5 + y})`]);
  inv.style('G6:I10', { fmt: MONEY });
  inv.width(0, 130).width(1, 110).width(2, 110).width(3, 110).width(5, 130).width(6, 110).width(7, 110).width(8, 110);
  // Chart data: year labels + cash flow in a helper block.
  inv.row('K5', ['Year', 'Cash flow'], HEADER);
  for (let i = 0; i < 6; i++) inv.row(`K${6 + i}`, [`="Year "&A${6 + i}`, `=C${6 + i}`]);
  inv.style('L6:L11', { fmt: MONEY });
  inv.chart({ type: 'column', range: 'K5:L11', title: 'Cash flows by year', headers: true, labels: true, legend: 'none', x: 40, y: 420, w: 460, h: 260 });

  const ws = [loan, inv];
  const names: NamedRange[] = [
    { name: 'Principal', sheetId: loan.id, rect: loan.rect('B3') },
    { name: 'Rate', sheetId: loan.id, rect: loan.rect('B4') },
    { name: 'Years', sheetId: loan.id, rect: loan.rect('B5') },
  ];
  return book('Financial calculations', ws, names);
}

// ---------------------------------------------------------------- inventory

export function inventoryExample(): WorkbookJSON {
  const items = new SheetBuilder('Inventory');
  items.row('A1', ['SKU', 'Item', 'Category', 'Supplier', 'On hand', 'Reorder at', 'Unit cost', 'Stock value', 'Status', 'Last count'], HEADER);
  const cats = ['Hardware', 'Electrical', 'Plumbing', 'Garden', 'Paint'];
  const sup = ['Acme Supply', 'Northwind', 'Contoso', 'Fabrikam'];
  const things = ['Hammer', 'Screwdriver set', 'LED bulb', 'Extension cord', 'PVC pipe', 'Faucet', 'Hose', 'Rake', 'Primer', 'Brush', 'Drill bits', 'Wire nuts', 'Valve', 'Trowel', 'Roller', 'Tape measure', 'Switch', 'Sealant', 'Planter', 'Thinner'];
  const rand = rng(42);
  const N = 120;
  for (let i = 0; i < N; i++) {
    const r = i + 2;
    const cat = cats[i % cats.length];
    items.row(`A${r}`, [
      `SKU-${String(1000 + i)}`, `${things[i % things.length]} ${Math.floor(i / things.length) + 1}`, cat, sup[Math.floor(rand() * sup.length)],
      Math.floor(rand() * 200), 20 + Math.floor(rand() * 30), Math.round((2 + rand() * 80) * 100) / 100,
      `=E${r}*G${r}`, `=IF(E${r}=0,"Out of stock",IF(E${r}<=F${r},"Reorder","OK"))`, `=DATE(2025,${1 + (i % 12)},${1 + (i % 27)})`,
    ]);
  }
  items.style(`G2:H${N + 1}`, { fmt: MONEY });
  items.style(`J2:J${N + 1}`, { fmt: 'yyyy-mm-dd' });
  items.meta.frozen = { rows: 1, cols: 2 };
  items.width(1, 150).width(3, 120).width(8, 110);
  items.meta.condFormats.push(
    { id: newId('cf'), ranges: [items.rect(`I2:I${N + 1}`)], type: 'eq', values: ['Out of stock'], style: { fill: '#f4c7c3', color: '#a50e0e', bold: true } },
    { id: newId('cf'), ranges: [items.rect(`I2:I${N + 1}`)], type: 'eq', values: ['Reorder'], style: { fill: '#fce8b2', color: '#7c4a03' } },
    { id: newId('cf'), ranges: [items.rect(`H2:H${N + 1}`)], type: 'colorScale', values: [], style: {}, scale: { min: '#ffffff', max: '#57bb8a' } },
  );
  items.meta.validations.push(
    { id: newId('v'), ranges: [items.rect(`C2:C${N + 1}`)], type: 'list', values: cats, strict: true, showDropdown: true },
    { id: newId('v'), ranges: [items.rect(`E2:E${N + 1}`)], type: 'number', op: 'gte', values: ['0'], strict: true, help: 'On-hand quantity must be zero or more.' },
  );
  items.meta.filter = { rect: items.rect(`A1:J${N + 1}`), criteria: {} };
  items.cells.set(cellKey(1, 1), { ...items.cells.get(cellKey(1, 1))!, note: 'Item names are generated sample data.' });

  const sum = new SheetBuilder('Summary');
  sum.set('A1', 'Inventory summary', TITLE);
  sum.row('A3', ['Category', 'Items', 'Units', 'Stock value', 'Needs reorder'], HEADER);
  cats.forEach((c, i) => {
    const r = 4 + i;
    sum.row(`A${r}`, [c, `=COUNTIF(Inventory!C:C,A${r})`, `=SUMIF(Inventory!C:C,A${r},Inventory!E:E)`, `=SUMIF(Inventory!C:C,A${r},Inventory!H:H)`, `=COUNTIFS(Inventory!C:C,A${r},Inventory!I:I,"<>OK")`]);
  });
  sum.row('A9', ['Total', '=SUM(B4:B8)', '=SUM(C4:C8)', '=SUM(D4:D8)', '=SUM(E4:E8)'], { bold: true });
  sum.style('D4:D9', { fmt: MONEY });
  sum.set('A12', 'Look up a SKU', { bold: true });
  sum.row('A13', ['SKU', 'SKU-1007']);
  sum.row('A14', ['Item', '=XLOOKUP(B13,Inventory!A:A,Inventory!B:B,"Not found")']);
  sum.row('A15', ['On hand', '=INDEX(Inventory!E:E,MATCH(B13,Inventory!A:A,0))']);
  sum.row('A16', ['Status', '=VLOOKUP(B13,Inventory!A:I,9,FALSE)']);
  sum.row('A17', ['Most valuable', '=INDEX(Inventory!B2:B121,MATCH(MAX(Inventory!H2:H121),Inventory!H2:H121,0))']);
  sum.width(0, 140).width(1, 160).width(3, 120).width(4, 120);
  // Pie data: category + stock value in a helper block.
  sum.row('H3', ['Category', 'Stock value'], HEADER);
  cats.forEach((_c, i) => sum.row(`H${4 + i}`, [`=A${4 + i}`, `=D${4 + i}`]));
  sum.style('I4:I8', { fmt: MONEY });
  sum.chart({ type: 'pie', range: 'H3:I8', title: 'Stock value by category', headers: true, labels: true, legend: 'right', x: 720, y: 40, w: 440, h: 300 });
  sum.chart({ type: 'bar', range: 'A3:B8', title: 'Items per category', headers: true, labels: true, legend: 'none', x: 720, y: 360, w: 440, h: 260 });
  return book('Inventory management', [items, sum]);
}

// ---------------------------------------------------------------- charts / sales

export function salesExample(): WorkbookJSON {
  const s = new SheetBuilder('Sales');
  const regions = ['North', 'South', 'East', 'West'];
  s.row('A1', ['Month', ...regions, 'Total'], HEADER);
  const rand = rng(7);
  for (let m = 0; m < 12; m++) {
    const r = m + 2;
    s.row(`A${r}`, [`=DATE(2025,${m + 1},1)`, ...regions.map((_, i) => Math.round(20000 + i * 4000 + m * 900 + rand() * 6000)), `=SUM(B${r}:E${r})`]);
  }
  s.style('A2:A13', { fmt: 'mmm yyyy' }).style('B2:F14', { fmt: '$#,##0' });
  s.row('A14', ['Total', '=SUM(B2:B13)', '=SUM(C2:C13)', '=SUM(D2:D13)', '=SUM(E2:E13)', '=SUM(F2:F13)'], { bold: true });
  s.row('A16', ['Best month', '=INDEX(A2:A13,MATCH(MAX(F2:F13),F2:F13,0))']);
  s.style('B16', { fmt: 'mmm yyyy' });
  s.row('A17', ['Growth Jan→Dec', '=F13/F2-1']);
  s.style('B17', { fmt: '0.0%' });
  s.row('A18', ['Avg monthly', '=AVERAGE(F2:F13)']);
  s.style('B18', { fmt: '$#,##0' });
  s.meta.frozen = { rows: 1, cols: 1 };
  s.chart({ type: 'line', range: 'A1:E13', title: 'Monthly sales by region', headers: true, labels: true, legend: 'bottom', x: 720, y: 10, w: 560, h: 300 });
  s.chart({ type: 'column', range: 'A1:E13', title: 'Regional comparison', headers: true, labels: true, legend: 'bottom', stacked: true, x: 720, y: 330, w: 560, h: 300 });
  s.meta.condFormats.push({ id: newId('cf'), ranges: [s.rect('B2:E13')], type: 'colorScale', values: [], style: {}, scale: { min: '#f8696b', mid: '#ffeb84', max: '#63be7b' } });

  const ad = new SheetBuilder('Ad spend');
  ad.row('A1', ['Campaign', 'Spend', 'Revenue', 'ROI'], HEADER);
  for (let i = 0; i < 24; i++) {
    const spend = Math.round(1000 + rand() * 9000);
    ad.row(`A${i + 2}`, [`Campaign ${i + 1}`, spend, Math.round(spend * (1.2 + rand() * 2.5)), `=C${i + 2}/B${i + 2}-1`]);
  }
  ad.style('B2:C25', { fmt: '$#,##0' }).style('D2:D25', { fmt: '0%' });
  ad.row('F1', ['Correlation', '=CORREL(B2:B25,C2:C25)']);
  ad.chart({ type: 'scatter', range: 'B1:C25', title: 'Spend vs revenue', headers: true, labels: false, legend: 'none', x: 460, y: 40, w: 480, h: 320, xTitle: 'Spend', yTitle: 'Revenue' });
  return book('Sales dashboard (charts)', [s, ad]);
}

// ---------------------------------------------------------------- cross-sheet budget

export function budgetExample(): WorkbookJSON {
  const lines = ['Salaries', 'Rent', 'Software', 'Travel', 'Marketing', 'Equipment'];
  const quarters = ['Q1', 'Q2', 'Q3', 'Q4'];
  const rand = rng(99);
  const qs = quarters.map((q) => {
    const s = new SheetBuilder(q);
    s.row('A1', [`${q} budget`, 'Planned', 'Actual', 'Variance'], HEADER);
    lines.forEach((l, i) => {
      const plan = Math.round(5000 + rand() * 40000);
      s.row(`A${i + 2}`, [l, plan, Math.round(plan * (0.85 + rand() * 0.3)), `=C${i + 2}-B${i + 2}`]);
    });
    s.row(`A${lines.length + 2}`, ['Total', `=SUM(B2:B${lines.length + 1})`, `=SUM(C2:C${lines.length + 1})`, `=SUM(D2:D${lines.length + 1})`], { bold: true });
    s.style(`B2:D${lines.length + 2}`, { fmt: '$#,##0;[Red]-$#,##0' });
    s.width(0, 130);
    return s;
  });
  const y = new SheetBuilder('Annual');
  y.row('A1', ['Line item', ...quarters, 'Year actual', 'Year planned', 'Over budget?'], HEADER);
  lines.forEach((l, i) => {
    const r = i + 2;
    y.row(`A${r}`, [l, ...quarters.map((q) => `=${q}!C${r}`), `=SUM(B${r}:E${r})`, `=Q1!B${r}+Q2!B${r}+Q3!B${r}+Q4!B${r}`, `=IF(F${r}>G${r},"Yes","No")`]);
  });
  const t = lines.length + 2;
  y.row(`A${t}`, ['Total', ...['B', 'C', 'D', 'E', 'F', 'G'].map((c) => `=SUM(${c}2:${c}${t - 1})`)], { bold: true });
  y.style(`B2:G${t}`, { fmt: '$#,##0' });
  y.row(`A${t + 2}`, ['Quarter to inspect', 'Q3']);
  y.row(`A${t + 3}`, ['Its total actual', `=INDIRECT("'"&B${t + 2}&"'!C${lines.length + 2}")`]);
  y.style(`B${t + 3}`, { fmt: '$#,##0' });
  y.row(`A${t + 4}`, ['3D-style total', `=SUM(Q1!C8,Q2!C8,Q3!C8,Q4!C8)`]);
  y.style(`B${t + 4}`, { fmt: '$#,##0' });
  y.meta.validations.push({ id: newId('v'), ranges: [y.rect(`B${t + 2}`)], type: 'list', values: quarters, strict: true, showDropdown: true });
  y.meta.condFormats.push({ id: newId('cf'), ranges: [y.rect(`H2:H${t - 1}`)], type: 'eq', values: ['Yes'], style: { color: '#c5221f', bold: true } });
  y.width(0, 150).width(7, 110);
  y.chart({ type: 'column', range: `A1:E${t - 1}`, title: 'Actual spend by quarter', headers: true, labels: true, legend: 'bottom', stacked: true, x: 40, y: 320, w: 620, h: 300 });
  return book('Cross-sheet budget', [y, ...qs]);
}

// ---------------------------------------------------------------- large dataset

export function largeExample(rows = 50_000): WorkbookJSON {
  const d = new SheetBuilder('Transactions');
  d.row('A1', ['Date', 'Region', 'Product', 'Units', 'Unit price', 'Revenue', 'Cost', 'Profit'], HEADER);
  const regions = ['North', 'South', 'East', 'West', 'Central'];
  const products = ['Widget', 'Gadget', 'Doohickey', 'Sprocket', 'Gizmo', 'Thingamajig'];
  const prices = [12.5, 24, 7.25, 3.4, 49.99, 18];
  const rand = rng(2024);
  const base = 45292; // 2024-01-01
  const DATE: CellStyle = { fmt: 'yyyy-mm-dd' };
  const M: CellStyle = { fmt: '$#,##0.00' };
  for (let i = 0; i < rows; i++) {
    const r = i + 1;
    const p = Math.floor(rand() * products.length);
    const k = (row: number, col: number) => cellKey(row, col);
    d.cells.set(k(r, 0), { v: base + Math.floor(rand() * 730), s: DATE });
    d.cells.set(k(r, 1), { v: regions[Math.floor(rand() * regions.length)] });
    d.cells.set(k(r, 2), { v: products[p] });
    d.cells.set(k(r, 3), { v: 1 + Math.floor(rand() * 40) });
    d.cells.set(k(r, 4), { v: prices[p], s: M });
    d.cells.set(k(r, 5), { f: `D${r + 1}*E${r + 1}`, s: M });
    d.cells.set(k(r, 6), { f: `F${r + 1}*0.62`, s: M });
    d.cells.set(k(r, 7), { f: `F${r + 1}-G${r + 1}`, s: M });
  }
  d.meta.dims = { rows: rows + 200, cols: 26 };
  d.meta.frozen = { rows: 1, cols: 0 };
  d.meta.filter = { rect: { r1: 0, c1: 0, r2: rows, c2: 7 }, criteria: {} };

  const s = new SheetBuilder('Summary');
  s.set('A1', `Summary of ${rows.toLocaleString('en-US')} transactions`, TITLE);
  s.row('A3', ['Region', 'Revenue', 'Profit', 'Units', 'Orders', 'Avg order'], HEADER);
  regions.forEach((rg, i) => {
    const r = 4 + i;
    s.row(`A${r}`, [rg, `=SUMIFS(Transactions!F:F,Transactions!B:B,A${r})`, `=SUMIFS(Transactions!H:H,Transactions!B:B,A${r})`, `=SUMIF(Transactions!B:B,A${r},Transactions!D:D)`, `=COUNTIF(Transactions!B:B,A${r})`, `=B${r}/E${r}`]);
  });
  const t = 4 + regions.length;
  s.row(`A${t}`, ['Total', `=SUM(B4:B${t - 1})`, `=SUM(C4:C${t - 1})`, `=SUM(D4:D${t - 1})`, `=SUM(E4:E${t - 1})`, `=B${t}/E${t}`], { bold: true });
  s.style(`B4:C${t}`, { fmt: '$#,##0' }).style(`F4:F${t}`, { fmt: '$#,##0.00' });
  s.row(`A${t + 2}`, ['Check: total revenue', `=SUM(Transactions!F:F)`, `=B${t + 2}=B${t}`]);
  s.style(`B${t + 2}`, { fmt: '$#,##0' });
  s.row(`A${t + 3}`, ['2025 revenue', `=SUMIFS(Transactions!F:F,Transactions!A:A,">="&DATE(2025,1,1))`]);
  s.style(`B${t + 3}`, { fmt: '$#,##0' });
  s.width(0, 170).width(1, 120).width(2, 120);
  s.chart({ type: 'column', range: `A3:C${t - 1}`, title: 'Revenue and profit by region', headers: true, labels: true, legend: 'bottom', x: 760, y: 20, w: 520, h: 300 });
  return book(`Large dataset (${rows.toLocaleString('en-US')} rows)`, [s, d]);
}

export interface ExampleInfo {
  id: string;
  title: string;
  description: string;
  build: () => WorkbookJSON;
}

export const EXAMPLES: ExampleInfo[] = [
  { id: 'financial', title: 'Financial calculations', description: 'Loan amortization with named ranges, PMT/IPMT/PPMT, NPV, IRR, XNPV, XIRR and depreciation.', build: financialExample },
  { id: 'inventory', title: 'Inventory management', description: 'Stock list with dropdown validation, conditional formatting, filters, XLOOKUP and a cross-sheet summary.', build: inventoryExample },
  { id: 'sales', title: 'Sales dashboard (charts)', description: 'Line, column, pie and scatter charts over monthly regional sales and campaign data.', build: salesExample },
  { id: 'budget', title: 'Cross-sheet budget', description: 'Quarterly sheets rolled up into an annual sheet with cross-sheet references and INDIRECT.', build: budgetExample },
  { id: 'large', title: 'Large dataset (50,000 rows)', description: '400,000 populated cells with 150,000 formulas and SUMIFS summaries.', build: () => largeExample(50_000) },
];

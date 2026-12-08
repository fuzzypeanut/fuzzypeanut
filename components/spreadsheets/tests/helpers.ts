import { Workbook } from '../src/model/workbook';
import { parseInput } from '../src/engine/format';
import { parseA1 } from '../src/model/a1';
import type { Op, Cell } from '../src/model/types';
import type { Scalar } from '../src/engine/types';

/** Build a workbook from { 'Sheet1!A1': '=1+2', ... } (sheet defaults to the first). */
export function book(cells: Record<string, string | number | boolean>, sheets = ['Sheet1']): Workbook {
  const wb = Workbook.blank();
  const ops: Op[] = [];
  wb.apply([{ t: 'renameSheet', s: wb.sheets[0].id, name: sheets[0] }]);
  for (let i = 1; i < sheets.length; i++) {
    const s = wb.toJSON().sheets[0];
    wb.apply([{ t: 'addSheet', sheet: { ...s, id: 'sh' + i, name: sheets[i], cells: [] }, index: i }]);
  }
  for (const [addr, raw] of Object.entries(cells)) ops.push(cellOp(wb, addr, raw));
  wb.apply(ops);
  return wb;
}

export function cellOp(wb: Workbook, addr: string, raw: string | number | boolean | null): Op {
  const { sheetId, row, col } = loc(wb, addr);
  let cell: Cell | null;
  if (raw === null) cell = null;
  else if (typeof raw !== 'string') cell = { v: raw };
  else {
    const p = parseInput(raw);
    cell = p.formula !== undefined ? { f: p.formula } : { v: p.value as Cell['v'], ...(p.format ? { s: { fmt: p.format } } : {}) };
  }
  return { t: 'cell', s: sheetId, r: row, c: col, cell };
}

export function set(wb: Workbook, addr: string, raw: string | number | boolean | null) {
  wb.apply([cellOp(wb, addr, raw)]);
}

export function loc(wb: Workbook, addr: string) {
  let sheet = wb.sheets[0];
  let a = addr;
  const i = addr.lastIndexOf('!');
  if (i >= 0) {
    sheet = wb.sheetByName(addr.slice(0, i).replace(/^'|'$/g, ''))!;
    a = addr.slice(i + 1);
  }
  const r = parseA1(a)!;
  return { sheetId: sheet.id, row: r.r1, col: r.c1 };
}

export function val(wb: Workbook, addr: string): Scalar {
  const { sheetId, row, col } = loc(wb, addr);
  return wb.value(sheetId, row, col);
}

export function show(wb: Workbook, addr: string): string {
  const { sheetId, row, col } = loc(wb, addr);
  return wb.displayText(sheetId, row, col);
}

/** Value with errors rendered as their code, for compact assertions. */
export function v(wb: Workbook, addr: string): number | string | boolean | null {
  const x = val(wb, addr);
  if (x && typeof x === 'object') return x.code;
  return x;
}

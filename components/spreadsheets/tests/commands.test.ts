// Model-level editing commands (no browser needed).
import { describe, expect, it } from 'vitest';
import { fillOps, sortOps, copyData, pasteOps, mergeOps, findAll, replaceOps, removeDuplicatesOps, inputOps, adjustDecimals, selectionStats, parseTSV } from '../src/model/commands';
import { Workbook } from '../src/model/workbook';
import { MemoryCollaboration } from '../src/services/local';
import { chartData } from '../src/model/chartdata';
import { CondFormatter, isValid } from '../src/model/rules';
import { book, v, show, set } from './helpers';

const R = (r1: number, c1: number, r2 = r1, c2 = c1) => ({ r1, c1, r2, c2 });

describe('autofill', () => {
  it('extends linear series, dates, text with numbers, months and formulas', () => {
    const wb = book({ A1: 1, A2: 3, B1: '2024-01-31', C1: 'Item 9', D1: 'Jan', D2: 'Feb', E1: '=A1*2', F1: 7 });
    const s = wb.sheets[0];
    wb.apply(fillOps(wb, s.id, R(0, 0, 1, 0), R(0, 0, 4, 0)));
    expect([v(wb, 'A3'), v(wb, 'A4'), v(wb, 'A5')]).toEqual([5, 7, 9]);
    wb.apply(fillOps(wb, s.id, R(0, 1), R(0, 1, 2, 1)));
    expect(show(wb, 'B3')).toBe('2024-02-02');
    wb.apply(fillOps(wb, s.id, R(0, 2), R(0, 2, 2, 2)));
    expect([v(wb, 'C2'), v(wb, 'C3')]).toEqual(['Item 10', 'Item 11']);
    wb.apply(fillOps(wb, s.id, R(0, 3, 1, 3), R(0, 3, 3, 3)));
    expect([v(wb, 'D3'), v(wb, 'D4')]).toEqual(['Mar', 'Apr']);
    wb.apply(fillOps(wb, s.id, R(0, 4), R(0, 4, 3, 4)));
    expect(s.get(3, 4)!.f).toBe('A4*2');
    expect(v(wb, 'E4')).toBe(14);
    wb.apply(fillOps(wb, s.id, R(0, 5), R(0, 5, 2, 5)));
    expect([v(wb, 'F2'), v(wb, 'F3')]).toEqual([7, 7]);
  });

  it('fills to the left and upwards with a decreasing series', () => {
    const wb = book({ C1: 10, D1: 20 });
    wb.apply(fillOps(wb, wb.sheets[0].id, R(0, 2, 0, 3), R(0, 0, 0, 3)));
    expect([v(wb, 'A1'), v(wb, 'B1')]).toEqual([-10, 0]);
  });
});

describe('sort, merge, duplicates', () => {
  it('sorts rows with header, keeps blanks last and shifts row-relative formulas', () => {
    const wb = book({ A1: 'Name', B1: 'Score', C1: 'Double', A2: 'b', B2: 2, C2: '=B2*2', A3: 'c', B3: '', A4: 'a', B4: 9, C4: '=B4*2' });
    wb.apply(sortOps(wb, wb.sheets[0].id, R(0, 0, 3, 2), [{ col: 1, asc: false }], true));
    expect([v(wb, 'A2'), v(wb, 'A3'), v(wb, 'A4')]).toEqual(['a', 'b', 'c']);
    expect(wb.sheets[0].get(1, 2)!.f).toBe('B2*2');
    expect(v(wb, 'C2')).toBe(18);
  });

  it('merges keep only the top-left value', () => {
    const wb = book({ A1: 'keep', B1: 'drop' });
    wb.apply(mergeOps(wb, wb.sheets[0].id, [R(0, 0, 0, 1)], 'all'));
    expect(wb.sheets[0].meta.merges).toEqual([R(0, 0, 0, 1)]);
    expect(v(wb, 'B1')).toBe(null);
    wb.undo();
    expect(v(wb, 'B1')).toBe('drop');
  });

  it('removes duplicate rows', () => {
    const wb = book({ A1: 'x', A2: 'a', A3: 'A', A4: 'b', A5: 'a' });
    const { ops, removed } = removeDuplicatesOps(wb, wb.sheets[0].id, R(0, 0, 4, 0), true);
    wb.apply(ops);
    expect(removed).toBe(2);
    expect([v(wb, 'A2'), v(wb, 'A3'), v(wb, 'A4')]).toEqual(['a', 'b', null]);
  });
});

describe('clipboard model', () => {
  it('copies TSV with escaping and pastes formulas with relative adjustment', () => {
    const wb = book({ A1: 'a\tb', B1: '=A2+1', A2: 1 });
    const clip = copyData(wb, wb.sheets[0].id, R(0, 0, 1, 1));
    expect(clip.text).toBe('"a\tb"\t2\n1\t');
    expect(parseTSV(clip.text)).toEqual([['a\tb', '2'], ['1', '']]);
    wb.apply(pasteOps(wb, wb.sheets[0].id, R(4, 3), clip));
    expect(wb.sheets[0].get(4, 4)!.f).toBe('D6+1');
  });

  it('paste values only drops formulas', () => {
    const wb = book({ A1: 2, B1: '=A1*5' });
    const clip = copyData(wb, wb.sheets[0].id, R(0, 1));
    wb.apply(pasteOps(wb, wb.sheets[0].id, R(3, 3), clip, 'values'));
    expect(wb.sheets[0].get(3, 3)!.f).toBeUndefined();
    expect(v(wb, 'D4')).toBe(10);
  });
});

describe('find and replace, formats, stats', () => {
  it('finds case-insensitively and replaces within formulas when asked', () => {
    const wb = book({ A1: 'Apple', A2: 'pineapple', A3: '=UPPER("apple")' });
    const o = { matchCase: false, entireCell: false, regex: false, formulas: false, allSheets: false };
    expect(findAll(wb, 'apple', o, wb.sheets[0].id).length).toBe(3);
    expect(findAll(wb, 'apple', { ...o, matchCase: true }, wb.sheets[0].id).length).toBe(1);
    wb.apply(replaceOps(wb, findAll(wb, 'apple', { ...o, formulas: true }, wb.sheets[0].id), 'apple', 'pear', { ...o, formulas: true }));
    expect(v(wb, 'A1')).toBe('pear');
    expect(v(wb, 'A2')).toBe('pinepear');
    expect(v(wb, 'A3')).toBe('PEAR');
  });

  it('typing keeps an explicit format and decimals adjust', () => {
    const wb = book({});
    const s = wb.sheets[0];
    wb.apply([{ t: 'cell', s: s.id, r: 0, c: 0, cell: { s: { fmt: '0.00' } } }]);
    wb.apply(inputOps(wb, s.id, 0, 0, '3.14159'));
    expect(show(wb, 'A1')).toBe('3.14');
    expect(adjustDecimals('0.00', 1, 0)).toBe('0.000');
    expect(adjustDecimals('$#,##0.00', -2, 0)).toBe('$#,##0');
    expect(adjustDecimals(undefined, 1, 2.5)).toBe('0.00');
  });

  it('selection statistics', () => {
    const wb = book({ A1: 1, A2: 2, A3: 'x', A4: '=A1+A2' });
    const st = selectionStats(wb, wb.sheets[0].id, [R(0, 0, 9, 0)])!;
    expect(st).toMatchObject({ sum: 6, count: 4, numbers: 3, min: 1, max: 3, avg: 2 });
  });
});

describe('rules and charts', () => {
  it('conditional formatting by value, formula and colour scale', () => {
    const wb = book({ A1: 5, A2: 50, B1: 1, B2: 2 });
    const s = wb.sheets[0];
    wb.apply([{ t: 'meta', s: s.id, key: 'condFormats', value: [
      { id: 'a', ranges: [R(0, 0, 1, 0)], type: 'gt', values: ['10'], style: { fill: '#ff0000' } },
      { id: 'b', ranges: [R(0, 1, 1, 1)], type: 'formula', values: ['$A1>10'], style: { bold: true } },
    ] }]);
    const cf = new CondFormatter(wb);
    expect(cf.styleFor(s, 0, 0)).toBeNull();
    expect(cf.styleFor(s, 1, 0)).toEqual({ fill: '#ff0000' });
    expect(cf.styleFor(s, 0, 1)).toBeNull();
    expect(cf.styleFor(s, 1, 1)).toEqual({ bold: true });
  });

  it('validation rules', () => {
    const wb = book({ A1: 'Red', B1: 5 });
    const s = wb.sheets[0];
    const list = { id: 'l', ranges: [R(0, 0)], type: 'list' as const, values: ['Red', 'Blue'], strict: true };
    expect(isValid(wb, s, list, 0, 0, 'red', 'red')).toBe(true);
    expect(isValid(wb, s, list, 0, 0, 'Green', 'Green')).toBe(false);
    const num = { id: 'n', ranges: [R(0, 1)], type: 'number' as const, op: 'between' as const, values: ['1', '10'], strict: true };
    expect(isValid(wb, s, num, 0, 1, 5, '5')).toBe(true);
    expect(isValid(wb, s, num, 0, 1, 11, '11')).toBe(false);
    const f = { id: 'f', ranges: [R(0, 1)], type: 'formula' as const, values: ['B1<10'], strict: true };
    expect(isValid(wb, s, f, 0, 1, 5, '5')).toBe(true);
  });

  it('chart data from a range with headers and labels', () => {
    const wb = book({ A1: 'Month', B1: 'North', C1: 'South', A2: 'Jan', B2: 1, C2: 2, A3: 'Feb', B3: 3, C3: 'n/a' });
    const d = chartData(wb, wb.sheets[0].id, { id: 'c', type: 'column', range: 'A1:C3', title: '', headers: true, labels: true, legend: 'bottom', x: 0, y: 0, w: 1, h: 1 });
    expect(d.categories).toEqual(['Jan', 'Feb']);
    expect(d.series).toEqual([{ name: 'North', values: [1, 3] }, { name: 'South', values: [2, null] }]);
  });
});

describe('collaboration adapter', () => {
  it('replays ops between two workbooks joined to the same document', () => {
    const hub = new MemoryCollaboration();
    const a = Workbook.blank();
    const b = Workbook.fromJSON(a.toJSON());
    const sa = hub.join('doc', { id: 'a', name: 'A' }, { onOps: (ops) => a.applyRemote(ops) });
    const sb = hub.join('doc', { id: 'b', name: 'B' }, { onOps: (ops) => b.applyRemote(ops) });
    a.onChange((e) => e.local && e.ops.length && sa.send(e.ops));
    b.onChange((e) => e.local && e.ops.length && sb.send(e.ops));
    set(a, 'A1', 4);
    set(b, 'A2', '=A1*3');
    expect(v(a, 'A2')).toBe(12);
    expect(v(b, 'A1')).toBe(4);
    a.undo();
    expect(v(b, 'A1')).toBe(null);
    expect(v(b, 'A2')).toBe(0);
    expect(b.undoStack.length).toBe(1); // remote ops are not in the local undo history
  });
});

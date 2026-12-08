import {expect,test} from 'vitest';
import {book,set,v} from './helpers';

function formula(f:string) { return v(book({A1:f}),'A1'); }

test('amortization, principal split and zero-rate payments', () => {
  expect(formula('=PMT(0.06/12,360,200000)')).toBeCloseTo(-1199.1010503055,8);
  expect(formula('=IPMT(0.06/12,1,360,200000)')).toBe(-1000);
  expect(formula('=PPMT(0.06/12,1,360,200000)')).toBeCloseTo(-199.1010503055,8);
  expect(formula('=PMT(0,4,1000)')).toBe(-250);
  expect(formula('=PMT(0.05,0,1000)')).toBe('#NUM!');
});
test('periodic cash flow starts one period after valuation', () => {
  const wb=book({A1:-100,A2:110,B1:'=NPV(0.1,A2)+A1',B2:'=IRR(A1:A2)'});
  expect(v(wb,'B1')).toBeCloseTo(0,10);
  expect(v(wb,'B2')).toBeCloseTo(0.1,10);
});
test('leap day and end-of-month plus half-away decimal rounding', () => {
  expect(formula('=DAY(DATE(2024,2,29))')).toBe(29);
  expect(formula('=DAY(EDATE(DATE(2024,1,31),1))')).toBe(29);
  expect(formula('=ROUND(-1.005,2)')).toBe(-1.01);
  expect(formula('=ROUND(1.005,2)')).toBe(1.01);
});
test('cross-sheet incremental update and error repair', () => {
  const wb=book({'Input!A1':3,'Report!B2':'=Input!$A$1+1','Report!B3':'=B2*2'},['Input','Report']);
  expect(v(wb,'Report!B3')).toBe(8);
  set(wb,'Input!A1','=1/0');
  expect(v(wb,'Report!B3')).toBe('#DIV/0!');
  set(wb,'Input!A1',7);
  expect(v(wb,'Report!B3')).toBe(16);
  set(wb,'Report!B2','=B3');
  expect(v(wb,'Report!B3')).toBe('#REF!');
  set(wb,'Report!B2','=Input!$A$1');
  expect(v(wb,'Report!B3')).toBe(14);
});
test('unsupported and malformed inputs visibly error', () => {
  expect(formula('=NOT_A_FUNCTION(1)')).toBe('#NAME?');
  expect(formula('=SUM(')).toBe('#ERROR!');
  expect(formula('=1/0')).toBe('#DIV/0!');
});
test('irregular annual flow values and rates', () => {
  const wb=book({A1:-100,A2:110,B1:'=DATE(2023,1,1)',B2:'=DATE(2024,1,1)',
    C1:'=XNPV(0.1,A1:A2,B1:B2)',C2:'=XIRR(A1:A2,B1:B2)'});
  expect(v(wb,'C1')).toBeCloseTo(0,10);
  expect(v(wb,'C2')).toBeCloseTo(0.1,10);
});
test('XIRR rejects a cash flow preceding the initial date', () => {
  const wb=book({A1:-100,A2:110,B1:'=DATE(2024,1,1)',B2:'=DATE(2023,1,1)',C1:'=XIRR(A1:A2,B1:B2)'});
  expect(v(wb,'C1')).toBe('#NUM!');
});
test('XNPV rejects a cash flow preceding the initial date', () => {
  const wb=book({A1:-100,A2:110,B1:'=DATE(2024,1,1)',B2:'=DATE(2023,1,1)',C1:'=XNPV(0.1,A1:A2,B1:B2)'});
  expect(v(wb,'C1')).toBe('#NUM!');
});
test('directional rounding preserves sufficiently small nonzero remainders', () => {
  expect.soft(formula('=ROUNDUP(1.0000000001,0)')).toBe(2);
  expect.soft(formula('=ROUNDDOWN(1.9999999999,0)')).toBe(1);
  expect.soft(formula('=TRUNC(-1.9999999999,0)')).toBe(-1);
});
test('Excel exponent associativity', () => {
  expect(formula('=2^3^2')).toBe(64);
});

test('a supported spill dependency chain reaches its final cell on first load', () => {
  const cells: Record<string,string>={A1:'=SEQUENCE(2,1,1)'};
  for (let i=1;i<16;i++) {
    const previous=String.fromCharCode(65+i-1), next=String.fromCharCode(65+i);
    cells[next+'1']='=SEQUENCE(2,1,'+previous+'2)';
  }
  const wb=book(cells);
  expect(v(wb,'P2')).toBe(17);
});

test('dynamic references recalculate when a target changes', () => {
  const wb=book({A1:12,B1:'A1',C1:'=INDIRECT(B1)',C2:'=C1*2'});
  expect(v(wb,'C2')).toBe(24);
  set(wb,'A1',7);
  expect(v(wb,'C2')).toBe(14);
});

test('large blank ranges preserve the declared rectangle', () => {
  const wb=book({A1:42,B1:'=COUNTBLANK(A:A)'});
  expect(v(wb,'B1')).toBe(1_048_575);
});

test('oversized array broadcasting reports a formula error', () => {
  expect(formula('=SEQUENCE(1100)+SEQUENCE(1,1100)')).toBe('#NUM!');
});

// Calculation correctness fixtures. Expected values come from documented
// spreadsheet behaviour (function reference examples), not from this engine.
import { describe, expect, it } from 'vitest';
import { book, set, v, val, show, loc } from './helpers';

const DATA: Record<string, string | number | boolean> = {
  A1: 10, A2: 20, A3: 30, A4: 40, A5: 50,
  B1: 'apple', B2: 'banana', B3: 'cherry', B4: 'apple', B5: 'date',
  C1: 1.5, C2: 2.5, C3: -3, C4: 0, C5: 4,
  D1: true, D2: false,
  E1: '2024-01-15', E2: '2024-03-31',
  F1: 'x',
};

type Fixture = [string, number | string | boolean | null];

const FIXTURES: Record<string, Fixture[]> = {
  arithmetic: [
    ['=1+2*3', 7], ['=(1+2)*3', 9], ['=-2^2', 4], ['=2^3^2', 64], ['=10/4', 2.5], ['=1/0', '#DIV/0!'],
    ['=5%', 0.05], ['="a"&"b"&1', 'ab1'], ['=0.1+0.2=0.3', true], ['=0.1+0.2', 0.3], ['="A"="a"', true],
    ['=2<"a"', true], ['=TRUE+1', 2], ['="3"+4', 7], ['="x"+1', '#VALUE!'], ['=A1*C1', 15], ['=F2+1', 1],
    ['=$A$1+A$2+$A3', 60], ['=1/3*3', 1],
  ],
  math: [
    ['=SUM(A1:A5)', 150], ['=SUM(A1:A5,5,TRUE)', 156], ['=SUM(B1:B5)', 0], ['=SUM(A:A)', 150],
    ['=PRODUCT(A1:A2)', 200], ['=SUMPRODUCT(A1:A3,C1:C3)', -25], ['=SUMSQ(3,4)', 25],
    ['=ROUND(2.675,2)', 2.68], ['=ROUND(-2.5,0)', -3], ['=ROUND(1234.5,-2)', 1200], ['=ROUNDUP(3.14159,2)', 3.15],
    ['=ROUNDDOWN(-3.14159,1)', -3.1], ['=MOD(-3,2)', 1], ['=MOD(3,-2)', -1], ['=MOD(5,0)', '#DIV/0!'],
    ['=INT(-2.5)', -3], ['=TRUNC(-2.5)', -2], ['=POWER(2,10)', 1024], ['=SQRT(-1)', '#NUM!'], ['=ABS(-4)', 4],
    ['=CEILING(2.1,0.5)', 2.5], ['=FLOOR(2.9,1)', 2], ['=MROUND(10,3)', 9], ['=FACT(5)', 120], ['=COMBIN(8,2)', 28],
    ['=GCD(24,36)', 12], ['=LCM(4,6)', 12], ['=QUOTIENT(7,2)', 3], ['=EVEN(1.5)', 2], ['=ODD(2)', 3],
    ['=LOG(100)', 2], ['=LN(EXP(1))', 1], ['=SIGN(-3)', -1], ['=SUBTOTAL(9,A1:A5)', 150],
  ],
  statistical: [
    ['=AVERAGE(A1:A5)', 30], ['=AVERAGE(F2:F3)', '#DIV/0!'], ['=COUNT(A1:C5)', 10], ['=COUNT(1,"2","x")', 2],
    ['=COUNTA(A1:B5)', 10], ['=COUNTBLANK(F1:F3)', 2], ['=COUNTIF(B1:B5,"apple")', 2], ['=COUNTIF(A1:A5,">25")', 3],
    ['=COUNTIF(B1:B5,"a*")', 2], ['=COUNTIF(B1:B5,"<>apple")', 3], ['=COUNTIF(A1:A5,30)', 1],
    ['=SUMIF(A1:A5,">=30")', 120], ['=SUMIF(B1:B5,"apple",A1:A5)', 50], ['=SUMIFS(A1:A5,B1:B5,"apple",A1:A5,">15")', 40],
    ['=COUNTIFS(B1:B5,"apple",A1:A5,"<15")', 1], ['=AVERAGEIF(B1:B5,"apple",A1:A5)', 25],
    ['=AVERAGEIFS(A1:A5,A1:A5,">10",A1:A5,"<50")', 30], ['=MAXIFS(A1:A5,B1:B5,"apple")', 40], ['=MINIFS(A1:A5,B1:B5,"apple")', 10],
    ['=MAX(A1:A5,C1:C5)', 50], ['=MIN(C1:C5)', -3], ['=MAX(F1:F3)', 0], ['=MEDIAN(1,3,2,4)', 2.5], ['=MODE(1,2,2,3)', 2],
    ['=STDEV(A1:A5)', 15.811388300841896], ['=STDEVP(A1:A5)', 14.142135623730951], ['=VAR(A1:A5)', 250], ['=VAR.P(A1:A5)', 200],
    ['=LARGE(A1:A5,2)', 40], ['=SMALL(A1:A5,2)', 20], ['=SMALL(A1:A5,9)', '#NUM!'], ['=RANK(30,A1:A5)', 3], ['=RANK(30,A1:A5,1)', 3],
    ['=PERCENTILE(A1:A5,0.25)', 20], ['=QUARTILE(A1:A5,3)', 40], ['=CORREL(A1:A5,A1:A5)', 1], ['=AVERAGEA(D1:D2)', 0.5],
  ],
  logical: [
    ['=IF(A1>5,"big","small")', 'big'], ['=IF(FALSE,1)', false], ['=IF(A1,,2)', 0], ['=IFERROR(1/0,"oops")', 'oops'],
    ['=IFERROR(5,"oops")', 5], ['=IFNA(NA(),"na")', 'na'], ['=IFNA(1/0,"na")', '#DIV/0!'], ['=IFS(A1>100,"a",A1>5,"b")', 'b'],
    ['=IFS(A1>100,"a")', '#N/A'], ['=AND(TRUE,1)', true], ['=OR(FALSE,0)', false], ['=NOT(TRUE)', false],
    ['=XOR(TRUE,TRUE)', false], ['=AND(D1:D2)', false], ['=SWITCH(2,1,"one",2,"two","other")', 'two'],
    ['=SWITCH(9,1,"one","other")', 'other'], ['=IF("x",1,2)', '#VALUE!'],
  ],
  text: [
    ['=LEN("hello")', 5], ['=LEFT("hello",2)', 'he'], ['=LEFT("hello")', 'h'], ['=RIGHT("hello",3)', 'llo'], ['=MID("hello",2,3)', 'ell'],
    ['=UPPER("abc")', 'ABC'], ['=LOWER("ABC")', 'abc'], ['=PROPER("hello wORLD")', 'Hello World'], ['=TRIM("  a   b  ")', 'a b'],
    ['=SUBSTITUTE("a-b-c","-","+")', 'a+b+c'], ['=SUBSTITUTE("a-b-c","-","+",2)', 'a-b+c'], ['=REPLACE("abcdef",2,3,"X")', 'aXef'],
    ['=FIND("l","hello")', 3], ['=SEARCH("L","hello")', 3], ['=FIND("L","hello")', '#VALUE!'], ['=SEARCH("h?l","ahello")', 2],
    ['=TEXT(1234.567,"#,##0.00")', '1,234.57'], ['=TEXT(0.256,"0.0%")', '25.6%'], ['=TEXT(DATE(2024,1,15),"yyyy-mm-dd")', '2024-01-15'],
    ['=TEXT(DATE(2024,1,15),"mmm d, yyyy")', 'Jan 15, 2024'], ['=TEXT(DATE(2024,1,15),"dddd")', 'Monday'],
    ['=TEXT(0.5,"h:mm AM/PM")', '12:00 PM'], ['=TEXT(-1234.5,"$#,##0.00")', '-$1,234.50'], ['=TEXT(5,"000")', '005'],
    ['=VALUE("1,234.5")', 1234.5], ['=VALUE("12%")', 0.12], ['=VALUE("abc")', '#VALUE!'], ['=CONCATENATE("a",1,TRUE)', 'a1TRUE'],
    ['=CONCAT(B1:B2)', 'applebanana'], ['=TEXTJOIN(",",TRUE,B1:B3)', 'apple,banana,cherry'], ['=REPT("ab",3)', 'ababab'],
    ['=EXACT("a","A")', false], ['=CHAR(65)', 'A'], ['=CODE("A")', 65], ['=1/3&""', '0.333333333333333'], ['=T(5)', ''],
  ],
  lookup: [
    ['=VLOOKUP("cherry",B1:C5,2,FALSE)', -3], ['=VLOOKUP(25,A1:C5,3)', 2.5], ['=VLOOKUP(25,A1:C5,3,TRUE)', 2.5],
    ['=VLOOKUP("zzz",B1:C5,2,FALSE)', '#N/A'], ['=VLOOKUP(10,A1:B5,3,FALSE)', '#REF!'], ['=VLOOKUP("CHERRY",B1:C5,2,0)', -3],
    ['=VLOOKUP("ch*",B1:C5,2,FALSE)', -3], ['=VLOOKUP(5,A1:C5,2)', '#N/A'], ['=HLOOKUP("b",{"a","b";1,2},2,FALSE)', 2],
    ['=XLOOKUP("date",B1:B5,A1:A5)', 50], ['=XLOOKUP("nope",B1:B5,A1:A5,"none")', 'none'], ['=XLOOKUP("nope",B1:B5,A1:A5)', '#N/A'],
    ['=XLOOKUP(35,A1:A5,B1:B5,,-1)', 'cherry'], ['=XLOOKUP(35,A1:A5,B1:B5,,1)', 'apple'], ['=XLOOKUP("apple",B1:B5,A1:A5,,0,-1)', 40],
    ['=XLOOKUP("b*",B1:B5,A1:A5,,2)', 20], ['=INDEX(A1:C5,2,3)', 2.5], ['=INDEX(A1:A5,4)', 40], ['=INDEX(A1:C1,3)', 1.5],
    ['=INDEX(A1:C5,9,1)', '#REF!'], ['=MATCH(30,A1:A5,0)', 3], ['=MATCH(35,A1:A5)', 3], ['=MATCH("b*",B1:B5,0)', 2],
    ['=MATCH(5,A1:A5,0)', '#N/A'], ['=MATCH(35,{50,40,30,20},-1)', 2], ['=INDEX(B1:B5,MATCH(40,A1:A5,0))', 'apple'],
    ['=CHOOSE(2,"a","b","c")', 'b'], ['=CHOOSE(5,"a")', '#VALUE!'], ['=ROWS(A1:C5)', 5], ['=COLUMNS(A1:C5)', 3], ['=ROW(C7)', 7],
    ['=COLUMN(C7)', 3], ['=SUM(INDIRECT("A1:A3"))', 60], ['=INDIRECT("B"&2)', 'banana'], ['=SUM(OFFSET(A1,1,0,2,1))', 50],
    ['=ADDRESS(2,3)', '$C$2'], ['=ADDRESS(2,3,4)', 'C2'], ['=LOOKUP(25,A1:A5,B1:B5)', 'banana'], ['=XMATCH(40,A1:A5)', 4],
    ['=SUM(A1:INDEX(A1:A5,3))', 60],
  ],
  dates: [
    ['=DATE(2024,1,1)', 45292], ['=DATE(2024,2,30)', 45352], ['=DATE(2024,13,1)', 45658], ['=YEAR(E1)', 2024], ['=MONTH(E1)', 1],
    ['=DAY(E1)', 15], ['=E2-E1', 76], ['=E1+1', 45307], ['=EDATE(DATE(2024,1,31),1)', 45351], ['=EOMONTH(DATE(2024,1,15),0)', 45322],
    ['=EOMONTH(DATE(2024,1,15),-1)', 45291], ['=WEEKDAY(DATE(2024,1,15))', 2], ['=WEEKDAY(DATE(2024,1,15),2)', 1],
    ['=DATEDIF(DATE(2020,1,15),DATE(2024,1,14),"Y")', 3], ['=DATEDIF(DATE(2024,1,31),DATE(2024,3,1),"M")', 1],
    ['=DATEDIF(DATE(2024,1,1),DATE(2024,3,1),"D")', 60], ['=NETWORKDAYS(DATE(2024,1,1),DATE(2024,1,31))', 23],
    ['=WORKDAY(DATE(2024,1,5),1)', 45299], ['=DAYS(DATE(2024,3,1),DATE(2024,2,1))', 29], ['=TIME(12,30,0)', 0.5208333333333334],
    ['=HOUR(0.75)', 18], ['=MINUTE(TIME(1,45,0))', 45], ['=YEARFRAC(DATE(2024,1,1),DATE(2024,7,1))', 0.5],
    ['=YEARFRAC(DATE(2023,1,1),DATE(2023,7,2),3)', 182 / 365], ['=DATEVALUE("2024-01-15")', 45306],
    ['=TIMEVALUE("6:00 PM")', 0.75], ['=WEEKNUM(DATE(2024,1,15))', 3], ['=DATE(2024,1,1)>E1', false],
  ],
  financial: [
    ['=PMT(0.05/12,360,200000)', -1073.6432460242797], ['=FV(0.005,10,-200,-500,1)', 2581.4033740601],
    ['=PV(0.08/12,12*20,500,,0)', -59777.14585118638], ['=NPER(0.01,-100,-1000,10000,1)', 59.67386567429457],
    ['=NPER(0.01,-100,-1000,10000)', 60.08212285376166], ['=RATE(48,-200,8000)', 0.007701472488246008],
    ['=IPMT(0.1/12,1,36,8000)', -66.66666666666667], ['=IPMT(0.1,3,3,8000)', -292.4471299093658],
    ['=PPMT(0.1/12,1,24,2000)', -75.62318600836664], ['=NPV(0.1,-10000,3000,4200,6800)', 1188.4434123352207],
    ['=IRR({-70000,12000,15000,18000,21000})', -0.021244848273410923], ['=IRR({-70000,12000,15000,18000,21000,26000})', 0.08663094803653171],
    ['=XNPV(0.09,{-10000,2750,4250,3250,2750},{39448,39508,39751,39859,39904})', 2086.647602031535],
    ['=XIRR({-10000,2750,4250,3250,2750},{39448,39508,39751,39859,39904})', 0.3733625335188315],
    ['=SLN(30000,7500,10)', 2250], ['=SYD(30000,7500,10,1)', 4090.909090909091], ['=DDB(2400,300,10,1)', 480],
    ['=DDB(2400,300,10,2)', 384], ['=EFFECT(0.0525,4)', 0.05354266737075841], ['=NOMINAL(0.053543,4)', 0.05250031648783407],
    ['=PMT(0,12,1200)', -100], ['=IRR({1,2,3})', '#NUM!'],
  ],
  info: [
    ['=ISBLANK(F3)', true], ['=ISBLANK(F1)', false], ['=ISNUMBER(A1)', true], ['=ISTEXT(B1)', true], ['=ISLOGICAL(D1)', true],
    ['=ISERROR(1/0)', true], ['=ISERR(NA())', false], ['=ISNA(NA())', true], ['=ISEVEN(4)', true], ['=ISODD(4)', false],
    ['=ISFORMULA(A1)', false], ['=TYPE("a")', 2], ['=N(TRUE)', 1], ['=ERROR.TYPE(1/0)', 2],
  ],
  errors: [
    ['=FOO(1)', '#NAME?'], ['=SUM(', '#ERROR!'], ['=undefinedname', '#NAME?'], ['=Nowhere!A1', '#REF!'], ['=1+', '#ERROR!'],
    ['=SUM(1/0,2)', '#DIV/0!'], ['=#N/A', '#N/A'], ['=LEFT()', '#N/A'], ['=VLOOKUP(1,A1:A2)', '#N/A'], ['=A1:A2+"x"', '#VALUE!'],
  ],
};

describe('formula fixtures', () => {
  for (const [group, list] of Object.entries(FIXTURES)) {
    describe(group, () => {
      const wb = book(DATA);
      list.forEach(([formula, expected], i) => {
        it(`${formula} → ${String(expected)}`, () => {
          const addr = `Z${i + 1}`;
          set(wb, addr, formula);
          const got = v(wb, addr);
          if (typeof expected === 'number' && typeof got === 'number') expect(got).toBeCloseTo(expected, 6);
          else expect(got).toBe(expected);
        });
      });
    });
  }
});

describe('references and recalculation', () => {
  it('recalculates dependents incrementally', () => {
    const wb = book({ A1: 1, A2: '=A1*2', A3: '=A2+A1', A4: '=SUM(A1:A3)' });
    expect(v(wb, 'A4')).toBe(6);
    set(wb, 'A1', 10);
    expect(v(wb, 'A2')).toBe(20);
    expect(v(wb, 'A3')).toBe(30);
    expect(v(wb, 'A4')).toBe(60);
  });

  it('handles cross-sheet references and sheet renames', () => {
    const wb = book({ 'Data!A1': 5, 'Data!A2': 7, 'Summary!A1': '=SUM(Data!A1:A2)', "Summary!A2": "='Data'!A1*2" }, ['Summary', 'Data']);
    expect(v(wb, 'Summary!A1')).toBe(12);
    expect(v(wb, 'Summary!A2')).toBe(10);
    set(wb, 'Data!A2', 100);
    expect(v(wb, 'Summary!A1')).toBe(105);
    const data = wb.sheetByName('Data')!;
    wb.apply([{ t: 'renameSheet', s: data.id, name: 'Raw Data' }]);
    expect(wb.sheetByName('Summary')!.get(0, 0)!.f).toBe("SUM('Raw Data'!A1:A2)");
    expect(v(wb, 'Summary!A1')).toBe(105);
  });

  it('detects circular references and lets IFERROR handle them downstream', () => {
    const wb = book({ A1: '=B1', B1: '=A1', C1: '=C1+1', D1: '=IFERROR(A1,0)', E1: '=A1+1' });
    expect(v(wb, 'A1')).toBe('#REF!');
    expect(v(wb, 'B1')).toBe('#REF!');
    expect(v(wb, 'C1')).toBe('#REF!');
    expect(v(wb, 'D1')).toBe(0);
    expect(v(wb, 'E1')).toBe('#REF!');
    set(wb, 'B1', 3);
    expect(v(wb, 'A1')).toBe(3);
    expect(v(wb, 'E1')).toBe(4);
  });

  it('long dependency chains do not overflow the stack', () => {
    const cells: Record<string, string | number> = { A1: 1 };
    for (let i = 2; i <= 20000; i++) cells[`A${i}`] = `=A${i - 1}+1`;
    const wb = book(cells);
    expect(v(wb, 'A20000')).toBe(20000);
    set(wb, 'A1', 2);
    expect(v(wb, 'A20000')).toBe(20001);
  });

  it('spills dynamic arrays and reports blocked spills', () => {
    const wb = book({ A1: 10, A2: 20, A3: 30, A4: 40, A5: 50, H1: '=SEQUENCE(3)', I1: '=SUM(H1:H3)', J1: '=FILTER(A1:A5,A1:A5>25)' });
    expect([v(wb, 'H1'), v(wb, 'H2'), v(wb, 'H3')]).toEqual([1, 2, 3]);
    expect(v(wb, 'I1')).toBe(6);
    expect([v(wb, 'J1'), v(wb, 'J2'), v(wb, 'J3')]).toEqual([30, 40, 50]);
    set(wb, 'H2', 'block');
    expect(v(wb, 'H1')).toBe('#SPILL!');
    set(wb, 'H2', null);
    expect(v(wb, 'H2')).toBe(2);
    expect(v(wb, 'I1')).toBe(6);
    set(wb, 'K1', '=A1:A3*2');
    expect([v(wb, 'K1'), v(wb, 'K2'), v(wb, 'K3')]).toEqual([20, 40, 60]);
    set(wb, 'L1', '=SUM(A1:A5*2)');
    expect(v(wb, 'L1')).toBe(300);
    set(wb, 'L2', '=SUM((A1:A5>20)*1)');
    expect(v(wb, 'L2')).toBe(3);
    set(wb, 'M1', '=SORT({3;1;2})');
    expect([v(wb, 'M1'), v(wb, 'M2'), v(wb, 'M3')]).toEqual([1, 2, 3]);
    set(wb, 'N1', '=UNIQUE({"a";"b";"A";"c"})');
    expect([v(wb, 'N1'), v(wb, 'N2'), v(wb, 'N3'), v(wb, 'N4')]).toEqual(['a', 'b', 'c', null]);
  });

  it('volatile functions recalculate', () => {
    const wb = book({ A1: '=NOW()', B1: '=TODAY()' });
    wb.engine.clock = () => new Date(2024, 0, 15, 12, 0, 0);
    wb.engine.recalcVolatile();
    expect(v(wb, 'B1')).toBe(45306);
    expect(v(wb, 'A1')).toBeCloseTo(45306.5, 6);
    expect(show(wb, 'B1')).toBe('1/15/2024');
  });

  it('named ranges resolve and update', () => {
    const wb = book({ A1: 1, A2: 2, A3: 3, B1: '=SUM(Sales)' });
    const s = wb.sheets[0];
    wb.apply([{ t: 'name', name: 'Sales', def: { name: 'Sales', sheetId: s.id, rect: { r1: 0, c1: 0, r2: 2, c2: 0 } } }]);
    expect(v(wb, 'B1')).toBe(6);
    set(wb, 'A2', 20);
    expect(v(wb, 'B1')).toBe(24);
  });
});

describe('structural edits', () => {
  it('inserting rows shifts references and ranges expand', () => {
    const wb = book({ A1: 1, A2: 2, A3: 3, B1: '=SUM(A1:A3)', B2: '=A3', C1: '=$A$2*10' });
    const s = wb.sheets[0];
    wb.apply([{ t: 'insert', s: s.id, axis: 'row', i: 1, n: 2 }]);
    expect(s.get(0, 1)!.f).toBe('SUM(A1:A5)');
    expect(s.get(3, 1)!.f).toBe('A5');
    expect(s.get(0, 2)!.f).toBe('$A$4*10');
    expect(v(wb, 'B1')).toBe(6);
    expect(v(wb, 'C1')).toBe(20);
    wb.undo();
    expect(s.get(0, 1)!.f).toBe('SUM(A1:A3)');
    expect(v(wb, 'B2')).toBe(3);
  });

  it('deleting rows produces #REF! for deleted references and undo restores them', () => {
    const wb = book({ A1: 1, A2: 2, A3: 3, B1: '=A2*2', B2: '=SUM(A1:A3)' });
    const s = wb.sheets[0];
    wb.apply([{ t: 'delete', s: s.id, axis: 'row', i: 1, n: 1 }]);
    expect(s.get(0, 1)!.f).toBe('#REF!*2');
    expect(v(wb, 'B1')).toBe('#REF!');
    expect(s.get(1, 1)).toBeUndefined();
    wb.undo();
    expect(s.get(0, 1)!.f).toBe('A2*2');
    expect(v(wb, 'B1')).toBe(4);
    expect(v(wb, 'B2')).toBe(6);
    wb.redo();
    expect(s.get(0, 1)!.f).toBe('#REF!*2');
  });

  it('column insert/delete adjusts cross-sheet references', () => {
    const wb = book({ 'Data!A1': 1, 'Data!B1': 2, 'Data!C1': 3, 'Calc!A1': '=Data!C1+SUM(Data!A1:C1)' }, ['Calc', 'Data']);
    const data = wb.sheetByName('Data')!;
    wb.apply([{ t: 'delete', s: data.id, axis: 'col', i: 0, n: 1 }]);
    expect(wb.sheetByName('Calc')!.get(0, 0)!.f).toBe('Data!B1+SUM(Data!A1:B1)');
    expect(v(wb, 'Calc!A1')).toBe(8);
  });

  it('removing a sheet makes references #REF! and undo restores', () => {
    const wb = book({ 'Data!A1': 4, 'Calc!A1': '=Data!A1' }, ['Calc', 'Data']);
    const data = wb.sheetByName('Data')!;
    wb.apply([{ t: 'removeSheet', s: data.id }]);
    expect(v(wb, 'Calc!A1')).toBe('#REF!');
    wb.undo();
    expect(v(wb, 'Calc!A1')).toBe(4);
  });
});

describe('undo/redo', () => {
  it('restores cell values through multiple steps', () => {
    const wb = book({ A1: 1, B1: '=A1+1' });
    set(wb, 'A1', 5);
    set(wb, 'A1', 9);
    expect(v(wb, 'B1')).toBe(10);
    wb.undo();
    expect(v(wb, 'B1')).toBe(6);
    wb.undo();
    expect(v(wb, 'B1')).toBe(2);
    wb.redo();
    expect(v(wb, 'B1')).toBe(6);
    const { sheetId } = loc(wb, 'A1');
    expect(val(wb, 'A1')).toBe(5);
    expect(sheetId).toBeTruthy();
  });
});

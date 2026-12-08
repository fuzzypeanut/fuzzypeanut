// Text, logical and information functions.
import { formatValue, textToNumber } from '../format';
import {
  def, alias, err, isError, toBool, toMatrix, toNumber, toScalar, toText, flatten, wildcardToRegExp, FormulaError,
  RefValue, type LazyImpl, type Scalar, type Value, type Matrix, type FnCtx,
} from './registry';

const T = 'Text';
const L = 'Logical';
const I = 'Info';

type ScalarFn = (a: Scalar[]) => Scalar;
function sfn(cat: string, name: string, syntax: string, desc: string, min: number, max: number, fn: ScalarFn) {
  def(cat, name, syntax, desc, min, max, 'scalar', (args) => fn(args as Scalar[]));
}

/** Read argument i as text, propagating errors. */
function s(a: Scalar[], i: number, d = ''): string | FormulaError {
  return a[i] === undefined ? d : toText(a[i]);
}
function n(a: Scalar[], i: number, d?: number): number | FormulaError {
  if (a[i] === undefined || (a[i] === null && d !== undefined)) return d ?? 0;
  return toNumber(a[i]);
}

// ---------------------------------------------------------------- text

def(T, 'CONCATENATE', 'CONCATENATE(text1, [text2, ...])', 'Joins text values.', 1, Infinity, 'raw', (args, ctx) => {
  let out = '';
  for (const v of flatten(args, ctx)) {
    const t = toText(v);
    if (isError(t)) return t;
    out += t;
  }
  return out;
});
alias('CONCAT', 'CONCATENATE');

def(T, 'TEXTJOIN', 'TEXTJOIN(delimiter, ignore_empty, text1, ...)', 'Joins text with a delimiter.', 3, Infinity, 'raw', (args, ctx) => {
  const d = toText(toScalar(args[0], ctx));
  if (isError(d)) return d;
  const ig = toBool(toScalar(args[1], ctx));
  if (isError(ig)) return ig;
  const parts: string[] = [];
  for (const v of flatten(args.slice(2), ctx)) {
    const t = toText(v);
    if (isError(t)) return t;
    if (ig && t === '') continue;
    parts.push(t);
  }
  return parts.join(d);
});

sfn(T, 'LEN', 'LEN(text)', 'Length of text.', 1, 1, (a) => {
  const t = s(a, 0);
  return isError(t) ? t : [...t].length;
});
sfn(T, 'LEFT', 'LEFT(text, [count])', 'Leftmost characters.', 1, 2, (a) => {
  const t = s(a, 0);
  const c = n(a, 1, 1);
  if (isError(t)) return t;
  if (isError(c)) return c;
  if (c < 0) return err('#VALUE!', 'Count must be non-negative.');
  return [...t].slice(0, Math.trunc(c)).join('');
});
sfn(T, 'RIGHT', 'RIGHT(text, [count])', 'Rightmost characters.', 1, 2, (a) => {
  const t = s(a, 0);
  const c = n(a, 1, 1);
  if (isError(t)) return t;
  if (isError(c)) return c;
  if (c < 0) return err('#VALUE!', 'Count must be non-negative.');
  const ch = [...t];
  return Math.trunc(c) === 0 ? '' : ch.slice(Math.max(0, ch.length - Math.trunc(c))).join('');
});
sfn(T, 'MID', 'MID(text, start, count)', 'Characters from the middle of text.', 3, 3, (a) => {
  const t = s(a, 0);
  const st = n(a, 1);
  const c = n(a, 2);
  if (isError(t)) return t;
  if (isError(st)) return st;
  if (isError(c)) return c;
  if (st < 1 || c < 0) return err('#VALUE!', 'Invalid start or count.');
  return [...t].slice(Math.trunc(st) - 1, Math.trunc(st) - 1 + Math.trunc(c)).join('');
});
sfn(T, 'LOWER', 'LOWER(text)', 'Lowercase.', 1, 1, (a) => { const t = s(a, 0); return isError(t) ? t : t.toLowerCase(); });
sfn(T, 'UPPER', 'UPPER(text)', 'Uppercase.', 1, 1, (a) => { const t = s(a, 0); return isError(t) ? t : t.toUpperCase(); });
sfn(T, 'PROPER', 'PROPER(text)', 'Capitalizes each word.', 1, 1, (a) => {
  const t = s(a, 0);
  return isError(t) ? t : t.toLowerCase().replace(/(^|[^A-Za-zÀ-￿])([a-zÀ-￿])/g, (_m, p: string, c: string) => p + c.toUpperCase());
});
sfn(T, 'TRIM', 'TRIM(text)', 'Removes extra spaces.', 1, 1, (a) => { const t = s(a, 0); return isError(t) ? t : t.trim().replace(/ {2,}/g, ' '); });
sfn(T, 'SUBSTITUTE', 'SUBSTITUTE(text, search, replacement, [occurrence])', 'Replaces existing text with new text.', 3, 4, (a) => {
  const t = s(a, 0), f = s(a, 1), r = s(a, 2);
  if (isError(t)) return t;
  if (isError(f)) return f;
  if (isError(r)) return r;
  if (f === '') return t;
  if (a[3] === undefined || a[3] === null) return t.split(f).join(r);
  const occ = n(a, 3);
  if (isError(occ)) return occ;
  if (occ < 1) return err('#VALUE!', 'Occurrence must be at least 1.');
  let idx = -1;
  for (let k = 0; k < Math.trunc(occ); k++) {
    idx = t.indexOf(f, idx + 1);
    if (idx < 0) return t;
  }
  return t.slice(0, idx) + r + t.slice(idx + f.length);
});
sfn(T, 'REPLACE', 'REPLACE(text, position, length, new_text)', 'Replaces part of a text string.', 4, 4, (a) => {
  const t = s(a, 0), p = n(a, 1), l = n(a, 2), r = s(a, 3);
  if (isError(t)) return t;
  if (isError(p)) return p;
  if (isError(l)) return l;
  if (isError(r)) return r;
  if (p < 1 || l < 0) return err('#VALUE!', 'Invalid position or length.');
  const ch = [...t];
  ch.splice(Math.trunc(p) - 1, Math.trunc(l), r);
  return ch.join('');
});
function findImpl(a: Scalar[], ci: boolean): Scalar {
  const f = s(a, 0), t = s(a, 1), st = n(a, 2, 1);
  if (isError(f)) return f;
  if (isError(t)) return t;
  if (isError(st)) return st;
  if (st < 1 || st > t.length + 1) return err('#VALUE!', 'Start position out of range.');
  let idx: number;
  if (ci) {
    if (/[*?~]/.test(f)) {
      const re = wildcardToRegExp(f, false);
      const m = re.exec(t.slice(st - 1));
      idx = m ? m.index + st - 1 : -1;
    } else idx = t.toLowerCase().indexOf(f.toLowerCase(), st - 1);
  } else idx = t.indexOf(f, st - 1);
  return idx < 0 ? err('#VALUE!', `"${f}" was not found.`) : idx + 1;
}
sfn(T, 'FIND', 'FIND(search_for, text, [start])', 'Position of text (case-sensitive).', 2, 3, (a) => findImpl(a, false));
sfn(T, 'SEARCH', 'SEARCH(search_for, text, [start])', 'Position of text (case-insensitive, wildcards).', 2, 3, (a) => findImpl(a, true));
sfn(T, 'REPT', 'REPT(text, times)', 'Repeats text.', 2, 2, (a) => {
  const t = s(a, 0), c = n(a, 1);
  if (isError(t)) return t;
  if (isError(c)) return c;
  if (c < 0 || t.length * c > 32767) return err('#VALUE!', 'Invalid repeat count.');
  return t.repeat(Math.trunc(c));
});
sfn(T, 'EXACT', 'EXACT(text1, text2)', 'Tests whether two strings are identical.', 2, 2, (a) => {
  const x = s(a, 0), y = s(a, 1);
  if (isError(x)) return x;
  if (isError(y)) return y;
  return x === y;
});
sfn(T, 'CHAR', 'CHAR(number)', 'Character for a code.', 1, 1, (a) => {
  const c = n(a, 0);
  if (isError(c)) return c;
  if (c < 1 || c > 1114111) return err('#VALUE!', 'Invalid character code.');
  return String.fromCodePoint(Math.trunc(c));
});
sfn(T, 'CODE', 'CODE(text)', 'Code of the first character.', 1, 1, (a) => {
  const t = s(a, 0);
  if (isError(t)) return t;
  if (!t) return err('#VALUE!', 'Text is empty.');
  return t.codePointAt(0)!;
});
alias('UNICHAR', 'CHAR');
alias('UNICODE', 'CODE');
sfn(T, 'TEXT', 'TEXT(number, format)', 'Formats a number as text.', 2, 2, (a) => {
  const f = s(a, 1);
  if (isError(f)) return f;
  let v = a[0];
  if (isError(v)) return v;
  if (typeof v === 'string') {
    const num = textToNumber(v);
    if (num !== null) v = num;
  }
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  return formatValue(v ?? 0, f).text;
});
sfn(T, 'VALUE', 'VALUE(text)', 'Converts text to a number.', 1, 1, (a) => {
  const v = a[0];
  if (typeof v === 'number') return v;
  if (v === null) return 0;
  if (typeof v === 'boolean') return err('#VALUE!', 'VALUE expects text or a number.');
  if (isError(v)) return v;
  const num = textToNumber(v);
  return num === null ? err('#VALUE!', `"${v}" cannot be parsed to a number.`) : num;
});
sfn(T, 'T', 'T(value)', 'Returns text values; empty text otherwise.', 1, 1, (a) => (typeof a[0] === 'string' ? a[0] : isError(a[0]) ? a[0] : ''));
sfn(T, 'CLEAN', 'CLEAN(text)', 'Removes non-printable characters.', 1, 1, (a) => {
  const t = s(a, 0);
  // eslint-disable-next-line no-control-regex
  return isError(t) ? t : t.replace(/[\x00-\x1f]/g, '');
});
def(T, 'SPLIT', 'SPLIT(text, delimiter)', 'Splits text by a delimiter into columns.', 2, 2, 'raw', (args, ctx) => {
  const t = toText(toScalar(args[0], ctx));
  const d = toText(toScalar(args[1], ctx));
  if (isError(t)) return t;
  if (isError(d)) return d;
  if (d === '') return t;
  const chars = [...d];
  const parts = t.split(new RegExp(`[${chars.map((c) => c.replace(/[\]\\^-]/g, '\\$&')).join('')}]`)).filter((x) => x !== '');
  if (!parts.length) return err('#VALUE!', 'SPLIT produced no values.');
  return [parts.map((p) => {
    const num = textToNumber(p);
    return num ?? p;
  })];
});

// ---------------------------------------------------------------- logical

const lazy = (cat: string, name: string, syntax: string, desc: string, min: number, max: number, fn: LazyImpl) =>
  def(cat, name, syntax, desc, min, max, 'lazy', fn);

/** Evaluate IF element-wise when the condition is an array. */
function ifImpl(args: (() => Value)[], ctx: FnCtx): Value {
  const c = args[0]();
  const pick = (cond: Scalar, i: number, j: number, then: Value, els: Value): Scalar => {
    const b = toBool(cond);
    if (isError(b)) return b;
    const v = b ? then : els;
    if (Array.isArray(v)) return v[Math.min(i, v.length - 1)]?.[Math.min(j, v[0].length - 1)] ?? null;
    return v as Scalar;
  };
  if (c instanceof RefValue && !c.isSingle || Array.isArray(c)) {
    const m = toMatrix(c, ctx);
    const then = args[1] ? derefMatrix(args[1](), ctx) : true;
    const els = args[2] ? derefMatrix(args[2](), ctx) : false;
    return m.map((row, i) => row.map((v, j) => pick(v, i, j, then, els)));
  }
  const b = toBool(toScalar(c, ctx));
  if (isError(b)) return b;
  if (b) return args[1] ? args[1]() : true;
  return args[2] ? args[2]() : false;
}
function derefMatrix(v: Value, ctx: FnCtx): Value {
  if (v instanceof RefValue) return v.isSingle ? toScalar(v, ctx) : toMatrix(v, ctx);
  return v;
}
lazy(L, 'IF', 'IF(condition, value_if_true, [value_if_false])', 'Returns one value if a condition is true and another if false.', 2, 3, ifImpl);
lazy(L, 'IFS', 'IFS(condition1, value1, [condition2, value2, ...])', 'First value whose condition is true.', 2, Infinity, (args, ctx) => {
  if (args.length % 2) return err('#N/A', 'IFS expects condition/value pairs.');
  for (let i = 0; i < args.length; i += 2) {
    const b = toBool(toScalar(args[i](), ctx));
    if (isError(b)) return b;
    if (b) return args[i + 1]();
  }
  return err('#N/A', 'No match found in IFS evaluation.');
});
function isErrValue(v: Value, ctx: FnCtx): boolean {
  return isError(v instanceof RefValue && v.isSingle ? toScalar(v, ctx) : (v as Scalar));
}
lazy(L, 'IFERROR', 'IFERROR(value, [value_if_error])', 'Value, or an alternative if it is an error.', 1, 2, (args, ctx) => {
  const v = args[0]();
  if (Array.isArray(v) || (v instanceof RefValue && !v.isSingle)) {
    const m = toMatrix(v, ctx);
    let alt: Scalar | null = null;
    return m.map((row) => row.map((x) => (isError(x) ? (alt ??= args[1] ? toScalar(args[1](), ctx) : '') : x)));
  }
  if (isErrValue(v, ctx)) return args[1] ? args[1]() : '';
  return v;
});
lazy(L, 'IFNA', 'IFNA(value, value_if_na)', 'Value, or an alternative if it is #N/A.', 2, 2, (args, ctx) => {
  const v = args[0]();
  const sv = v instanceof RefValue && v.isSingle ? toScalar(v, ctx) : v;
  if (isError(sv) && sv.code === '#N/A') return args[1]();
  return v;
});
function boolsOf(args: Value[], ctx: FnCtx): boolean[] | FormulaError {
  const out: boolean[] = [];
  for (const a of args) {
    if (a instanceof RefValue || Array.isArray(a)) {
      for (const row of toMatrix(a, ctx))
        for (const v of row) {
          if (isError(v)) return v;
          if (typeof v === 'boolean') out.push(v);
          else if (typeof v === 'number') out.push(v !== 0);
        }
    } else {
      const b = toBool(a);
      if (isError(b)) return b;
      out.push(b);
    }
  }
  if (!out.length) return err('#VALUE!', 'No logical values found.');
  return out;
}
def(L, 'AND', 'AND(logical1, [logical2, ...])', 'TRUE if all arguments are true.', 1, Infinity, 'raw', (args, ctx) => {
  const b = boolsOf(args, ctx);
  return isError(b) ? b : b.every(Boolean);
});
def(L, 'OR', 'OR(logical1, [logical2, ...])', 'TRUE if any argument is true.', 1, Infinity, 'raw', (args, ctx) => {
  const b = boolsOf(args, ctx);
  return isError(b) ? b : b.some(Boolean);
});
def(L, 'XOR', 'XOR(logical1, [logical2, ...])', 'TRUE if an odd number of arguments are true.', 1, Infinity, 'raw', (args, ctx) => {
  const b = boolsOf(args, ctx);
  return isError(b) ? b : b.filter(Boolean).length % 2 === 1;
});
sfn(L, 'NOT', 'NOT(logical)', 'Reverses a logical value.', 1, 1, (a) => {
  const b = toBool(a[0]);
  return isError(b) ? b : !b;
});
def(L, 'TRUE', 'TRUE()', 'The logical value TRUE.', 0, 0, 'raw', () => true);
def(L, 'FALSE', 'FALSE()', 'The logical value FALSE.', 0, 0, 'raw', () => false);
lazy(L, 'SWITCH', 'SWITCH(expression, case1, value1, [case2, value2, ...], [default])', 'Matches an expression against cases.', 3, Infinity, (args, ctx) => {
  const e = toScalar(args[0](), ctx);
  if (isError(e)) return e;
  let i = 1;
  for (; i + 1 < args.length; i += 2) {
    const c = toScalar(args[i](), ctx);
    if (isError(c)) return c;
    if (c === e || (typeof c === 'string' && typeof e === 'string' && c.toLowerCase() === e.toLowerCase())) return args[i + 1]();
  }
  if (i < args.length) return args[i]();
  return err('#N/A', 'No match found in SWITCH.');
});

// ---------------------------------------------------------------- information

function scalarArg(args: Value[], ctx: FnCtx): Scalar {
  return toScalar(args[0], ctx);
}
const info = (name: string, desc: string, fn: (v: Scalar) => Scalar) =>
  def(I, name, `${name}(value)`, desc, 1, 1, 'raw', (args, ctx) => {
    const v = args[0];
    if (Array.isArray(v) || (v instanceof RefValue && !v.isSingle)) return toMatrix(v, ctx).map((r) => r.map(fn));
    return fn(scalarArg(args, ctx));
  });
info('ISBLANK', 'TRUE if the cell is empty.', (v) => v === null);
info('ISNUMBER', 'TRUE if the value is a number.', (v) => typeof v === 'number');
info('ISTEXT', 'TRUE if the value is text.', (v) => typeof v === 'string');
info('ISNONTEXT', 'TRUE if the value is not text.', (v) => typeof v !== 'string');
info('ISLOGICAL', 'TRUE if the value is TRUE or FALSE.', (v) => typeof v === 'boolean');
info('ISERROR', 'TRUE if the value is any error.', (v) => isError(v));
info('ISERR', 'TRUE if the value is an error other than #N/A.', (v) => isError(v) && v.code !== '#N/A');
info('ISNA', 'TRUE if the value is #N/A.', (v) => isError(v) && v.code === '#N/A');
info('ISEVEN', 'TRUE if the number is even.', (v) => {
  const x = toNumber(v);
  return isError(x) ? x : Math.trunc(x) % 2 === 0;
});
info('ISODD', 'TRUE if the number is odd.', (v) => {
  const x = toNumber(v);
  return isError(x) ? x : Math.abs(Math.trunc(x) % 2) === 1;
});
def(I, 'ISFORMULA', 'ISFORMULA(cell)', 'TRUE if the cell contains a formula.', 1, 1, 'raw', (args, ctx) => {
  const r = args[0];
  if (!(r instanceof RefValue)) return err('#N/A', 'ISFORMULA expects a cell reference.');
  return ctx.host.getCellFormula(r.sheetId, r.r1, r.c1) !== undefined;
});
def(I, 'FORMULATEXT', 'FORMULATEXT(cell)', 'The formula in a cell as text.', 1, 1, 'raw', (args, ctx) => {
  const r = args[0];
  if (!(r instanceof RefValue)) return err('#N/A', 'FORMULATEXT expects a cell reference.');
  const f = ctx.host.getCellFormula(r.sheetId, r.r1, r.c1);
  return f === undefined ? err('#N/A', 'The cell has no formula.') : '=' + f;
});
def(I, 'NA', 'NA()', 'The #N/A error.', 0, 0, 'raw', () => err('#N/A', 'Value not available.'));
def(I, 'ERROR.TYPE', 'ERROR.TYPE(value)', 'Number for an error type.', 1, 1, 'raw', (args, ctx) => {
  const v = scalarArg(args, ctx);
  const codes = ['#NULL!', '#DIV/0!', '#VALUE!', '#REF!', '#NAME?', '#NUM!', '#N/A'];
  if (!isError(v)) return err('#N/A', 'Value is not an error.');
  const i = codes.indexOf(v.code);
  return i < 0 ? 8 : i + 1;
});
def(I, 'TYPE', 'TYPE(value)', 'Type of a value (1 number, 2 text, 4 logical, 16 error, 64 array).', 1, 1, 'raw', (args, ctx) => {
  const v = args[0];
  if (Array.isArray(v) || (v instanceof RefValue && !v.isSingle)) return 64;
  const sv = scalarArg(args, ctx);
  if (typeof sv === 'number' || sv === null) return 1;
  if (typeof sv === 'string') return 2;
  if (typeof sv === 'boolean') return 4;
  return 16;
});
sfn(I, 'N', 'N(value)', 'Value as a number (text gives 0).', 1, 1, (a) => {
  const v = a[0];
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (isError(v)) return v;
  return 0;
});
def(I, 'ARRAYFORMULA', 'ARRAYFORMULA(array_formula)', 'Evaluates an expression as an array (arrays spill by default).', 1, 1, 'raw', (args) => args[0]);

export type _M = Matrix;

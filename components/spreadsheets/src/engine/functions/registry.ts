// Function registry and shared coercion helpers.
import { err, FormulaError, isError, RefValue, type Matrix, type Scalar, type Value } from '../types';
import { numberToText, textToNumber } from '../format';

export interface EvalHost {
  getCellValue(sheetId: string, row: number, col: number): Scalar;
  getCellFormula(sheetId: string, row: number, col: number): string | undefined;
  sheetIdByName(name: string): string | undefined;
  sheetNameById(id: string): string | undefined;
  sheetIds(): string[];
  usedBounds(sheetId: string): { rows: number; cols: number };
  resolveName(name: string, sheetId: string): Value | undefined;
  now(): Date;
  /** Optional fast bulk read of a rectangle. */
  readRect?(sheetId: string, r1: number, c1: number, r2: number, c2: number): Matrix;
}

export interface FnCtx {
  host: EvalHost;
  sheetId: string;
  row: number;
  col: number;
}

export type FnImpl = (args: Value[], ctx: FnCtx) => Value;
export type LazyImpl = (args: (() => Value)[], ctx: FnCtx) => Value;

export type FormatHint = 'date' | 'datetime' | 'time' | 'currency' | 'percent';

export interface FnDef {
  name: string;
  min: number;
  max: number; // Infinity for variadic
  /** 'scalar' functions are lifted element-wise over arrays automatically. */
  kind: 'scalar' | 'raw' | 'lazy';
  impl: FnImpl | LazyImpl;
  volatile?: boolean;
  hint?: FormatHint;
  category: string;
  syntax: string;
  description: string;
}

export const FUNCTIONS = new Map<string, FnDef>();

export function def(
  category: string,
  name: string,
  syntax: string,
  description: string,
  min: number,
  max: number,
  kind: FnDef['kind'],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  impl: (args: any[], ctx: FnCtx) => Value,
  extra: Partial<Pick<FnDef, 'volatile' | 'hint'>> = {},
): void {
  FUNCTIONS.set(name, { name, min, max, kind, impl, category, syntax, description, ...extra });
}

/** Alias another function under a new name. */
export function alias(name: string, target: string): void {
  const d = FUNCTIONS.get(target);
  if (d) FUNCTIONS.set(name, { ...d, name, syntax: d.syntax.replace(target, name) });
}

// ---------------------------------------------------------------- coercion

export const VALUE_ERR = (m?: string) => err('#VALUE!', m);

/** Materialize a value as a 2D matrix. Full-column/row references are clamped to the used area. */
export function toMatrix(v: Value, ctx: FnCtx): Matrix {
  if (v instanceof RefValue) return refToMatrix(v, ctx);
  if (Array.isArray(v)) return v;
  return [[v]];
}

export function clampRef(ref: RefValue, ctx: FnCtx): RefValue {
  const b = ctx.host.usedBounds(ref.sheetId);
  const r2 = Math.min(ref.r2, Math.max(b.rows - 1, ref.r1));
  const c2 = Math.min(ref.c2, Math.max(b.cols - 1, ref.c1));
  // Only clamp very large (whole column/row) references so explicit ranges keep their shape.
  const bigR = ref.r2 - ref.r1 > 100_000;
  const bigC = ref.c2 - ref.c1 > 1_000;
  if (!bigR && !bigC) return ref;
  return new RefValue(ref.sheetId, ref.r1, ref.c1, bigR ? r2 : ref.r2, bigC ? c2 : ref.c2);
}

export function refToMatrix(ref: RefValue, ctx: FnCtx): Matrix {
  const r = clampRef(ref, ctx);
  if (ctx.host.readRect) return ctx.host.readRect(r.sheetId, r.r1, r.c1, r.r2, r.c2);
  const out: Matrix = [];
  for (let i = r.r1; i <= r.r2; i++) {
    const row: Scalar[] = new Array(r.c2 - r.c1 + 1);
    for (let j = r.c1; j <= r.c2; j++) row[j - r.c1] = ctx.host.getCellValue(r.sheetId, i, j);
    out.push(row);
  }
  return out;
}

/** Reduce a value to a single scalar (implicit intersection for ranges). */
export function toScalar(v: Value, ctx: FnCtx): Scalar {
  if (v instanceof RefValue) {
    if (v.isSingle) return ctx.host.getCellValue(v.sheetId, v.r1, v.c1);
    if (v.sheetId === ctx.sheetId) {
      if (v.c1 === v.c2 && ctx.row >= v.r1 && ctx.row <= v.r2) return ctx.host.getCellValue(v.sheetId, ctx.row, v.c1);
      if (v.r1 === v.r2 && ctx.col >= v.c1 && ctx.col <= v.c2) return ctx.host.getCellValue(v.sheetId, v.r1, ctx.col);
    }
    return VALUE_ERR('A range was used where a single value is expected.');
  }
  if (Array.isArray(v)) return v[0]?.[0] ?? null;
  return v;
}

export function toNumber(s: Scalar): number | FormulaError {
  if (typeof s === 'number') return s;
  if (s === null) return 0;
  if (typeof s === 'boolean') return s ? 1 : 0;
  if (isError(s)) return s;
  const t = s.trim();
  if (t === '') return VALUE_ERR(`Expected a number but found text "${s}".`);
  const n = textToNumber(t);
  if (n === null) return VALUE_ERR(`Expected a number but found text "${s}".`);
  return n;
}

export function toText(s: Scalar): string | FormulaError {
  if (s === null) return '';
  if (typeof s === 'string') return s;
  if (typeof s === 'number') return numberToText(s);
  if (typeof s === 'boolean') return s ? 'TRUE' : 'FALSE';
  return s;
}

export function toBool(s: Scalar): boolean | FormulaError {
  if (typeof s === 'boolean') return s;
  if (s === null) return false;
  if (typeof s === 'number') return s !== 0;
  if (isError(s)) return s;
  const up = s.trim().toUpperCase();
  if (up === 'TRUE') return true;
  if (up === 'FALSE') return false;
  return VALUE_ERR(`Expected TRUE/FALSE but found text "${s}".`);
}

export function toInt(s: Scalar): number | FormulaError {
  const n = toNumber(s);
  return typeof n === 'number' ? Math.trunc(n) : n;
}

/** Numbers for aggregate functions: ranges contribute only numbers; direct args are coerced. */
export function collectNumbers(args: Value[], ctx: FnCtx, opts: { countBoolsInRanges?: boolean; textAsZero?: boolean } = {}): number[] | FormulaError {
  const out: number[] = [];
  for (const a of args) {
    if (a instanceof RefValue || Array.isArray(a)) {
      const m = toMatrix(a, ctx);
      for (const row of m)
        for (const s of row) {
          if (typeof s === 'number') out.push(s);
          else if (isError(s)) return s;
          else if (typeof s === 'boolean' && opts.countBoolsInRanges) out.push(s ? 1 : 0);
          else if (typeof s === 'string' && opts.textAsZero) out.push(0);
        }
    } else {
      if (a === null) continue;
      const n = toNumber(a);
      if (isError(n)) return n;
      out.push(n);
    }
  }
  return out;
}

/** Flatten values row-major. */
export function flatten(args: Value[], ctx: FnCtx): Scalar[] {
  const out: Scalar[] = [];
  for (const a of args) {
    if (a instanceof RefValue || Array.isArray(a)) for (const row of toMatrix(a, ctx)) for (const s of row) out.push(s);
    else out.push(a);
  }
  return out;
}

export function num(v: Value, ctx: FnCtx): number | FormulaError {
  return toNumber(toScalar(v, ctx));
}
export function text(v: Value, ctx: FnCtx): string | FormulaError {
  return toText(toScalar(v, ctx));
}
export function bool(v: Value, ctx: FnCtx): boolean | FormulaError {
  return toBool(toScalar(v, ctx));
}

/** Return a number result, converting NaN/Infinity to #NUM!. */
export function numResult(n: number): Scalar {
  return Number.isFinite(n) ? n : err('#NUM!', 'The result is not a finite number.');
}

// ---------------------------------------------------------------- comparison

/** Type rank for ordering: numbers < text < booleans. */
function rank(s: Scalar): number {
  if (typeof s === 'number') return 0;
  if (typeof s === 'string') return 1;
  if (typeof s === 'boolean') return 2;
  return 3;
}

/** Round to 15 significant digits so that 0.1+0.2 = 0.3 compares equal. */
export function round15(n: number): number {
  return n === 0 || !Number.isFinite(n) ? n : Number(n.toPrecision(15));
}

/** Compare two scalars like spreadsheet comparison operators. Returns -1/0/1. */
export function compareScalars(a: Scalar, b: Scalar): number {
  if (a === null) a = typeof b === 'string' ? '' : typeof b === 'boolean' ? false : 0;
  if (b === null) b = typeof a === 'string' ? '' : typeof a === 'boolean' ? false : 0;
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra < rb ? -1 : 1;
  if (typeof a === 'number' && typeof b === 'number') {
    const x = round15(a);
    const y = round15(b);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (typeof a === 'string' && typeof b === 'string') {
    const x = a.toLowerCase();
    const y = b.toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (typeof a === 'boolean' && typeof b === 'boolean') return a === b ? 0 : a ? 1 : -1;
  return 0;
}

export function wildcardToRegExp(pattern: string, full = true): RegExp {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '~' && i + 1 < pattern.length && '*?~'.includes(pattern[i + 1])) {
      re += '\\' + pattern[++i];
    } else if (ch === '*') re += '[\\s\\S]*';
    else if (ch === '?') re += '[\\s\\S]';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(full ? `^${re}$` : re, 'i');
}

const hasWild = (s: string) => /[*?~]/.test(s);

/** Build a predicate for COUNTIF/SUMIF-style criteria. */
export function makeCriteria(crit: Scalar): (v: Scalar) => boolean {
  if (typeof crit === 'number') {
    return (v) => (typeof v === 'number' ? round15(v) === round15(crit) : typeof v === 'string' && textToNumber(v) === crit);
  }
  if (typeof crit === 'boolean') return (v) => v === crit;
  if (crit === null) return (v) => v === null || v === '';
  if (isError(crit)) return (v) => isError(v) && v.code === crit.code;
  const m = /^(<=|>=|<>|<|>|=)?([\s\S]*)$/.exec(crit)!;
  const op = m[1] ?? '';
  const operand = m[2];
  if (operand === '' && op === '') return (v) => v === null || v === '';
  if (operand === '' && op === '=') return (v) => v === null || v === '';
  if (operand === '' && op === '<>') return (v) => v !== null && v !== '';
  const up = operand.toUpperCase();
  const numOperand = textToNumber(operand);
  if (numOperand !== null) {
    const n = numOperand;
    return (v) => {
      let x: number | null = null;
      if (typeof v === 'number') x = v;
      else if (typeof v === 'string' && (op === '' || op === '=' || op === '<>')) x = textToNumber(v);
      if (x === null) return op === '<>';
      const c = round15(x) - round15(n);
      switch (op) {
        case '': case '=': return c === 0;
        case '<>': return c !== 0;
        case '<': return c < 0;
        case '<=': return c <= 0;
        case '>': return c > 0;
        case '>=': return c >= 0;
      }
      return false;
    };
  }
  if (up === 'TRUE' || up === 'FALSE') {
    const b = up === 'TRUE';
    return (v) => (op === '<>' ? v !== b : v === b);
  }
  const errCode = up.startsWith('#') ? up : null;
  if (errCode && (op === '' || op === '=')) return (v) => isError(v) && v.code === errCode;
  if (op === '' || op === '=' || op === '<>') {
    const re = hasWild(operand) ? wildcardToRegExp(operand) : null;
    const low = operand.toLowerCase();
    const ascii = /^[\x00-\x7f]*$/.test(low);
    const eq = (v: Scalar) => typeof v === 'string' && (re ? re.test(v) : (!ascii || v.length === low.length) && v.toLowerCase() === low);
    return op === '<>' ? (v) => !eq(v) : eq;
  }
  const low = operand.toLowerCase();
  return (v) => {
    if (typeof v !== 'string') return false;
    const x = v.toLowerCase();
    switch (op) {
      case '<': return x < low;
      case '<=': return x <= low;
      case '>': return x > low;
      case '>=': return x >= low;
    }
    return false;
  };
}

export function isRangeLike(v: Value): boolean {
  return v instanceof RefValue || Array.isArray(v);
}

export { err, isError, FormulaError, RefValue };
export type { Matrix, Scalar, Value };

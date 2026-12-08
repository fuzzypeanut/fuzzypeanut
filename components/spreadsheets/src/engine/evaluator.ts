// Expression evaluator: turns an AST into a Value.
import type { Node, RefInfo } from './parser';
import { err, FormulaError, isError, RefValue, MAX_COLS, MAX_ROWS, type Matrix, type Scalar, type Value } from './types';
import { FUNCTIONS, toMatrix, toNumber, toText, compareScalars, round15, type FnCtx, type FnImpl, type LazyImpl, type FormatHint } from './functions/registry';
import './functions/math';
import './functions/text';
import './functions/lookup';
import './functions/datefin';

export interface EvalCtx extends FnCtx {
  /** Shift applied to relative references (used by conditional formatting / validation rules). */
  dr?: number;
  dc?: number;
}

export function resolveRef(ref: RefInfo, ctx: EvalCtx): RefValue | FormulaError {
  const sheetId = ref.sheet !== undefined ? ctx.host.sheetIdByName(ref.sheet) : ctx.sheetId;
  if (!sheetId) return err('#REF!', `Unresolved sheet name '${ref.sheet}'.`);
  let { r1, c1, r2, c2 } = ref;
  const dr = ctx.dr ?? 0;
  const dc = ctx.dc ?? 0;
  if (dr && ref.kind !== 'cols') {
    if (!ref.ar1) r1 += dr;
    if (!ref.ar2) r2 += dr;
  }
  if (dc && ref.kind !== 'rows') {
    if (!ref.ac1) c1 += dc;
    if (!ref.ac2) c2 += dc;
  }
  if (r1 < 0 || c1 < 0 || r2 < 0 || c2 < 0 || r1 >= MAX_ROWS || r2 >= MAX_ROWS || c1 >= MAX_COLS || c2 >= MAX_COLS)
    return err('#REF!', 'Reference out of range.');
  return new RefValue(sheetId, Math.min(r1, r2), Math.min(c1, c2), Math.max(r1, r2), Math.max(c1, c2));
}

/** Dereference a value for use as an operand: single cells become scalars, ranges become matrices. */
export function deref(v: Value, ctx: FnCtx): Scalar | Matrix {
  if (v instanceof RefValue) {
    if (v.isSingle) return ctx.host.getCellValue(v.sheetId, v.r1, v.c1);
    return toMatrix(v, ctx);
  }
  return v;
}

function arith(op: string, a: Scalar, b: Scalar): Scalar {
  if (isError(a)) return a;
  if (isError(b)) return b;
  if (op === '&') {
    const x = toText(a), y = toText(b);
    if (isError(x)) return x;
    if (isError(y)) return y;
    return x + y;
  }
  if (op === '=' || op === '<>' || op === '<' || op === '>' || op === '<=' || op === '>=') {
    const c = compareScalars(a, b);
    switch (op) {
      case '=': return c === 0;
      case '<>': return c !== 0;
      case '<': return c < 0;
      case '>': return c > 0;
      case '<=': return c <= 0;
      case '>=': return c >= 0;
    }
  }
  const x = toNumber(a);
  if (isError(x)) return x;
  const y = toNumber(b);
  if (isError(y)) return y;
  let r: number;
  switch (op) {
    case '+': r = x + y; break;
    case '-': r = x - y; break;
    case '*': r = x * y; break;
    case '/':
      if (y === 0) return err('#DIV/0!', 'Function DIVIDE parameter 2 cannot be zero.');
      r = x / y;
      break;
    case '^':
      if (x === 0 && y === 0) return err('#NUM!', '0^0 is undefined.');
      if (x === 0 && y < 0) return err('#DIV/0!', 'Division by zero.');
      r = Math.pow(x, y);
      break;
    default:
      return err('#ERROR!', `Unknown operator ${op}`);
  }
  if (!Number.isFinite(r)) return err('#NUM!', 'The result is not a finite number.');
  // Keep results like 0.1+0.2 tidy without losing real precision.
  return op === '+' || op === '-' ? round15(r) : r;
}

/** Element-wise application with broadcasting of single rows/columns. */
function lift2(a: Scalar | Matrix, b: Scalar | Matrix, f: (x: Scalar, y: Scalar) => Scalar): Scalar | Matrix {
  if (!Array.isArray(a) && !Array.isArray(b)) return f(a, b);
  const A = Array.isArray(a) ? a : [[a]];
  const B = Array.isArray(b) ? b : [[b]];
  const h = Math.max(A.length, B.length);
  const w = Math.max(A[0]?.length ?? 0, B[0]?.length ?? 0);
  const pick = (M: Matrix, i: number, j: number): Scalar => {
    const mi = M.length === 1 ? 0 : i;
    const mj = (M[0]?.length ?? 0) === 1 ? 0 : j;
    if (mi >= M.length || mj >= (M[0]?.length ?? 0)) return err('#N/A', 'Array sizes do not match.');
    return M[mi][mj];
  };
  if (h * w > 1_000_000) return err('#NUM!', 'Array result exceeds the calculation limit.');
  const out: Matrix = [];
  for (let i = 0; i < h; i++) {
    const row: Scalar[] = [];
    for (let j = 0; j < w; j++) row.push(f(pick(A, i, j), pick(B, i, j)));
    out.push(row);
  }
  return out;
}

function lift1(a: Scalar | Matrix, f: (x: Scalar) => Scalar): Scalar | Matrix {
  return Array.isArray(a) ? a.map((r) => r.map(f)) : f(a);
}

export function evaluate(node: Node, ctx: EvalCtx): Value {
  switch (node.t) {
    case 'num':
      return node.v;
    case 'str':
      return node.v;
    case 'bool':
      return node.v;
    case 'err':
      return err(node.v, node.v === '#REF!' ? 'Reference does not exist.' : undefined);
    case 'missing':
      return null;
    case 'ref':
      return resolveRef(node.ref, ctx);
    case 'name': {
      const v = ctx.host.resolveName(node.name, ctx.sheetId);
      return v === undefined ? err('#NAME?', `Unknown range name: '${node.name.toUpperCase()}'.`) : v;
    }
    case 'arr':
      return node.rows.map((r) => r.map((n) => evaluate(n, ctx) as Scalar));
    case 'un': {
      const v = deref(evaluate(node.a, ctx), ctx);
      if (node.op === '+') return v;
      return lift1(v, (x) => {
        if (isError(x)) return x;
        const n = toNumber(x);
        return isError(n) ? n : n === 0 ? 0 : -n;
      });
    }
    case 'pct': {
      const v = deref(evaluate(node.a, ctx), ctx);
      return lift1(v, (x) => {
        if (isError(x)) return x;
        const n = toNumber(x);
        return isError(n) ? n : n / 100;
      });
    }
    case 'bin': {
      if (node.op === ':') {
        const a = evaluate(node.a, ctx);
        const b = evaluate(node.b, ctx);
        if (isError(a)) return a;
        if (isError(b)) return b;
        if (!(a instanceof RefValue) || !(b instanceof RefValue) || a.sheetId !== b.sheetId)
          return err('#VALUE!', 'Range operator expects references on the same sheet.');
        return new RefValue(a.sheetId, Math.min(a.r1, b.r1), Math.min(a.c1, b.c1), Math.max(a.r2, b.r2), Math.max(a.c2, b.c2));
      }
      const a = deref(evaluate(node.a, ctx), ctx);
      const b = deref(evaluate(node.b, ctx), ctx);
      return lift2(a, b, (x, y) => arith(node.op, x, y));
    }
    case 'fn':
      return callFunction(node.name, node.args, ctx);
  }
}

function callFunction(name: string, argNodes: Node[], ctx: EvalCtx): Value {
  const def = FUNCTIONS.get(name) ?? FUNCTIONS.get(name.replace(/^_XLFN\.|^_XLWS\./, ''));
  if (!def) return err('#NAME?', `Unknown function: '${name}'.`);
  const n = argNodes.length;
  if (n < def.min || n > def.max) {
    const range = def.max === Infinity ? `at least ${def.min}` : def.min === def.max ? `${def.min}` : `between ${def.min} and ${def.max}`;
    return err('#N/A', `Wrong number of arguments to ${name}. Expected ${range} arguments, but got ${n} arguments.`);
  }
  if (def.kind === 'lazy') {
    const thunks = argNodes.map((a) => () => evaluate(a, ctx));
    return (def.impl as LazyImpl)(thunks, ctx);
  }
  const args = argNodes.map((a) => evaluate(a, ctx));
  if (def.kind === 'raw') return (def.impl as FnImpl)(args, ctx);
  // Scalar function: dereference and lift over arrays.
  const ds = args.map((a) => deref(a, ctx));
  if (!ds.some(Array.isArray)) {
    for (const d of ds) if (isError(d as Scalar) && !ERROR_TOLERANT.has(name)) return d as Scalar;
    return (def.impl as FnImpl)(ds as Scalar[], ctx);
  }
  const h = Math.max(...ds.map((d) => (Array.isArray(d) ? d.length : 1)));
  const w = Math.max(...ds.map((d) => (Array.isArray(d) ? d[0]?.length ?? 1 : 1)));
  if (h * w > 1_000_000) return err('#NUM!', 'Array result exceeds the calculation limit.');
  const out: Matrix = [];
  for (let i = 0; i < h; i++) {
    const row: Scalar[] = [];
    for (let j = 0; j < w; j++) {
      const sargs = ds.map((d) => {
        if (!Array.isArray(d)) return d;
        const mi = d.length === 1 ? 0 : i;
        const mj = (d[0]?.length ?? 0) === 1 ? 0 : j;
        return d[mi]?.[mj] ?? err('#N/A', 'Array sizes do not match.');
      });
      const e = sargs.find((x) => isError(x));
      row.push(e && !ERROR_TOLERANT.has(name) ? (e as Scalar) : ((def.impl as FnImpl)(sargs, ctx) as Scalar));
    }
    out.push(row);
  }
  return out;
}

/** Scalar functions that inspect errors themselves rather than propagating them. */
const ERROR_TOLERANT = new Set(['T', 'N', 'VALUE']);

/** Collect static references, named ranges and volatility of a formula. */
export interface Deps {
  refs: RefInfo[];
  names: string[];
  volatile: boolean;
  hint?: FormatHint;
}

export function collectDeps(node: Node): Deps {
  const d: Deps = { refs: [], names: [], volatile: false };
  const walk = (n: Node) => {
    switch (n.t) {
      case 'ref': d.refs.push(n.ref); break;
      case 'name': d.names.push(n.name); break;
      case 'un': case 'pct': walk(n.a); break;
      case 'bin': walk(n.a); walk(n.b); break;
      case 'fn': {
        const def = FUNCTIONS.get(n.name);
        if (def?.volatile) d.volatile = true;
        n.args.forEach(walk);
        break;
      }
      case 'arr': n.rows.forEach((r) => r.forEach(walk)); break;
    }
  };
  walk(node);
  return d;
}

/** Infer a display format for a formula result from its top-level function. */
export function inferHint(node: Node, refHint: (ref: RefInfo) => FormatHint | undefined): FormatHint | undefined {
  switch (node.t) {
    case 'fn': {
      const def = FUNCTIONS.get(node.name);
      if (def?.hint) return def.hint;
      if (['MAX', 'MIN', 'SUM', 'AVERAGE', 'MEDIAN', 'ROUND', 'IF', 'IFERROR', 'VLOOKUP', 'HLOOKUP', 'XLOOKUP', 'INDEX', 'LARGE', 'SMALL', 'SUMIF', 'SUMIFS', 'AVERAGEIF', 'AVERAGEIFS', 'MAXIFS', 'MINIFS'].includes(node.name)) {
        for (const a of node.args) {
          const h = inferHint(a, refHint);
          if (h) return h;
        }
      }
      return undefined;
    }
    case 'ref':
      return refHint(node.ref);
    case 'bin': {
      if (node.op === '+' || node.op === '-') {
        const a = inferHint(node.a, refHint);
        const b = inferHint(node.b, refHint);
        if (node.op === '-' && (a === 'date' || a === 'datetime') && (b === 'date' || b === 'datetime')) return undefined;
        return a ?? b;
      }
      if (node.op === '*' || node.op === '/') {
        const a = inferHint(node.a, refHint);
        return a === 'currency' ? a : undefined;
      }
      return undefined;
    }
    case 'un':
      return inferHint(node.a, refHint);
  }
  return undefined;
}

export { toText };

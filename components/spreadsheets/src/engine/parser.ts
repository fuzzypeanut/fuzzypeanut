// Formula lexer and Pratt parser. Produces a small AST used by the evaluator,
// dependency extraction and reference rewriting.
import { ERROR_CODES, MAX_COLS, MAX_ROWS, nameToCol, colToName, quoteSheet, type ErrorCode } from './types';

export interface RefInfo {
  sheet?: string; // sheet name as written (unquoted), undefined = current sheet
  kind: 'cell' | 'range' | 'cols' | 'rows';
  r1: number;
  c1: number;
  r2: number;
  c2: number;
  ar1: boolean;
  ac1: boolean;
  ar2: boolean;
  ac2: boolean;
}

export type TokType =
  | 'num' | 'str' | 'bool' | 'err' | 'ref' | 'referr' | 'name' | 'func'
  | 'op' | 'lp' | 'rp' | 'comma' | 'semi' | 'lb' | 'rb' | 'ws' | 'bad';

export interface Token {
  type: TokType;
  text: string;
  start: number;
  end: number;
  value?: number | string | boolean;
  ref?: RefInfo;
}

const CELL_RE = /^(\$?)([A-Za-z]{1,3})(\$?)(\d+)/;
const COLS_RE = /^(\$?)([A-Za-z]{1,3}):(\$?)([A-Za-z]{1,3})(?![A-Za-z0-9_.(!])/;
const ROWS_RE = /^(\$?)(\d+):(\$?)(\d+)(?![0-9.A-Za-z_(])/;
const SHEET_Q_RE = /^'((?:[^']|'')+)'!/;
const SHEET_RE = /^([A-Za-z_À-￿][A-Za-z0-9_.À-￿]*)!/;
const NUM_RE = /^(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/;
const IDENT_RE = /^[A-Za-z_\\À-￿][A-Za-z0-9_.À-￿]*/;
const IDENT_CONT = /[A-Za-z0-9_.(]/;

function validCell(col: string, row: string): boolean {
  const c = nameToCol(col);
  const r = Number(row);
  return c >= 0 && c < MAX_COLS && r >= 1 && r <= MAX_ROWS;
}

/** Try to read a reference (without sheet prefix) at the start of `s`. */
function readRef(s: string): { len: number; ref: RefInfo } | null {
  const m1 = CELL_RE.exec(s);
  if (m1 && validCell(m1[2], m1[4])) {
    let len = m1[0].length;
    const ref: RefInfo = {
      kind: 'cell',
      r1: Number(m1[4]) - 1, c1: nameToCol(m1[2]), r2: Number(m1[4]) - 1, c2: nameToCol(m1[2]),
      ar1: m1[3] === '$', ac1: m1[1] === '$', ar2: m1[3] === '$', ac2: m1[1] === '$',
    };
    if (s[len] === ':') {
      const m2 = CELL_RE.exec(s.slice(len + 1));
      if (m2 && validCell(m2[2], m2[4]) && !IDENT_CONT.test(s[len + 1 + m2[0].length] ?? '')) {
        ref.kind = 'range';
        ref.r2 = Number(m2[4]) - 1;
        ref.c2 = nameToCol(m2[2]);
        ref.ar2 = m2[3] === '$';
        ref.ac2 = m2[1] === '$';
        len += 1 + m2[0].length;
        return { len, ref };
      }
    }
    if (IDENT_CONT.test(s[len] ?? '')) return null;
    return { len, ref };
  }
  const m3 = COLS_RE.exec(s);
  if (m3) {
    const c1 = nameToCol(m3[2]);
    const c2 = nameToCol(m3[4]);
    if (c1 < MAX_COLS && c2 < MAX_COLS) {
      return {
        len: m3[0].length,
        ref: { kind: 'cols', r1: 0, r2: MAX_ROWS - 1, c1, c2, ar1: false, ar2: false, ac1: m3[1] === '$', ac2: m3[3] === '$' },
      };
    }
  }
  const m4 = ROWS_RE.exec(s);
  if (m4) {
    const r1 = Number(m4[2]) - 1;
    const r2 = Number(m4[4]) - 1;
    if (r1 >= 0 && r2 >= 0 && r1 < MAX_ROWS && r2 < MAX_ROWS) {
      return {
        len: m4[0].length,
        ref: { kind: 'rows', r1, r2, c1: 0, c2: MAX_COLS - 1, ar1: m4[1] === '$', ar2: m4[3] === '$', ac1: false, ac2: false },
      };
    }
  }
  return null;
}

export function tokenize(src: string): Token[] {
  const toks: Token[] = [];
  let i = 0;
  const push = (type: TokType, len: number, extra: Partial<Token> = {}) => {
    toks.push({ type, text: src.slice(i, i + len), start: i, end: i + len, ...extra });
    i += len;
  };
  while (i < src.length) {
    const ch = src[i];
    const rest = src.slice(i);
    if (/\s/.test(ch)) {
      let j = i;
      while (j < src.length && /\s/.test(src[j])) j++;
      push('ws', j - i);
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let val = '';
      for (;;) {
        if (j >= src.length) {
          push('bad', src.length - i);
          break;
        }
        if (src[j] === '"') {
          if (src[j + 1] === '"') {
            val += '"';
            j += 2;
            continue;
          }
          j++;
          push('str', j - i, { value: val });
          break;
        }
        val += src[j++];
      }
      continue;
    }
    if (ch === '#') {
      const up = rest.toUpperCase();
      const code = ERROR_CODES.find((c) => up.startsWith(c));
      if (code) {
        push(code === '#REF!' ? 'referr' : 'err', code.length, { value: code });
        continue;
      }
      push('bad', 1);
      continue;
    }
    // Sheet-qualified reference
    const sq = SHEET_Q_RE.exec(rest) ?? SHEET_RE.exec(rest);
    if (sq) {
      const sheet = sq[0].startsWith("'") ? sq[1].replace(/''/g, "'") : sq[1];
      const after = rest.slice(sq[0].length);
      const r = readRef(after);
      if (r) {
        push('ref', sq[0].length + r.len, { ref: { ...r.ref, sheet } });
        continue;
      }
      if (after.toUpperCase().startsWith('#REF!')) {
        push('referr', sq[0].length + 5, { value: '#REF!' });
        continue;
      }
    }
    if (ch === '$' || /[A-Za-z0-9]/.test(ch)) {
      const r = readRef(rest);
      if (r) {
        push('ref', r.len, { ref: r.ref });
        continue;
      }
    }
    const nm = NUM_RE.exec(rest);
    if (nm) {
      push('num', nm[0].length, { value: Number(nm[0]) });
      continue;
    }
    const id = IDENT_RE.exec(rest);
    if (id) {
      let j = i + id[0].length;
      while (j < src.length && src[j] === ' ') j++;
      if (src[j] === '(') {
        push('func', id[0].length, { value: id[0].toUpperCase() });
        continue;
      }
      const up = id[0].toUpperCase();
      if (up === 'TRUE' || up === 'FALSE') {
        push('bool', id[0].length, { value: up === 'TRUE' });
        continue;
      }
      push('name', id[0].length, { value: id[0] });
      continue;
    }
    const two = rest.slice(0, 2);
    if (two === '<=' || two === '>=' || two === '<>') {
      push('op', 2);
      continue;
    }
    if ('+-*/^&=<>%:'.includes(ch)) {
      push('op', 1);
      continue;
    }
    if (ch === '(') { push('lp', 1); continue; }
    if (ch === ')') { push('rp', 1); continue; }
    if (ch === ',') { push('comma', 1); continue; }
    if (ch === ';') { push('semi', 1); continue; }
    if (ch === '{') { push('lb', 1); continue; }
    if (ch === '}') { push('rb', 1); continue; }
    push('bad', 1);
  }
  return toks;
}

// ---------------------------------------------------------------- AST

export type Node =
  | { t: 'num'; v: number }
  | { t: 'str'; v: string }
  | { t: 'bool'; v: boolean }
  | { t: 'err'; v: ErrorCode }
  | { t: 'ref'; ref: RefInfo }
  | { t: 'name'; name: string }
  | { t: 'fn'; name: string; args: Node[] }
  | { t: 'un'; op: '-' | '+'; a: Node }
  | { t: 'pct'; a: Node }
  | { t: 'bin'; op: string; a: Node; b: Node }
  | { t: 'arr'; rows: Node[][] }
  | { t: 'missing' };

export class ParseError extends Error {}

const BIN_PREC: Record<string, number> = {
  '=': 1, '<>': 1, '<': 1, '>': 1, '<=': 1, '>=': 1,
  '&': 2,
  '+': 3, '-': 3,
  '*': 4, '/': 4,
  '^': 5,
  ':': 8,
};
const PCT_PREC = 6;
const UNARY_PREC = 7;

/** Parse formula text (without the leading '='). Throws ParseError. */
export function parseFormula(src: string): Node {
  const toks = tokenize(src).filter((t) => t.type !== 'ws');
  let p = 0;
  const peek = () => toks[p];
  const next = () => toks[p++];
  const expect = (type: TokType, what: string) => {
    const t = next();
    if (!t || t.type !== type) throw new ParseError(`Expected ${what}`);
    return t;
  };

  function parsePrefix(): Node {
    const t = next();
    if (!t) throw new ParseError('Unexpected end of formula');
    switch (t.type) {
      case 'num':
        return { t: 'num', v: t.value as number };
      case 'str':
        return { t: 'str', v: t.value as string };
      case 'bool':
        return { t: 'bool', v: t.value as boolean };
      case 'err':
      case 'referr':
        return { t: 'err', v: t.value as ErrorCode };
      case 'ref':
        return { t: 'ref', ref: t.ref! };
      case 'name':
        return { t: 'name', name: t.value as string };
      case 'func': {
        expect('lp', '(');
        const args: Node[] = [];
        if (peek()?.type === 'rp') {
          next();
          return { t: 'fn', name: t.value as string, args };
        }
        for (;;) {
          const pk = peek();
          if (pk && (pk.type === 'comma' || pk.type === 'rp')) args.push({ t: 'missing' });
          else args.push(parseExpr(0));
          const sep = next();
          if (!sep) throw new ParseError('Missing )');
          if (sep.type === 'rp') break;
          if (sep.type !== 'comma') throw new ParseError(`Unexpected "${sep.text}"`);
        }
        return { t: 'fn', name: t.value as string, args };
      }
      case 'lp': {
        const e = parseExpr(0);
        expect('rp', ')');
        return e;
      }
      case 'lb': {
        const rows: Node[][] = [[]];
        for (;;) {
          const e = parsePrefixConst();
          rows[rows.length - 1].push(e);
          const sep = next();
          if (!sep) throw new ParseError('Missing }');
          if (sep.type === 'rb') break;
          if (sep.type === 'semi') rows.push([]);
          else if (sep.type !== 'comma') throw new ParseError(`Unexpected "${sep.text}" in array`);
        }
        const w = rows[0].length;
        if (rows.some((r) => r.length !== w)) throw new ParseError('Array rows must have equal length');
        return { t: 'arr', rows };
      }
      case 'op':
        if (t.text === '-' || t.text === '+') return { t: 'un', op: t.text, a: parseExpr(UNARY_PREC) };
        throw new ParseError(`Unexpected operator "${t.text}"`);
      default:
        throw new ParseError(`Unexpected "${t.text}"`);
    }
  }

  function parsePrefixConst(): Node {
    const t = peek();
    if (t?.type === 'op' && t.text === '-') {
      next();
      const n = next();
      if (n?.type !== 'num') throw new ParseError('Array constants must be values');
      return { t: 'num', v: -(n.value as number) };
    }
    const n = next();
    if (!n) throw new ParseError('Missing }');
    if (n.type === 'num') return { t: 'num', v: n.value as number };
    if (n.type === 'str') return { t: 'str', v: n.value as string };
    if (n.type === 'bool') return { t: 'bool', v: n.value as boolean };
    if (n.type === 'err') return { t: 'err', v: n.value as ErrorCode };
    throw new ParseError('Array constants must be values');
  }

  function parseExpr(minPrec: number): Node {
    let left = parsePrefix();
    for (;;) {
      const t = peek();
      if (!t || t.type !== 'op') break;
      if (t.text === '%') {
        if (PCT_PREC < minPrec) break;
        next();
        left = { t: 'pct', a: left };
        continue;
      }
      const prec = BIN_PREC[t.text];
      if (prec === undefined || prec <= minPrec) break;
      next();
      const right = parseExpr(prec);
      left = { t: 'bin', op: t.text, a: left, b: right };
    }
    return left;
  }

  if (toks.length === 0) throw new ParseError('Empty formula');
  const bad = toks.find((t) => t.type === 'bad');
  if (bad) throw new ParseError(`Unexpected "${bad.text}"`);
  const ast = parseExpr(0);
  if (p < toks.length) throw new ParseError(`Unexpected "${toks[p].text}"`);
  return ast;
}

// ---------------------------------------------------------------- reference text

export function refToText(ref: RefInfo): string {
  const pre = ref.sheet !== undefined ? quoteSheet(ref.sheet) + '!' : '';
  const d = (abs: boolean) => (abs ? '$' : '');
  if (ref.kind === 'cols') return `${pre}${d(ref.ac1)}${colToName(ref.c1)}:${d(ref.ac2)}${colToName(ref.c2)}`;
  if (ref.kind === 'rows') return `${pre}${d(ref.ar1)}${ref.r1 + 1}:${d(ref.ar2)}${ref.r2 + 1}`;
  const a = `${d(ref.ac1)}${colToName(ref.c1)}${d(ref.ar1)}${ref.r1 + 1}`;
  if (ref.kind === 'cell') return pre + a;
  return `${pre}${a}:${d(ref.ac2)}${colToName(ref.c2)}${d(ref.ar2)}${ref.r2 + 1}`;
}

/**
 * Rewrite every reference token in a formula, preserving all other text.
 * `fn` returns a replacement RefInfo, `null` for #REF!, or `undefined` to keep it.
 */
export function rewriteRefs(src: string, fn: (ref: RefInfo) => RefInfo | null | undefined): string {
  const toks = tokenize(src);
  let out = '';
  let changed = false;
  for (const t of toks) {
    if (t.type === 'ref') {
      const r = fn(t.ref!);
      if (r === undefined) out += t.text;
      else {
        changed = true;
        out += r === null ? (t.ref!.sheet !== undefined ? quoteSheet(t.ref!.sheet) + '!#REF!' : '#REF!') : refToText(r);
      }
    } else out += t.text;
  }
  return changed ? out : src;
}

/** Shift relative parts of references by (dr, dc), as when copying a formula. */
export function shiftFormula(src: string, dr: number, dc: number): string {
  if (dr === 0 && dc === 0) return src;
  return rewriteRefs(src, (ref) => {
    const r = { ...ref };
    if (ref.kind !== 'cols') {
      if (!ref.ar1) r.r1 += dr;
      if (!ref.ar2) r.r2 += dr;
    }
    if (ref.kind !== 'rows') {
      if (!ref.ac1) r.c1 += dc;
      if (!ref.ac2) r.c2 += dc;
    }
    if (r.r1 < 0 || r.r2 < 0 || r.c1 < 0 || r.c2 < 0 || r.r1 >= MAX_ROWS || r.r2 >= MAX_ROWS || r.c1 >= MAX_COLS || r.c2 >= MAX_COLS)
      return null;
    return r;
  });
}

/** All references in a formula (used for highlighting while editing). */
export function formulaRefs(src: string): { ref: RefInfo; start: number; end: number }[] {
  return tokenize(src)
    .filter((t) => t.type === 'ref')
    .map((t) => ({ ref: t.ref!, start: t.start, end: t.end }));
}

export { MAX_ROWS, MAX_COLS };

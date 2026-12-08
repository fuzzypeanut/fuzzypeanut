// Core value types shared by the calculation engine, model and UI.

export type ErrorCode =
  | '#NULL!'
  | '#DIV/0!'
  | '#VALUE!'
  | '#REF!'
  | '#NAME?'
  | '#NUM!'
  | '#N/A'
  | '#SPILL!'
  | '#CALC!'
  | '#ERROR!';

export const ERROR_CODES: ErrorCode[] = [
  '#NULL!', '#DIV/0!', '#VALUE!', '#REF!', '#NAME?', '#NUM!', '#N/A', '#SPILL!', '#CALC!', '#ERROR!',
];

/** A spreadsheet error value. `message` explains the cause in the UI tooltip. */
export class FormulaError {
  constructor(public readonly code: ErrorCode, public readonly message?: string) {}
  toString(): string {
    return this.code;
  }
}

export const err = (code: ErrorCode, message?: string) => new FormulaError(code, message);
export const isError = (v: unknown): v is FormulaError => v instanceof FormulaError;

/** A single cell value. `null` means the cell is empty. */
export type Scalar = number | string | boolean | null | FormulaError;

/** A 2D array of scalars (row-major). */
export type Matrix = Scalar[][];

/** A rectangular reference to cells on a sheet (0-based, inclusive). */
export class RefValue {
  constructor(
    public readonly sheetId: string,
    public readonly r1: number,
    public readonly c1: number,
    public readonly r2: number,
    public readonly c2: number,
  ) {}
  get rows() {
    return this.r2 - this.r1 + 1;
  }
  get cols() {
    return this.c2 - this.c1 + 1;
  }
  get isSingle() {
    return this.r1 === this.r2 && this.c1 === this.c2;
  }
}

/** Anything an expression can evaluate to. */
export type Value = Scalar | Matrix | RefValue;

export const isMatrix = (v: Value): v is Matrix => Array.isArray(v);
export const isRef = (v: Value): v is RefValue => v instanceof RefValue;

export const MAX_ROWS = 1_048_576;
export const MAX_COLS = 16_384;

export interface Rect {
  r1: number;
  c1: number;
  r2: number;
  c2: number;
}

export interface CellAddr {
  row: number;
  col: number;
}

/** Column index (0-based) → letters. */
export function colToName(col: number): string {
  let s = '';
  let n = col + 1;
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/** Column letters → 0-based index, or -1. */
export function nameToCol(name: string): number {
  let n = 0;
  const up = name.toUpperCase();
  for (let i = 0; i < up.length; i++) {
    const code = up.charCodeAt(i);
    if (code < 65 || code > 90) return -1;
    n = n * 26 + (code - 64);
  }
  return n - 1;
}

export function cellName(row: number, col: number): string {
  return colToName(col) + (row + 1);
}

export function rectName(r: Rect): string {
  if (r.r1 === r.r2 && r.c1 === r.c2) return cellName(r.r1, r.c1);
  return `${cellName(r.r1, r.c1)}:${cellName(r.r2, r.c2)}`;
}

/** Quote a sheet name for use in a formula when needed. */
export function quoteSheet(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_.]*$/.test(name) && !/^[A-Za-z]{1,3}\d+$/.test(name)
    ? name
    : `'${name.replace(/'/g, "''")}'`;
}

export function normRect(r: Rect): Rect {
  return {
    r1: Math.min(r.r1, r.r2),
    c1: Math.min(r.c1, r.c2),
    r2: Math.max(r.r1, r.r2),
    c2: Math.max(r.c1, r.c2),
  };
}

export function rectContains(r: Rect, row: number, col: number): boolean {
  return row >= r.r1 && row <= r.r2 && col >= r.c1 && col <= r.c2;
}

export function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.r1 <= b.r2 && b.r1 <= a.r2 && a.c1 <= b.c2 && b.c1 <= a.c2;
}

/** Numeric key for a cell within one sheet. */
export const cellKey = (row: number, col: number) => row * MAX_COLS + col;
export const keyRow = (key: number) => Math.floor(key / MAX_COLS);
export const keyCol = (key: number) => key % MAX_COLS;

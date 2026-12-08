// Workbook model types. All persisted shapes are plain JSON.
import type { Rect } from '../engine/types';

export type BorderStyle = 'thin' | 'medium' | 'thick' | 'dashed' | 'dotted' | 'double';
export interface Border {
  style: BorderStyle;
  color: string;
}

export interface CellStyle {
  font?: string;
  size?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  color?: string;
  fill?: string;
  halign?: 'left' | 'center' | 'right';
  valign?: 'top' | 'middle' | 'bottom';
  wrap?: boolean;
  fmt?: string;
  borders?: { top?: Border; right?: Border; bottom?: Border; left?: Border };
}

/** One cell. Immutable: replace the object to change it. */
export interface Cell {
  v?: number | string | boolean | null;
  f?: string;
  s?: CellStyle;
  note?: string;
}

export type CondRuleType =
  | 'gt' | 'gte' | 'lt' | 'lte' | 'eq' | 'neq' | 'between' | 'notBetween'
  | 'textContains' | 'textNotContains' | 'textStarts' | 'textEnds'
  | 'empty' | 'notEmpty' | 'formula' | 'colorScale';

export interface CondFormat {
  id: string;
  ranges: Rect[];
  type: CondRuleType;
  values: string[]; // operands (numbers/text) or formula text (without '=')
  style: Pick<CellStyle, 'bold' | 'italic' | 'underline' | 'strike' | 'color' | 'fill'>;
  scale?: { min: string; mid?: string; max: string };
}

export type ValidationType = 'list' | 'listRange' | 'number' | 'textContains' | 'date' | 'checkbox' | 'formula';

export interface Validation {
  id: string;
  ranges: Rect[];
  type: ValidationType;
  op?: 'between' | 'notBetween' | 'gt' | 'gte' | 'lt' | 'lte' | 'eq' | 'neq';
  values: string[]; // list items, operands, range text or formula
  strict: boolean; // reject invalid input (otherwise show a warning)
  showDropdown?: boolean;
  help?: string;
}

export type ChartType = 'column' | 'bar' | 'line' | 'area' | 'pie' | 'scatter';

export interface Chart {
  id: string;
  type: ChartType;
  range: string; // A1 range text, may include a sheet name
  title: string;
  headers: boolean; // first row = series names
  labels: boolean; // first column = category labels
  legend: 'right' | 'bottom' | 'none';
  stacked?: boolean;
  x: number; // position in sheet pixels (zoom 100%)
  y: number;
  w: number;
  h: number;
  colors?: string[];
  xTitle?: string;
  yTitle?: string;
}

export interface FilterCriterion {
  hidden?: string[]; // display values to hide
  cond?: { type: CondRuleType; values: string[] };
}

export interface FilterState {
  rect: Rect;
  criteria: Record<number, FilterCriterion>; // by absolute column
  sort?: { col: number; asc: boolean };
}

export interface CommentMessage {
  id: string;
  author: string;
  text: string;
  time: number;
}
export interface CommentThread {
  id: string;
  row: number;
  col: number;
  resolved: boolean;
  messages: CommentMessage[];
}

export interface NamedRange {
  name: string;
  sheetId: string;
  rect: Rect;
}

export interface SheetMeta {
  merges: Rect[];
  condFormats: CondFormat[];
  validations: Validation[];
  charts: Chart[];
  filter: FilterState | null;
  comments: CommentThread[];
  frozen: { rows: number; cols: number };
  tabColor: string | null;
  gridlines: boolean;
  dims: { rows: number; cols: number };
  rowSizes: [number, number][];
  colSizes: [number, number][];
  hiddenRows: number[];
  hiddenCols: number[];
}

export interface SheetJSON {
  id: string;
  name: string;
  cells: [number, number, Cell][];
  meta: SheetMeta;
}

export interface WorkbookJSON {
  format: 'fuzzypeanut-sheets';
  version: 1;
  title: string;
  sheets: SheetJSON[];
  names: NamedRange[];
  activeSheet?: string;
}

/** Serializable editing operation. Applying one returns the ops that undo it. */
export type Op =
  | { t: 'cell'; s: string; r: number; c: number; cell: Cell | null }
  | { t: 'size'; s: string; axis: 'row' | 'col'; i: number; size: number | null }
  | { t: 'hide'; s: string; axis: 'row' | 'col'; i: number; hidden: boolean }
  | { t: 'insert'; s: string; axis: 'row' | 'col'; i: number; n: number }
  | { t: 'delete'; s: string; axis: 'row' | 'col'; i: number; n: number }
  | { t: 'meta'; s: string; key: keyof SheetMeta; value: unknown }
  | { t: 'addSheet'; sheet: SheetJSON; index: number }
  | { t: 'removeSheet'; s: string }
  | { t: 'renameSheet'; s: string; name: string }
  | { t: 'moveSheet'; s: string; index: number }
  | { t: 'name'; name: string; def: NamedRange | null }
  | { t: 'title'; title: string };

/** Deep copy of JSON-compatible data. Works on reactive proxies (unlike structuredClone). */
export function clone<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

export const DEFAULT_ROW_HEIGHT = 21;
export const DEFAULT_COL_WIDTH = 100;
export const DEFAULT_ROWS = 1000;
export const DEFAULT_COLS = 26;
export const DEFAULT_FONT = 'Arial';
export const DEFAULT_FONT_SIZE = 10;

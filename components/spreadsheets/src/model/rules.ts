// Conditional formatting and data validation evaluation.
import { evaluateAt } from '../engine/engine';
import { parseFormula, type Node } from '../engine/parser';
import { textToNumber } from '../engine/format';
import { toBool } from '../engine/functions/registry';
import { isError, rectContains, type Rect, type Scalar } from '../engine/types';
import { parseRangeRef } from './a1';
import { matchesCondition } from './conditions';
import type { Workbook } from './workbook';
import type { Sheet } from './sheet';
import type { CellStyle, CondFormat, Validation } from './types';

const astCache = new Map<string, Node | null>();
function compile(f: string): Node | null {
  let a = astCache.get(f);
  if (a === undefined) {
    try {
      a = parseFormula(f.replace(/^=/, ''));
    } catch {
      a = null;
    }
    astCache.set(f, a);
  }
  return a;
}

function anchorOf(ranges: Rect[]): { r: number; c: number } {
  return { r: Math.min(...ranges.map((x) => x.r1)), c: Math.min(...ranges.map((x) => x.c1)) };
}

function hexToRgb(h: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(h.trim());
  const n = m ? parseInt(m[1], 16) : 0;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function mix(a: string, b: string, t: number): string {
  const x = hexToRgb(a), y = hexToRgb(b);
  return '#' + x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, '0')).join('');
}

export type CFStyle = Pick<CellStyle, 'bold' | 'italic' | 'underline' | 'strike' | 'color' | 'fill'>;

/** Evaluates conditional formatting for cells; caches per workbook version. */
export class CondFormatter {
  private scaleCache = new Map<string, { min: number; max: number; mid: number }>();
  private version = -1;

  constructor(private wb: Workbook) {}

  reset(version: number) {
    if (version !== this.version) {
      this.scaleCache.clear();
      this.version = version;
    }
  }

  styleFor(sheet: Sheet, row: number, col: number): CFStyle | null {
    const list = sheet.meta.condFormats;
    if (!list.length) return null;
    for (const cf of list) {
      if (!cf.ranges.some((r) => rectContains(r, row, col))) continue;
      const st = this.apply(sheet, cf, row, col);
      if (st) return st; // first matching rule wins
    }
    return null;
  }

  private apply(sheet: Sheet, cf: CondFormat, row: number, col: number): CFStyle | null {
    const v = this.wb.value(sheet.id, row, col);
    if (cf.type === 'colorScale') {
      if (typeof v !== 'number' || !cf.scale) return null;
      const s = this.scale(sheet, cf);
      if (s.max === s.min) return { fill: cf.scale.max };
      if (cf.scale.mid) {
        if (v <= s.mid) return { fill: mix(cf.scale.min, cf.scale.mid, (v - s.min) / Math.max(1e-12, s.mid - s.min)) };
        return { fill: mix(cf.scale.mid, cf.scale.max, (v - s.mid) / Math.max(1e-12, s.max - s.mid)) };
      }
      return { fill: mix(cf.scale.min, cf.scale.max, (v - s.min) / (s.max - s.min)) };
    }
    if (cf.type === 'formula') {
      const ast = compile(cf.values[0] ?? '');
      if (!ast) return null;
      const a = anchorOf(cf.ranges);
      const res = evaluateAt(this.wb.engine, ast, sheet.id, row, col, row - a.r, col - a.c);
      const b = isError(res) ? false : toBool(res);
      return b === true ? cf.style : null;
    }
    const text = this.wb.displayText(sheet.id, row, col);
    return matchesCondition(cf.type, cf.values, v, text) ? cf.style : null;
  }

  private scale(sheet: Sheet, cf: CondFormat) {
    let s = this.scaleCache.get(cf.id);
    if (s) return s;
    let min = Infinity, max = -Infinity;
    const nums: number[] = [];
    const used = sheet.usedBounds();
    for (const r of cf.ranges)
      for (let i = r.r1; i <= Math.min(r.r2, used.rows - 1); i++)
        for (let j = r.c1; j <= Math.min(r.c2, used.cols - 1); j++) {
          const v = this.wb.value(sheet.id, i, j);
          if (typeof v === 'number') {
            nums.push(v);
            if (v < min) min = v;
            if (v > max) max = v;
          }
        }
    nums.sort((a, b) => a - b);
    const mid = nums.length ? (nums.length % 2 ? nums[nums.length >> 1] : (nums[nums.length / 2 - 1] + nums[nums.length / 2]) / 2) : 0;
    s = { min, max, mid };
    this.scaleCache.set(cf.id, s);
    return s;
  }
}

// ---------------------------------------------------------------- validation

export function validationAt(sheet: Sheet, row: number, col: number): Validation | undefined {
  for (const v of sheet.meta.validations) if (v.ranges.some((r) => rectContains(r, row, col))) return v;
  return undefined;
}

/** Items of a dropdown list rule. */
export function listItems(wb: Workbook, sheet: Sheet, rule: Validation): string[] {
  if (rule.type === 'list') return rule.values.filter((x) => x !== '');
  if (rule.type !== 'listRange') return [];
  const ref = parseRangeRef(rule.values[0] ?? '');
  if (!ref) return [];
  const sid = ref.sheet ? wb.sheetIdByName(ref.sheet) : sheet.id;
  if (!sid) return [];
  const out: string[] = [];
  const used = wb.sheet(sid).usedBounds();
  for (let r = ref.rect.r1; r <= Math.min(ref.rect.r2, used.rows - 1); r++)
    for (let c = ref.rect.c1; c <= Math.min(ref.rect.c2, used.cols - 1); c++) {
      const t = wb.displayText(sid, r, c);
      if (t !== '' && !out.includes(t)) out.push(t);
    }
  return out;
}

function cmp(op: Validation['op'], v: number, a: number, b: number): boolean {
  switch (op ?? 'between') {
    case 'between': return v >= Math.min(a, b) && v <= Math.max(a, b);
    case 'notBetween': return v < Math.min(a, b) || v > Math.max(a, b);
    case 'gt': return v > a;
    case 'gte': return v >= a;
    case 'lt': return v < a;
    case 'lte': return v <= a;
    case 'eq': return v === a;
    case 'neq': return v !== a;
  }
  return true;
}

/** Is a value valid under a rule? Empty values are always valid. */
export function isValid(wb: Workbook, sheet: Sheet, rule: Validation, row: number, col: number, value: Scalar, text: string): boolean {
  if (value === null || value === '') return true;
  switch (rule.type) {
    case 'list':
    case 'listRange':
      return listItems(wb, sheet, rule).some((x) => x.toLowerCase() === text.toLowerCase());
    case 'checkbox':
      return typeof value === 'boolean';
    case 'number': {
      if (typeof value !== 'number') return false;
      const a = textToNumber(rule.values[0] ?? '') ?? 0;
      const b = textToNumber(rule.values[1] ?? '') ?? 0;
      return cmp(rule.op, value, a, b);
    }
    case 'date': {
      if (typeof value !== 'number') return false;
      const a = textToNumber(rule.values[0] ?? '') ?? 0;
      const b = textToNumber(rule.values[1] ?? '') ?? 0;
      return cmp(rule.op, Math.floor(value), a, b);
    }
    case 'textContains':
      return text.toLowerCase().includes((rule.values[0] ?? '').toLowerCase());
    case 'formula': {
      const ast = compile(rule.values[0] ?? '');
      if (!ast) return true;
      const a = anchorOf(rule.ranges);
      const r = evaluateAt(wb.engine, ast, sheet.id, row, col, row - a.r, col - a.c);
      return r === true || (typeof r === 'number' && r !== 0);
    }
  }
  return true;
}

export function describeRule(rule: Validation): string {
  switch (rule.type) {
    case 'list': return `Value must be one of: ${rule.values.join(', ')}`;
    case 'listRange': return `Value must be in the range ${rule.values[0]}`;
    case 'checkbox': return 'Value must be TRUE or FALSE (checkbox)';
    case 'number': return `Value must be a number ${opText(rule)}`;
    case 'date': return `Value must be a date ${opText(rule)}`;
    case 'textContains': return `Text must contain "${rule.values[0]}"`;
    case 'formula': return `Custom formula =${rule.values[0]} must be true`;
  }
}

function opText(rule: Validation): string {
  const [a, b] = rule.values;
  switch (rule.op ?? 'between') {
    case 'between': return `between ${a} and ${b}`;
    case 'notBetween': return `not between ${a} and ${b}`;
    case 'gt': return `greater than ${a}`;
    case 'gte': return `greater than or equal to ${a}`;
    case 'lt': return `less than ${a}`;
    case 'lte': return `less than or equal to ${a}`;
    case 'eq': return `equal to ${a}`;
    case 'neq': return `not equal to ${a}`;
  }
  return '';
}

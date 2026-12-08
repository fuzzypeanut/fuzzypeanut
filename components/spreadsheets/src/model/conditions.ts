// Shared condition matching for conditional formatting, filters and validation.
import { textToNumber } from '../engine/format';
import { isError, type Scalar } from '../engine/types';
import type { CondRuleType } from './types';

function asNumber(s: string): number | null {
  const t = s.trim();
  if (t === '') return null;
  return textToNumber(t);
}

/** Does a value satisfy a simple (non-formula) condition? */
export function matchesCondition(type: CondRuleType, values: string[], v: Scalar, text: string): boolean {
  if (isError(v)) return false;
  const low = text.toLowerCase();
  const a = values[0] ?? '';
  const b = values[1] ?? '';
  switch (type) {
    case 'empty':
      return v === null || v === '';
    case 'notEmpty':
      return !(v === null || v === '');
    case 'textContains':
      return low.includes(a.toLowerCase());
    case 'textNotContains':
      return !low.includes(a.toLowerCase());
    case 'textStarts':
      return low.startsWith(a.toLowerCase());
    case 'textEnds':
      return low.endsWith(a.toLowerCase());
    case 'formula':
    case 'colorScale':
      return false;
  }
  const na = asNumber(a);
  const nb = asNumber(b);
  if (typeof v === 'number' && na !== null) {
    switch (type) {
      case 'gt': return v > na;
      case 'gte': return v >= na;
      case 'lt': return v < na;
      case 'lte': return v <= na;
      case 'eq': return v === na;
      case 'neq': return v !== na;
      case 'between': return nb !== null && v >= Math.min(na, nb) && v <= Math.max(na, nb);
      case 'notBetween': return nb !== null && (v < Math.min(na, nb) || v > Math.max(na, nb));
    }
  }
  if (type === 'eq') return low === a.toLowerCase() && v !== null;
  if (type === 'neq') return low !== a.toLowerCase();
  return false;
}

export const CONDITION_LABELS: Record<CondRuleType, string> = {
  empty: 'Is empty',
  notEmpty: 'Is not empty',
  textContains: 'Text contains',
  textNotContains: 'Text does not contain',
  textStarts: 'Text starts with',
  textEnds: 'Text ends with',
  gt: 'Greater than',
  gte: 'Greater than or equal to',
  lt: 'Less than',
  lte: 'Less than or equal to',
  eq: 'Is equal to',
  neq: 'Is not equal to',
  between: 'Is between',
  notBetween: 'Is not between',
  formula: 'Custom formula is',
  colorScale: 'Color scale',
};

export function operandCount(type: CondRuleType): number {
  if (type === 'empty' || type === 'notEmpty' || type === 'colorScale') return 0;
  if (type === 'between' || type === 'notBetween') return 2;
  return 1;
}

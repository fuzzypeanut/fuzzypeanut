// Formula autocomplete and argument hints.
import { FUNCTIONS, type FnDef } from '../engine/functions/registry';
import '../engine/evaluator';

export interface Assist {
  /** Function name suggestions for the identifier being typed. */
  suggestions: FnDef[];
  prefixStart: number;
  /** Signature help for the enclosing function call. */
  hint: { fn: FnDef; arg: number } | null;
}

let sorted: FnDef[] | null = null;
function allFns(): FnDef[] {
  return (sorted ??= [...FUNCTIONS.values()].sort((a, b) => a.name.localeCompare(b.name)));
}

export function getAssist(text: string, caret: number): Assist | null {
  if (!text.startsWith('=')) return null;
  const before = text.slice(0, caret);
  // Ignore when inside a string literal.
  if ((before.match(/"/g) ?? []).length % 2 === 1) return null;
  const m = /(^|[=(,+\-*/^&<>:;{\s])([A-Za-z][A-Za-z0-9.]*)$/.exec(before);
  let suggestions: FnDef[] = [];
  let prefixStart = caret;
  if (m && !/^[A-Za-z]{1,3}\d+$/.test(m[2])) {
    const p = m[2].toUpperCase();
    prefixStart = caret - m[2].length;
    suggestions = allFns().filter((f) => f.name.startsWith(p) && f.name !== p).slice(0, 8);
    if (allFns().some((f) => f.name === p) && !suggestions.length) suggestions = [];
  }
  // Find the innermost unclosed function call.
  let depth = 0;
  let arg = 0;
  let hint: Assist['hint'] = null;
  let inStr = false;
  for (let i = before.length - 1; i >= 0; i--) {
    const ch = before[i];
    if (ch === '"') inStr = !inStr;
    if (inStr) continue;
    if (ch === ')') depth++;
    else if (ch === '(') {
      if (depth === 0) {
        const nm = /([A-Za-z][A-Za-z0-9.]*)\s*$/.exec(before.slice(0, i));
        const fn = nm ? FUNCTIONS.get(nm[1].toUpperCase()) : undefined;
        if (fn) hint = { fn, arg };
        break;
      }
      depth--;
    } else if (ch === ',' && depth === 0) arg++;
  }
  if (!suggestions.length && !hint) return null;
  return { suggestions, prefixStart, hint };
}

/** Split a syntax string into argument names for highlighting. */
export function syntaxParts(fn: FnDef): { name: string; args: string[] } {
  const m = /^([^(]+)\((.*)\)$/.exec(fn.syntax);
  if (!m) return { name: fn.name, args: [] };
  return { name: m[1], args: m[2] ? m[2].split(/,\s*/) : [] };
}

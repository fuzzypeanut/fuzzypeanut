// A1 address parsing for the name box, dialogs and range strings.
import { tokenize } from '../engine/parser';
import { normRect, quoteSheet, rectName, type Rect } from '../engine/types';

/** Parse "A1", "A1:B2", "A:A", "1:3" (no sheet). */
export function parseA1(text: string): Rect | null {
  const toks = tokenize(text.trim()).filter((t) => t.type !== 'ws');
  if (toks.length !== 1 || toks[0].type !== 'ref' || toks[0].ref!.sheet !== undefined) return null;
  const r = toks[0].ref!;
  return normRect({ r1: r.r1, c1: r.c1, r2: r.r2, c2: r.c2 });
}

/** Parse an optionally sheet-qualified range: "Sheet 2!A1:B5". */
export function parseRangeRef(text: string): { sheet?: string; rect: Rect } | null {
  const toks = tokenize(text.trim()).filter((t) => t.type !== 'ws');
  if (toks.length !== 1 || toks[0].type !== 'ref') return null;
  const r = toks[0].ref!;
  return { sheet: r.sheet, rect: normRect({ r1: r.r1, c1: r.c1, r2: r.r2, c2: r.c2 }) };
}

export function rangeText(rect: Rect, sheetName?: string): string {
  return (sheetName ? quoteSheet(sheetName) + '!' : '') + rectName(rect);
}

/** Absolute A1 text: $A$1:$B$2. */
export function absRangeText(rect: Rect, sheetName?: string): string {
  return rangeText(rect, sheetName).replace(/([A-Z]+)(\d+)/g, '$$$1$$$2');
}

export const NAME_RE = /^[A-Za-z_\\][A-Za-z0-9_.]*$/;

/** Is this a legal named-range name (not a cell address, not TRUE/FALSE)? */
export function validName(name: string): boolean {
  if (!NAME_RE.test(name) || name.length > 250) return false;
  if (/^[A-Za-z]{1,3}\d+$/.test(name)) return false;
  if (/^(TRUE|FALSE)$/i.test(name)) return false;
  if (/^R\d*C\d*$/i.test(name)) return false;
  return true;
}

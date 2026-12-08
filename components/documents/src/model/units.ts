/** Unit helpers. The document model stores lengths in points (1/72 in); the screen uses CSS px (1/96 in). */
export const PX_PER_PT = 96 / 72;
export const PT_PER_IN = 72;
export const PT_PER_CM = 72 / 2.54;

export const ptToPx = (pt: number) => pt * PX_PER_PT;
export const pxToPt = (px: number) => px / PX_PER_PT;

export function round(n: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

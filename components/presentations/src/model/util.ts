import type { ColorRef, FontRef, Theme } from './types';

let counter = 0;
/** Stable, collision-resistant id. Ids never change once assigned. */
export function uid(prefix = 'e'): string {
  counter = (counter + 1) % 1679616;
  const rnd = Math.floor(Math.random() * 2176782336).toString(36).padStart(6, '0');
  return `${prefix}_${Date.now().toString(36)}${counter.toString(36).padStart(4, '0')}${rnd}`;
}

export const THEME_COLOR_KEYS = [
  'dk1', 'lt1', 'dk2', 'lt2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink',
] as const;

export function resolveColor(c: ColorRef | null | undefined, theme: Theme, fallback = 'transparent'): string {
  if (typeof c !== 'string') return fallback;
  const value = c.startsWith('theme:') ? theme.colors[c.slice(6) as keyof Theme['colors']] : c;
  return typeof value === 'string' && /^(?:#[0-9a-f]{3,8}|transparent)$/i.test(value) ? value : fallback;
}

export function resolveFont(f: FontRef | null | undefined, theme: Theme): string {
  if (!f || f === 'theme:body') return theme.fonts.body;
  if (f === 'theme:heading') return theme.fonts.heading;
  return f;
}

/** CSS font-family list with sensible fallbacks. */
export function cssFontFamily(family: string): string {
  family = typeof family === 'string' ? family.replace(/[^\p{L}\p{N} .,_-]/gu, '').slice(0, 120) : '';
  const generic = /mono|courier|code/i.test(family)
    ? 'monospace'
    : /serif|times|georgia|garamond|merriweather|playfair|cambria/i.test(family) && !/sans/i.test(family)
      ? 'serif'
      : 'sans-serif';
  return `"${family.replace(/"/g, '')}", ${generic}`;
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

export function hexToRgb(hex: string): [number, number, number] {
  let h = hex.replace('#', '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const n = parseInt(h.slice(0, 6), 16);
  if (Number.isNaN(n)) return [0, 0, 0];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgbToHex(r: number, g: number, b: number): string {
  const c = (v: number) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}

/** Lighten (amount > 0) or darken (amount < 0) a hex colour; amount in -1..1. */
export function shade(hex: string, amount: number): string {
  const [r, g, b] = hexToRgb(hex);
  if (amount >= 0) return rgbToHex(r + (255 - r) * amount, g + (255 - g) * amount, b + (255 - b) * amount);
  return rgbToHex(r * (1 + amount), g * (1 + amount), b * (1 + amount));
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

export function deepClone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v));
}

export function safeUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const u = url.trim();
  if (/^(https?:|mailto:|tel:|#slide=)/i.test(u)) return u;
  if (/^[\w.-]+\.[a-z]{2,}(\/|$)/i.test(u)) return 'https://' + u;
  return null;
}

/** Embedded images must stay local to the presentation. */
export function isEmbeddedRaster(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 24 * 1024 * 1024
    && /^data:image\/(?:png|jpeg|gif|webp|bmp);base64,[A-Za-z0-9+/]+={0,2}$/i.test(value);
}

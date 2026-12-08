/**
 * Fonts and named paragraph styles. Fonts use locally installed faces with metric-compatible
 * open fallbacks (Liberation, Carlito, Caladea) so no web-font service is needed.
 */
export interface FontChoice {
  name: string;
  stack: string;
}

export const FONTS: FontChoice[] = [
  { name: 'Arial', stack: 'Arial, "Liberation Sans", Helvetica, sans-serif' },
  { name: 'Calibri', stack: 'Calibri, Carlito, "Segoe UI", sans-serif' },
  { name: 'Cambria', stack: 'Cambria, Caladea, Georgia, serif' },
  { name: 'Comic Sans MS', stack: '"Comic Sans MS", "Comic Neue", cursive' },
  { name: 'Courier New', stack: '"Courier New", "Liberation Mono", Courier, monospace' },
  { name: 'Georgia', stack: 'Georgia, "DejaVu Serif", serif' },
  { name: 'Helvetica', stack: 'Helvetica, Arial, "Liberation Sans", sans-serif' },
  { name: 'Tahoma', stack: 'Tahoma, "DejaVu Sans", Verdana, sans-serif' },
  { name: 'Times New Roman', stack: '"Times New Roman", "Liberation Serif", Times, serif' },
  { name: 'Trebuchet MS', stack: '"Trebuchet MS", "DejaVu Sans", sans-serif' },
  { name: 'Verdana', stack: 'Verdana, "DejaVu Sans", sans-serif' },
  { name: 'Sans Serif', stack: 'system-ui, sans-serif' },
  { name: 'Serif', stack: 'serif' },
  { name: 'Monospace', stack: 'ui-monospace, monospace' },
];

export const DEFAULT_FONT = 'Arial';
export const DEFAULT_FONT_SIZE = 11;
export const FONT_SIZES = [8, 9, 10, 11, 12, 14, 18, 24, 30, 36, 48, 60, 72, 96];
export const MIN_FONT_SIZE = 1;
export const MAX_FONT_SIZE = 400;

export function fontStack(name: string | null | undefined): string {
  if (!name) return FONTS[0].stack;
  const f = FONTS.find((x) => x.name === name);
  return f ? f.stack : `"${name.replace(/"/g, '')}", ${FONTS[0].stack}`;
}

/** Named paragraph styles. Lengths in pt. */
export type ParagraphStyleId = 'normal' | 'title' | 'subtitle' | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';

export interface ParagraphStyleDef {
  id: ParagraphStyleId;
  label: string;
  tag: string;
  fontSize: number;
  bold?: boolean;
  italic?: boolean;
  color?: string;
  spaceBefore: number;
  spaceAfter: number;
  /** Outline level (0 = title, 1–6 headings); undefined = not in outline. */
  outlineLevel?: number;
  shortcut?: string;
}

export const PARAGRAPH_STYLES: ParagraphStyleDef[] = [
  { id: 'normal', label: 'Normal text', tag: 'p', fontSize: 11, spaceBefore: 0, spaceAfter: 0, shortcut: 'Mod-Alt-0' },
  { id: 'title', label: 'Title', tag: 'p', fontSize: 26, spaceBefore: 0, spaceAfter: 3, outlineLevel: 0 },
  { id: 'subtitle', label: 'Subtitle', tag: 'p', fontSize: 15, color: '#5b6270', spaceBefore: 0, spaceAfter: 16 },
  { id: 'h1', label: 'Heading 1', tag: 'h1', fontSize: 20, spaceBefore: 20, spaceAfter: 6, outlineLevel: 1, shortcut: 'Mod-Alt-1' },
  { id: 'h2', label: 'Heading 2', tag: 'h2', fontSize: 16, spaceBefore: 18, spaceAfter: 6, outlineLevel: 2, shortcut: 'Mod-Alt-2' },
  { id: 'h3', label: 'Heading 3', tag: 'h3', fontSize: 14, color: '#3d4148', spaceBefore: 16, spaceAfter: 4, outlineLevel: 3, shortcut: 'Mod-Alt-3' },
  { id: 'h4', label: 'Heading 4', tag: 'h4', fontSize: 12, color: '#5b6270', spaceBefore: 14, spaceAfter: 4, outlineLevel: 4, shortcut: 'Mod-Alt-4' },
  { id: 'h5', label: 'Heading 5', tag: 'h5', fontSize: 11, color: '#5b6270', spaceBefore: 12, spaceAfter: 4, outlineLevel: 5, shortcut: 'Mod-Alt-5' },
  { id: 'h6', label: 'Heading 6', tag: 'h6', fontSize: 11, italic: true, color: '#5b6270', spaceBefore: 12, spaceAfter: 4, outlineLevel: 6, shortcut: 'Mod-Alt-6' },
];

export function styleDef(id: string | null | undefined): ParagraphStyleDef {
  return PARAGRAPH_STYLES.find((s) => s.id === id) ?? PARAGRAPH_STYLES[0];
}

export const LINE_SPACINGS = [
  { value: 1, label: 'Single' },
  { value: 1.15, label: '1.15' },
  { value: 1.5, label: '1.5' },
  { value: 2, label: 'Double' },
];
export const DEFAULT_LINE_HEIGHT = 1.15;

/** One indent step: 0.5 inch. */
export const INDENT_STEP = 36;

export const BULLET_STYLES = [
  { id: 'disc', label: '● ○ ■' },
  { id: 'arrow', label: '➢ ○ ■' },
  { id: 'dash', label: '– – –' },
  { id: 'star', label: '★ ○ ■' },
] as const;

export const NUMBER_STYLES = [
  { id: 'decimal', label: '1. a. i.' },
  { id: 'upper-alpha', label: 'A. B. C.' },
  { id: 'lower-alpha', label: 'a. b. c.' },
  { id: 'upper-roman', label: 'I. II. III.' },
  { id: 'lower-roman', label: 'i. ii. iii.' },
] as const;

/** CSS rules for the named paragraph styles, scoped under `scope`. Shared by the editor and HTML export. */
export function paragraphStyleRules(scope: string): string {
  return PARAGRAPH_STYLES.map((s) => {
    const sel = s.id === 'normal' ? `${scope} p` : s.tag === 'p' ? `${scope} p.fp-${s.id}` : `${scope} ${s.tag}`;
    return `${sel}{font-size:${s.fontSize}pt;font-weight:${s.bold ? 700 : 400};font-style:${s.italic ? 'italic' : 'normal'};${
      s.color ? `color:${s.color};` : ''
    }padding-top:${s.spaceBefore}pt;padding-bottom:${s.spaceAfter}pt;margin:0}`;
  }).join('\n');
}

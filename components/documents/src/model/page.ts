import { ptToPx } from './units';

/** Paper sizes in points, portrait orientation. */
export const PAPER_SIZES = {
  letter: { label: 'Letter (8.5" × 11")', width: 612, height: 792, units: 'in' },
  legal: { label: 'Legal (8.5" × 14")', width: 612, height: 1008, units: 'in' },
  tabloid: { label: 'Tabloid (11" × 17")', width: 792, height: 1224, units: 'in' },
  statement: { label: 'Statement (5.5" × 8.5")', width: 396, height: 612, units: 'in' },
  executive: { label: 'Executive (7.25" × 10.5")', width: 522, height: 756, units: 'in' },
  a3: { label: 'A3 (29.7 cm × 42 cm)', width: 841.89, height: 1190.55, units: 'cm' },
  a4: { label: 'A4 (21 cm × 29.7 cm)', width: 595.28, height: 841.89, units: 'cm' },
  a5: { label: 'A5 (14.8 cm × 21 cm)', width: 419.53, height: 595.28, units: 'cm' },
  b5: { label: 'B5 (17.6 cm × 25 cm)', width: 498.9, height: 708.66, units: 'cm' },
} as const;

export type PaperSizeId = keyof typeof PAPER_SIZES;
export type Orientation = 'portrait' | 'landscape';

export interface Margins {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** Page setup, stored on the document node (all lengths in pt). */
export interface PageSetup {
  size: PaperSizeId;
  orientation: Orientation;
  margins: Margins;
  /** Page background colour. */
  color: string;
}

/** A header or footer: three plain-text slots. Tokens: {page}, {pages}, {title}, {date}. */
export interface HeaderFooterContent {
  left: string;
  center: string;
  right: string;
}

export interface HeaderFooterSetup {
  header: HeaderFooterContent;
  footer: HeaderFooterContent;
  /** Use a separate header and footer (firstHeader/firstFooter) on the first page. */
  differentFirstPage: boolean;
  firstHeader: HeaderFooterContent;
  firstFooter: HeaderFooterContent;
  /** Number shown on the first page. */
  startNumber: number;
  /** Distance of header text from the top edge and footer text from the bottom edge, in pt. */
  headerMargin: number;
  footerMargin: number;
}

export const DEFAULT_PAGE: PageSetup = {
  size: 'letter',
  orientation: 'portrait',
  margins: { top: 72, right: 72, bottom: 72, left: 72 },
  color: '#ffffff',
};

export const emptyHeaderFooter = (): HeaderFooterContent => ({ left: '', center: '', right: '' });

export const DEFAULT_HEADER_FOOTER: HeaderFooterSetup = {
  header: emptyHeaderFooter(),
  footer: emptyHeaderFooter(),
  differentFirstPage: false,
  firstHeader: emptyHeaderFooter(),
  firstFooter: emptyHeaderFooter(),
  startNumber: 1,
  headerMargin: 36,
  footerMargin: 36,
};

/** Page geometry in CSS px (at 100% zoom). */
export interface PageGeometry {
  width: number;
  height: number;
  marginTop: number;
  marginRight: number;
  marginBottom: number;
  marginLeft: number;
  contentWidth: number;
  contentHeight: number;
}

export function pageDimensionsPt(page: PageSetup): { width: number; height: number } {
  const paper = PAPER_SIZES[page.size] ?? PAPER_SIZES.letter;
  return page.orientation === 'landscape'
    ? { width: paper.height, height: paper.width }
    : { width: paper.width, height: paper.height };
}

export function pageGeometry(page: PageSetup): PageGeometry {
  const { width, height } = pageDimensionsPt(page);
  const m = page.margins;
  const g = {
    width: ptToPx(width),
    height: ptToPx(height),
    marginTop: ptToPx(m.top),
    marginRight: ptToPx(m.right),
    marginBottom: ptToPx(m.bottom),
    marginLeft: ptToPx(m.left),
  };
  return {
    ...g,
    contentWidth: Math.max(48, g.width - g.marginLeft - g.marginRight),
    contentHeight: Math.max(48, g.height - g.marginTop - g.marginBottom),
  };
}

/** Validates margins against the paper; returns an error message or null. */
export function validateMargins(page: PageSetup): string | null {
  const { width, height } = pageDimensionsPt(page);
  const m = page.margins;
  if ([m.top, m.right, m.bottom, m.left].some((v) => !Number.isFinite(v) || v < 0)) return 'Margins must be zero or more.';
  if (m.left + m.right > width - 72) return 'Left and right margins leave less than 1 inch for text.';
  if (m.top + m.bottom > height - 72) return 'Top and bottom margins leave less than 1 inch for text.';
  return null;
}

export function measurementUnits(page: PageSetup): 'in' | 'cm' {
  return (PAPER_SIZES[page.size] ?? PAPER_SIZES.letter).units;
}

/** Replaces header/footer tokens. */
export function fillHeaderFooter(text: string, ctx: { page: number; pages: number; title: string; date: string }): string {
  return text
    .replaceAll('{page}', String(ctx.page))
    .replaceAll('{pages}', String(ctx.pages))
    .replaceAll('{title}', ctx.title)
    .replaceAll('{date}', ctx.date);
}

/** The header/footer content shown on a page (0-based index). */
export function headerFooterFor(hf: HeaderFooterSetup, pageIndex: number, region: 'header' | 'footer'): HeaderFooterContent {
  if (pageIndex === 0 && hf.differentFirstPage) return region === 'header' ? hf.firstHeader : hf.firstFooter;
  return region === 'header' ? hf.header : hf.footer;
}

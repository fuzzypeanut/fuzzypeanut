import type {
  ChartElement, ImageElement, Layout, LineElement, Master, Paragraph, PlaceholderKind, Presentation, RunStyle,
  ShapeElement, ShapeKind, Slide, SlideElement, Stroke, TableCell, TableElement, TextBody, Theme,
} from './types';
import { THEMES } from './themes';
import { uid } from './util';

export const SLIDE_SIZES: { id: string; label: string; w: number; h: number }[] = [
  { id: '16:9', label: 'Widescreen 16:9', w: 960, h: 540 },
  { id: '16:10', label: 'Widescreen 16:10', w: 960, h: 600 },
  { id: '4:3', label: 'Standard 4:3', w: 960, h: 720 },
  { id: 'a4', label: 'A4 landscape', w: 1123, h: 794 },
  { id: 'letter', label: 'Letter landscape', w: 1056, h: 816 },
];

export const noStroke = (): Stroke => ({ color: null, width: 1, dash: 'solid' });

export function paragraph(text = '', style: RunStyle = {}, extra: Partial<Paragraph> = {}): Paragraph {
  return { runs: [{ text, ...style }], ...extra };
}

export function textBody(paragraphs: Paragraph[] | string = '', opts: Partial<TextBody> = {}): TextBody {
  const paras = typeof paragraphs === 'string' ? paragraphs.split('\n').map((t) => paragraph(t)) : paragraphs;
  return {
    paragraphs: paras.length ? paras : [paragraph('')],
    vAlign: 'top',
    insets: [8, 10, 8, 10],
    autofit: 'none',
    wrap: true,
    defaults: { size: 18, color: 'theme:dk1', font: 'theme:body' },
    ...opts,
  };
}

const base = (x: number, y: number, w: number, h: number) => ({
  id: uid('el'), x, y, w, h, rotation: 0, opacity: 1,
});

export function createTextBox(x: number, y: number, w: number, h: number, text = ''): ShapeElement {
  return {
    ...base(x, y, w, h),
    type: 'shape', shape: 'rect', textBox: true, fill: null, stroke: noStroke(),
    text: textBody(text, { autofit: 'resize' }),
  };
}

export function createShape(kind: ShapeKind, x: number, y: number, w: number, h: number): ShapeElement {
  return {
    ...base(x, y, w, h),
    type: 'shape', shape: kind, fill: 'theme:accent1',
    stroke: noStroke(),
    text: textBody('', { vAlign: 'middle', defaults: { size: 16, color: '#ffffff', font: 'theme:body' }, paragraphs: [paragraph('', {}, { align: 'center' })] }),
  };
}

export function createLine(x1: number, y1: number, x2: number, y2: number, opts: Partial<LineElement> = {}): LineElement {
  return {
    ...base(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1)),
    type: 'line', flipH: x2 < x1, flipV: y2 < y1,
    stroke: { color: 'theme:dk1', width: 2, dash: 'solid' },
    startArrow: 'none', endArrow: 'none', ...opts,
  };
}

export function createImage(assetId: string, x: number, y: number, w: number, h: number): ImageElement {
  return {
    ...base(x, y, w, h), type: 'image', assetId, crop: { l: 0, t: 0, r: 0, b: 0 }, lockAspect: true, stroke: noStroke(),
  };
}

export function tableCell(text = '', opts: Partial<TableCell> = {}, style: RunStyle = {}): TableCell {
  return {
    text: textBody([paragraph(text, style)], { insets: [5, 7, 5, 7], defaults: { size: 14, color: 'theme:dk1', font: 'theme:body' } }),
    fill: null,
    ...opts,
  };
}

export function createTable(x: number, y: number, rows: number, cols: number, w = 480, data?: string[][]): TableElement {
  const rowH = 36;
  return {
    ...base(x, y, w, rows * rowH),
    type: 'table',
    colWidths: Array.from({ length: cols }, () => w / cols),
    rows: Array.from({ length: rows }, (_, r) => ({
      h: rowH,
      cells: Array.from({ length: cols }, (_, c) =>
        tableCell(data?.[r]?.[c] ?? '', r === 0 ? { fill: 'theme:accent1' } : r % 2 === 0 ? { fill: 'theme:lt2' } : {}, r === 0 ? { bold: true, color: '#ffffff' } : {})),
    })),
    borderColor: '#bdc1c6',
    borderWidth: 1,
  };
}

export function createChart(x: number, y: number, w = 480, h = 300, chartType: ChartElement['chartType'] = 'column'): ChartElement {
  return {
    ...base(x, y, w, h),
    type: 'chart', chartType, title: 'Chart title',
    categories: ['Q1', 'Q2', 'Q3', 'Q4'],
    series: [
      { name: 'Series 1', color: 'theme:accent1', values: [12, 19, 15, 24] },
      { name: 'Series 2', color: 'theme:accent2', values: [8, 11, 17, 14] },
    ],
    legend: true, dataLabels: false, textColor: 'theme:dk1', fontSize: 12,
  };
}

function placeholder(kind: PlaceholderKind, x: number, y: number, w: number, h: number, size: number, opts: Partial<TextBody> = {}, style: RunStyle = {}): ShapeElement {
  const isTitle = kind === 'title';
  return {
    ...base(x, y, w, h),
    type: 'shape', shape: 'rect', textBox: true, placeholder: kind, fill: null, stroke: noStroke(),
    text: textBody([paragraph('', {}, kind === 'body' ? { list: 'bullet', spaceAfter: 6 } : {})], {
      vAlign: isTitle ? 'bottom' : 'top',
      autofit: 'shrink',
      defaults: {
        size,
        color: kind === 'subtitle' ? 'theme:dk2' : 'theme:dk1',
        font: isTitle ? 'theme:heading' : 'theme:body',
        ...style,
      },
      ...opts,
    }),
  };
}

/** Standard layouts, generated for a slide size. */
export function standardLayouts(masterId: string, w: number, h: number): Layout[] {
  const m = Math.round(w * 0.06);
  const sx = (v: number) => Math.round((v / 960) * w);
  const sy = (v: number) => Math.round((v / 540) * h);
  const L = (name: string, elements: SlideElement[]): Layout => ({ id: uid('layout'), name, masterId, elements });
  return [
    L('Title slide', [
      placeholder('title', m, sy(150), w - 2 * m, sy(150), 48, { vAlign: 'bottom', paragraphs: [paragraph('', {}, { align: 'center' })] }, { bold: true }),
      placeholder('subtitle', m, sy(310), w - 2 * m, sy(70), 22, { paragraphs: [paragraph('', {}, { align: 'center' })] }),
    ]),
    L('Section header', [
      placeholder('title', m, sy(200), w - 2 * m, sy(110), 40, { vAlign: 'middle' }, { bold: true }),
      { ...createShape('rect', m, sy(320), sx(120), 6), fill: 'theme:accent1', name: 'Accent bar' },
    ]),
    L('Title and body', [
      placeholder('title', m, sy(28), w - 2 * m, sy(70), 32),
      placeholder('body', m, sy(112), w - 2 * m, h - sy(112) - sy(40), 18),
    ]),
    L('Title and two columns', [
      placeholder('title', m, sy(28), w - 2 * m, sy(70), 32),
      placeholder('body', m, sy(112), (w - 3 * m) / 2, h - sy(112) - sy(40), 18),
      placeholder('body', m * 2 + (w - 3 * m) / 2, sy(112), (w - 3 * m) / 2, h - sy(112) - sy(40), 18),
    ]),
    L('Title only', [placeholder('title', m, sy(28), w - 2 * m, sy(70), 32)]),
    L('Caption', [placeholder('body', m, h - sy(110), w - 2 * m, sy(70), 18, { vAlign: 'middle', paragraphs: [paragraph('')] })]),
    L('Main point', [placeholder('title', m * 2, sy(120), w - 4 * m, sy(300), 44, { vAlign: 'middle' })]),
    L('Big number', [
      placeholder('title', m, sy(90), w - 2 * m, sy(200), 120, { vAlign: 'bottom', paragraphs: [paragraph('', {}, { align: 'center' })] }, { color: 'theme:accent1', bold: true }),
      placeholder('body', m, sy(300), w - 2 * m, sy(100), 22, { paragraphs: [paragraph('', {}, { align: 'center' })] }),
    ]),
    L('Blank', []),
  ];
}

export function createMaster(): Master {
  return { id: uid('master'), name: 'Master', background: { color: 'theme:lt1' }, elements: [] };
}

/** Copy a layout's placeholders onto a fresh slide. */
export function slideFromLayout(layout: Layout): Slide {
  return {
    id: uid('slide'),
    layoutId: layout.id,
    elements: layout.elements
      .filter((e) => e.placeholder)
      .map((e) => ({ ...structuredCloneSafe(e), id: uid('el') })),
    background: null,
    notes: '',
    hidden: false,
    transition: { type: 'none', duration: 500 },
    animations: [],
  };
}

export function structuredCloneSafe<T>(v: T): T {
  return JSON.parse(JSON.stringify(v));
}

export function createPresentation(opts: { title?: string; theme?: Theme; size?: { w: number; h: number } } = {}): Presentation {
  const size = opts.size ?? { w: 960, h: 540 };
  const master = createMaster();
  const layouts = standardLayouts(master.id, size.w, size.h);
  const now = new Date().toISOString();
  const first = slideFromLayout(layouts[0]);
  return {
    schema: 1,
    id: uid('pres'),
    title: opts.title ?? 'Untitled presentation',
    size,
    theme: structuredCloneSafe(opts.theme ?? THEMES[0]),
    masters: [master],
    layouts,
    slides: [first],
    assets: {},
    guides: { x: [], y: [] },
    meta: { created: now, modified: now },
  };
}

export function placeholderPrompt(kind: PlaceholderKind): string {
  return kind === 'title' ? 'Click to add title' : kind === 'subtitle' ? 'Click to add subtitle' : 'Click to add text';
}

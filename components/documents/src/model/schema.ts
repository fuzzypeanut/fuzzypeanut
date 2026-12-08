import { imageSourceAllowed } from './input';
/**
 * The document schema. Pure data: no DOM access beyond toDOM/parseDOM specs, so it runs in Node tests.
 */
import { Schema, type NodeSpec, type MarkSpec, type Attrs, type DOMOutputSpec } from 'prosemirror-model';
import { tableNodes } from 'prosemirror-tables';
import { DEFAULT_HEADER_FOOTER, DEFAULT_PAGE } from './page';
import { FONTS, fontStack, styleDef, type ParagraphStyleId } from './styles';
import { pxToPt, round } from './units';

export type Align = 'left' | 'center' | 'right' | 'justify';
export type ImageWrap = 'inline' | 'left' | 'right' | 'block';

/** Paragraph-level attributes shared by every text block. Lengths in pt; null = style default. */
export interface ParagraphAttrs {
  style: ParagraphStyleId;
  align: Align | null;
  indent: number;
  firstIndent: number;
  rightIndent: number;
  lineHeight: number | null;
  spaceBefore: number | null;
  spaceAfter: number | null;
}

/** Script-capable URL schemes are never stored or rendered as links. */
export const UNSAFE_URL = /^\s*(javascript|vbscript|data):/i;

const HEADING_TAGS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const;

function parseLength(value: string | null | undefined): number | null {
  if (!value) return null;
  const m = /^(-?[\d.]+)\s*(pt|px|in|cm|mm|em)?$/.exec(value.trim());
  if (!m) return null;
  const n = parseFloat(m[1]);
  switch (m[2]) {
    case 'px':
      return round(pxToPt(n));
    case 'in':
      return round(n * 72);
    case 'cm':
      return round((n * 72) / 2.54);
    case 'mm':
      return round((n * 72) / 25.4);
    case 'em':
      return round(n * 11);
    default:
      return round(n);
  }
}

function parseParagraphAttrs(dom: HTMLElement, style: ParagraphStyleId): ParagraphAttrs {
  const s = dom.style;
  const align = s.textAlign as Align;
  const lh = parseFloat(s.lineHeight);
  return {
    style,
    align: ['left', 'center', 'right', 'justify'].includes(align) ? align : null,
    indent: parseLength(s.marginLeft) ?? 0,
    firstIndent: parseLength(s.textIndent) ?? 0,
    rightIndent: parseLength(s.marginRight) ?? 0,
    lineHeight: Number.isFinite(lh) && lh > 0 && lh < 10 && !/px|pt|%/.test(s.lineHeight) ? lh : null,
    spaceBefore: parseLength(s.paddingTop),
    spaceAfter: parseLength(s.paddingBottom),
  };
}

export function paragraphCss(attrs: Attrs): string {
  const css: string[] = [];
  if (attrs.align) css.push(`text-align:${attrs.align}`);
  if (attrs.indent) css.push(`margin-left:${attrs.indent}pt`);
  if (attrs.firstIndent) css.push(`text-indent:${attrs.firstIndent}pt`);
  if (attrs.rightIndent) css.push(`margin-right:${attrs.rightIndent}pt`);
  if (attrs.lineHeight) css.push(`line-height:${attrs.lineHeight}`);
  if (attrs.spaceBefore != null) css.push(`padding-top:${attrs.spaceBefore}pt`);
  if (attrs.spaceAfter != null) css.push(`padding-bottom:${attrs.spaceAfter}pt`);
  return css.join(';');
}

const paragraphAttrSpec = {
  style: { default: 'normal' },
  align: { default: null },
  indent: { default: 0 },
  firstIndent: { default: 0 },
  rightIndent: { default: 0 },
  lineHeight: { default: null },
  spaceBefore: { default: null },
  spaceAfter: { default: null },
};

const nodes: Record<string, NodeSpec> = {
  doc: {
    content: 'block+',
    attrs: {
      page: { default: DEFAULT_PAGE },
      headerFooter: { default: DEFAULT_HEADER_FOOTER },
    },
  },

  /** Every text block (normal text, title, subtitle, headings) is a paragraph with a named style. */
  paragraph: {
    content: 'inline*',
    group: 'block',
    attrs: paragraphAttrSpec,
    parseDOM: [
      ...HEADING_TAGS.map((tag) => ({
        tag,
        getAttrs: (dom: HTMLElement) => parseParagraphAttrs(dom, tag as ParagraphStyleId),
      })),
      { tag: 'p.fp-title', priority: 60, getAttrs: (dom: HTMLElement) => parseParagraphAttrs(dom, 'title') },
      { tag: 'p.title', priority: 55, getAttrs: (dom: HTMLElement) => parseParagraphAttrs(dom, 'title') },
      { tag: 'p.fp-subtitle', priority: 60, getAttrs: (dom: HTMLElement) => parseParagraphAttrs(dom, 'subtitle') },
      { tag: 'p.subtitle', priority: 55, getAttrs: (dom: HTMLElement) => parseParagraphAttrs(dom, 'subtitle') },
      { tag: 'p', getAttrs: (dom: HTMLElement) => parseParagraphAttrs(dom, 'normal') },
    ],
    toDOM(node): DOMOutputSpec {
      const def = styleDef(node.attrs.style);
      const attrs: Record<string, string> = {};
      const css = paragraphCss(node.attrs);
      if (css) attrs.style = css;
      if (node.attrs.style === 'title' || node.attrs.style === 'subtitle') attrs.class = `fp-${node.attrs.style}`;
      return [def.tag, attrs, 0];
    },
  },

  text: { group: 'inline' },

  hard_break: {
    inline: true,
    group: 'inline',
    selectable: false,
    parseDOM: [{ tag: 'br' }],
    toDOM: () => ['br'],
  },

  image: {
    inline: true,
    group: 'inline',
    draggable: true,
    atom: true,
    attrs: {
      src: { validate: 'string' },
      alt: { default: '' },
      title: { default: null },
      width: { default: null },
      height: { default: null },
      wrap: { default: 'inline' },
    },
    parseDOM: [
      {
        tag: 'img[src]',
        getAttrs(dom: HTMLElement) {
          const img = dom as HTMLImageElement;
          if (!imageSourceAllowed(img.getAttribute('src'))) return false;
          const w = parseFloat(img.style.width) || parseFloat(img.getAttribute('width') || '') || null;
          const h = parseFloat(img.style.height) || parseFloat(img.getAttribute('height') || '') || null;
          const wrap = img.getAttribute('data-wrap') || (img.style.float === 'left' ? 'left' : img.style.float === 'right' ? 'right' : 'inline');
          return { src: img.getAttribute('src'), alt: img.getAttribute('alt') || '', title: img.getAttribute('title'), width: w, height: h, wrap };
        },
      },
    ],
    toDOM(node): DOMOutputSpec {
      const { src, alt, title, width, height, wrap } = node.attrs;
      const css: string[] = [];
      if (width) css.push(`width:${width}px`);
      if (height) css.push(`height:${height}px`);
      if (wrap === 'left') css.push('float:left;margin:0 12px 6px 0');
      if (wrap === 'right') css.push('float:right;margin:0 0 6px 12px');
      if (wrap === 'block') css.push('display:block;margin:6px auto');
      return ['img', { src: imageSourceAllowed(src) ? src : null, alt, title, 'data-wrap': wrap, class: `fp-img fp-img-${wrap}`, style: css.join(';') }];
    },
  },

  horizontal_rule: {
    group: 'block',
    parseDOM: [{ tag: 'hr' }],
    toDOM: () => ['div', { class: 'fp-hr' }, ['hr']],
  },

  page_break: {
    group: 'block',
    atom: true,
    selectable: true,
    parseDOM: [{ tag: 'div[data-page-break]' }, { tag: 'div.fp-page-break' }],
    toDOM: () => ['div', { class: 'fp-page-break', 'data-page-break': 'true', title: 'Page break' }],
  },

  bullet_list: {
    group: 'block',
    content: 'list_item+',
    attrs: { listStyle: { default: 'disc' } },
    parseDOM: [
      {
        tag: 'ul',
        getAttrs: (dom: HTMLElement) => ({
          listStyle: dom.getAttribute('data-style') || (dom.getAttribute('data-type') === 'checklist' ? 'check' : 'disc'),
        }),
      },
    ],
    toDOM: (node) => ['ul', { 'data-style': node.attrs.listStyle }, 0],
  },

  ordered_list: {
    group: 'block',
    content: 'list_item+',
    attrs: { order: { default: 1 }, listStyle: { default: 'decimal' } },
    parseDOM: [
      {
        tag: 'ol',
        getAttrs: (dom: HTMLElement) => ({
          order: dom.hasAttribute('start') ? Number(dom.getAttribute('start')) || 1 : 1,
          listStyle: dom.getAttribute('data-style') || 'decimal',
        }),
      },
    ],
    toDOM: (node) => {
      const attrs: Record<string, string> = { 'data-style': node.attrs.listStyle };
      if (node.attrs.order !== 1) attrs.start = String(node.attrs.order);
      return ['ol', attrs, 0];
    },
  },

  list_item: {
    content: 'paragraph block*',
    defining: true,
    attrs: { checked: { default: false } },
    parseDOM: [{ tag: 'li', getAttrs: (dom: HTMLElement) => ({ checked: dom.getAttribute('data-checked') === 'true' }) }],
    toDOM: (node) => ['li', node.attrs.checked ? { 'data-checked': 'true' } : {}, 0],
  },

  ...tableNodes({
    tableGroup: 'block',
    cellContent: 'block+',
    cellAttributes: {
      background: {
        default: null,
        getFromDOM: (dom) => (dom as HTMLElement).style.backgroundColor || null,
        setDOMAttr(value, attrs) {
          if (value) attrs.style = ((attrs.style as string) || '') + `background-color:${value};`;
        },
      },
    },
  }),
};

const marks: Record<string, MarkSpec> = {
  link: {
    attrs: { href: { validate: 'string' }, title: { default: null } },
    inclusive: false,
    parseDOM: [
      {
        tag: 'a[href]',
        getAttrs: (dom: HTMLElement) => {
          const href = dom.getAttribute('href') || '';
          return UNSAFE_URL.test(href) ? false : { href, title: dom.getAttribute('title') };
        },
      },
    ],
    toDOM: (mark) => ['a', { href: UNSAFE_URL.test(mark.attrs.href) ? '#' : mark.attrs.href, title: mark.attrs.title, rel: 'noopener noreferrer nofollow' }, 0],
  },
  bold: {
    parseDOM: [
      { tag: 'strong' },
      { tag: 'b', getAttrs: (node: HTMLElement) => node.style.fontWeight !== 'normal' && null },
      { style: 'font-weight=400', clearMark: (m) => m.type.name === 'bold' },
      { style: 'font-weight', getAttrs: (value: string) => /^(bold(er)?|[6-9]\d{2,})$/.test(value) && null },
    ],
    toDOM: () => ['strong', 0],
  },
  italic: {
    parseDOM: [
      { tag: 'i' },
      { tag: 'em' },
      { style: 'font-style=italic' },
      { style: 'font-style=normal', clearMark: (m) => m.type.name === 'italic' },
    ],
    toDOM: () => ['em', 0],
  },
  underline: {
    parseDOM: [{ tag: 'u' }, { style: 'text-decoration', getAttrs: (v: string) => v.includes('underline') && null }],
    toDOM: () => ['u', 0],
  },
  strike: {
    parseDOM: [
      { tag: 's' },
      { tag: 'del' },
      { tag: 'strike' },
      { style: 'text-decoration', getAttrs: (v: string) => v.includes('line-through') && null },
    ],
    toDOM: () => ['s', 0],
  },
  superscript: {
    excludes: 'subscript',
    parseDOM: [{ tag: 'sup' }, { style: 'vertical-align=super' }],
    toDOM: () => ['sup', 0],
  },
  subscript: {
    excludes: 'superscript',
    parseDOM: [{ tag: 'sub' }, { style: 'vertical-align=sub' }],
    toDOM: () => ['sub', 0],
  },
  fontFamily: {
    attrs: { family: { validate: 'string' } },
    parseDOM: [
      {
        style: 'font-family',
        getAttrs(value: string) {
          const first = value.split(',')[0].trim().replace(/^['"]|['"]$/g, '');
          if (!first) return false;
          const known = FONTS.find((f) => f.name.toLowerCase() === first.toLowerCase());
          return { family: known ? known.name : first };
        },
      },
    ],
    toDOM: (mark) => ['span', { style: `font-family:${fontFamilyCss(mark.attrs.family)}`, 'data-font': mark.attrs.family }, 0],
  },
  fontSize: {
    attrs: { size: { validate: 'number' } },
    parseDOM: [
      {
        style: 'font-size',
        getAttrs(value: string) {
          const pt = parseLength(value);
          return pt && pt > 0 && pt < 1000 ? { size: pt } : false;
        },
      },
    ],
    toDOM: (mark) => ['span', { style: `font-size:${mark.attrs.size}pt` }, 0],
  },
  color: {
    attrs: { color: { validate: 'string' } },
    parseDOM: [{ style: 'color', getAttrs: (value: string) => (value ? { color: value } : false) }],
    toDOM: (mark) => ['span', { style: `color:${mark.attrs.color}` }, 0],
  },
  highlight: {
    attrs: { color: { validate: 'string' } },
    parseDOM: [
      { tag: 'mark', getAttrs: (dom: HTMLElement) => ({ color: dom.style.backgroundColor || '#fff475' }) },
      {
        style: 'background-color',
        getAttrs: (value: string) => (value && !/transparent|rgba\(0, 0, 0, 0\)|^inherit|^initial/.test(value) ? { color: value } : false),
      },
    ],
    toDOM: (mark) => ['span', { style: `background-color:${mark.attrs.color}`, class: 'fp-highlight' }, 0],
  },
  reviewChange: {
    attrs: {
      id: { validate: 'string' }, actor: { validate: 'string' },
      time: { validate: 'number' }, kind: { validate: 'string' },
      source: { default: null, validate: 'string|null' },
    },
    inclusive: false,
    toDOM: mark => ['span', {
      class: mark.attrs.kind === 'deletion' ? 'fp-review-deletion' : 'fp-review-insertion',
      'data-review-change': mark.attrs.id,
    }, 0],
  },
  /** Anchors a comment thread. Several comments may overlap, so instances of this mark don't exclude each other. */
  comment: {
    attrs: { id: { validate: 'string' } },
    inclusive: false,
    excludes: '',
    parseDOM: [{ tag: 'span[data-comment-id]', getAttrs: (dom: HTMLElement) => ({ id: dom.getAttribute('data-comment-id') }) }],
    toDOM: (mark) => ['span', { 'data-comment-id': mark.attrs.id, class: 'fp-comment-anchor' }, 0],
  },
};

function fontFamilyCss(name: string): string {
  return fontStack(name).replace(/"/g, "'");
}

export const schema = new Schema({ nodes, marks });

export type NodeName = keyof typeof nodes;

import { openOfficeArchive } from '../archive';
/** ODP (OpenDocument Presentation) reader for the documented subset. */
import JSZip from 'jszip';
import type {
  ArrowKind, Background, ChartElement, ChartKind, DashKind, Layout, Master, Paragraph, PlaceholderKind, Presentation, RunStyle,
  ShapeElement, ShapeKind, Slide, SlideElement, Stroke, TableElement, TextBody, TransitionKind,
} from '../../model/types';
import type { FidelityIssue, ImportResult } from '../../adapters/interfaces';
import { attr, bytesToBase64, descendants, imageDims, kid, kids, mimeFromName, num, parseXml, textOf } from '../xml';
import { createPresentation, noStroke } from '../../model/defaults';
import { normalizeParagraph, SOFT_BREAK } from '../../model/text';
import { uid } from '../../model/util';
import { THEMES } from '../../model/themes';

function len(v: string | null | undefined, d = 0): number {
  if (!v) return d;
  const m = /^(-?[\d.]+)\s*(cm|mm|in|pt|pc|px)?$/.exec(v.trim());
  if (!m) return d;
  const n = parseFloat(m[1]);
  switch (m[2]) {
    case 'cm': return (n * 96) / 2.54;
    case 'mm': return (n * 96) / 25.4;
    case 'in': return n * 96;
    case 'pt': return (n * 96) / 72;
    case 'pc': return n * 16;
    default: return n;
  }
}
const toPt = (px: number) => Math.round(((px * 72) / 96) * 10) / 10;

type Props = Record<string, string>;
interface StyleRec { family: string; parent: string | null; props: Props; listKind?: ('bullet' | 'number')[] }

class StyleSheet {
  styles = new Map<string, StyleRec>();
  defaults = new Map<string, Props>();
  fonts = new Map<string, string>();
  add(root: Element | null) {
    if (!root) return;
    for (const s of kids(root)) {
      const name = attr(s, 'name');
      if (s.localName === 'style' && name) {
        const props: Props = {};
        for (const p of kids(s)) for (let i = 0; i < p.attributes.length; i++) {
          const a = p.attributes[i];
          props[a.localName ?? a.name] = a.value;
        }
        this.styles.set(`${attr(s, 'family')}:${name}`, { family: attr(s, 'family') ?? '', parent: attr(s, 'parent-style-name'), props });
      } else if (s.localName === 'default-style') {
        const props: Props = {};
        for (const p of kids(s)) for (let i = 0; i < p.attributes.length; i++) props[p.attributes[i].localName] = p.attributes[i].value;
        this.defaults.set(attr(s, 'family') ?? '', props);
      } else if (s.localName === 'list-style' && name) {
        const kinds = kids(s).map((l) => (l.localName === 'list-level-style-number' ? 'number' : 'bullet') as 'bullet' | 'number');
        this.styles.set(`list:${name}`, { family: 'list', parent: null, props: {}, listKind: kinds });
      }
    }
  }
  addFonts(decls: Element | null) {
    for (const f of kids(decls, 'font-face')) this.fonts.set(attr(f, 'name') ?? '', (attr(f, 'font-family') ?? '').replace(/['"]/g, ''));
  }
  resolve(family: string, name: string | null): Props {
    const chain: Props[] = [];
    let cur = name;
    let guard = 0;
    while (cur && guard++ < 20) {
      const s = this.styles.get(`${family}:${cur}`);
      if (!s) break;
      chain.unshift(s.props);
      cur = s.parent;
    }
    return Object.assign({}, this.defaults.get(family) ?? {}, ...chain);
  }
  list(name: string | null): ('bullet' | 'number')[] | undefined {
    return name ? this.styles.get(`list:${name}`)?.listKind : undefined;
  }
}

interface Ctx {
  zip: JSZip;
  ss: StyleSheet;
  issues: FidelityIssue[];
  assets: Presentation['assets'];
  assetByPath: Map<string, string>;
  slideNo?: number;
  idMap: Map<string, string>;
}

function graphicProps(el: Element, ctx: Ctx): Props {
  const ps = el.getAttribute('presentation:style-name');
  const base = ps ? ctx.ss.resolve('presentation', ps) : {};
  return { ...base, ...ctx.ss.resolve('graphic', el.getAttribute('draw:style-name')) };
}

function runStyle(p: Props, ctx: Ctx): RunStyle {
  const s: RunStyle = {};
  if (p['font-size'] && !p['font-size'].endsWith('%')) s.size = toPt(len(p['font-size']));
  if (p['font-weight'] === 'bold' || Number(p['font-weight']) >= 600) s.bold = true;
  if (p['font-style'] === 'italic') s.italic = true;
  if (p['text-underline-style'] && p['text-underline-style'] !== 'none') s.underline = true;
  if (p['text-line-through-style'] && p['text-line-through-style'] !== 'none') s.strike = true;
  if (p.color) s.color = p.color;
  if (p['background-color'] && p['background-color'] !== 'transparent') s.highlight = p['background-color'];
  const fam = p['font-family'] ?? (p['font-name'] ? ctx.ss.fonts.get(p['font-name']) ?? p['font-name'] : undefined);
  if (fam) s.font = fam.replace(/['"]/g, '');
  const pos = p['text-position'];
  if (pos) {
    if (/^super|^\d/.test(pos) && !pos.startsWith('0')) s.baseline = 'super';
    if (/^sub|^-/.test(pos)) s.baseline = 'sub';
  }
  return s;
}

function parseText(container: Element, ctx: Ctx, defaults: RunStyle): Paragraph[] {
  const out: Paragraph[] = [];
  const para = (p: Element, list: 'bullet' | 'number' | null, level: number) => {
    const pp = ctx.ss.resolve('paragraph', p.getAttribute('text:style-name'));
    const pTextProps = runStyle(pp, ctx);
    const P: Paragraph = { runs: [] };
    const al = pp['text-align'];
    if (al === 'center') P.align = 'center';
    else if (al === 'end' || al === 'right') P.align = 'right';
    else if (al === 'justify') P.align = 'justify';
    if (pp['margin-top']) P.spaceBefore = toPt(len(pp['margin-top']));
    if (pp['margin-bottom']) P.spaceAfter = toPt(len(pp['margin-bottom']));
    if (pp['line-height']?.endsWith('%')) P.lineHeight = parseFloat(pp['line-height']) / 100;
    if (list) {
      P.list = list;
      if (level) P.level = level;
    }
    const walk = (n: Node, style: RunStyle, link?: string) => {
      if (n.nodeType === 3) {
        const t = (n.nodeValue ?? '').replace(/\s+/g, ' ');
        if (t) P.runs.push({ ...style, ...(link ? { link } : {}), text: t });
        return;
      }
      if (n.nodeType !== 1) return;
      const e = n as Element;
      const ln = e.localName;
      if (ln === 'span') {
        const st = { ...style, ...runStyle(ctx.ss.resolve('text', e.getAttribute('text:style-name')), ctx) };
        Array.from(e.childNodes).forEach((c) => walk(c, st, link));
      } else if (ln === 'a') Array.from(e.childNodes).forEach((c) => walk(c, style, e.getAttribute('xlink:href') ?? undefined));
      else if (ln === 's') P.runs.push({ ...style, text: ' '.repeat(num(e.getAttribute('text:c'), 1)) });
      else if (ln === 'tab') P.runs.push({ ...style, text: '\t' });
      else if (ln === 'line-break') P.runs.push({ ...style, text: SOFT_BREAK });
      else Array.from(e.childNodes).forEach((c) => walk(c, style, link));
    };
    const base = { ...defaults, ...pTextProps };
    Array.from(p.childNodes).forEach((c) => walk(c, base));
    if (!P.runs.length) P.runs.push({ ...base, text: '' });
    out.push(normalizeParagraph(P));
  };
  const walkBlock = (el: Element, list: 'bullet' | 'number' | null, level: number, kinds?: ('bullet' | 'number')[]) => {
    for (const c of kids(el)) {
      if (c.localName === 'p' || c.localName === 'h') para(c, list, level);
      else if (c.localName === 'list') {
        const k = ctx.ss.list(c.getAttribute('text:style-name')) ?? kinds ?? ['bullet'];
        const depth = list ? level + 1 : 0;
        for (const item of kids(c)) if (item.localName === 'list-item' || item.localName === 'list-header') walkBlock(item, k[Math.min(depth, k.length - 1)] ?? 'bullet', depth, k);
      }
    }
  };
  walkBlock(container, null, 0);
  return out;
}

function textBody(el: Element, gp: Props, ctx: Ctx, textHost: Element): TextBody {
  const defaults: RunStyle = { size: 18, color: '#000000', ...runStyle(gp, ctx) };
  const paragraphs = parseText(textHost, ctx, defaults);
  const va = gp['textarea-vertical-align'];
  return {
    paragraphs: paragraphs.length ? paragraphs : [{ runs: [{ text: '' }] }],
    vAlign: va === 'middle' ? 'middle' : va === 'bottom' ? 'bottom' : 'top',
    insets: [len(gp['padding-top'], 4.8), len(gp['padding-right'], 9.6), len(gp['padding-bottom'], 4.8), len(gp['padding-left'], 9.6)],
    autofit: gp['shrink-to-fit'] === 'true' || gp['fit-to-size'] === 'shrink-to-fit' ? 'shrink' : gp['auto-grow-height'] === 'true' ? 'resize' : 'none',
    wrap: gp['wrap-option'] !== 'no-wrap',
    defaults: { size: 18, color: '#000000', font: 'theme:body' },
  };
}

function fillOf(gp: Props, ctx: Ctx): string | null {
  if (gp.fill === 'solid') return gp['fill-color'] ?? '#729fcf';
  if (gp.fill === 'gradient') {
    ctx.issues.push({ severity: 'warning', feature: 'Gradient fill', detail: 'Gradient replaced by a solid colour.', slide: ctx.slideNo });
    return gp['fill-color'] ?? '#729fcf';
  }
  if (gp.fill === 'bitmap' || gp.fill === 'hatch') {
    ctx.issues.push({ severity: 'warning', feature: 'Fill', detail: `${gp.fill} fill replaced by a solid colour.`, slide: ctx.slideNo });
    return gp['fill-color'] ?? null;
  }
  return null;
}

function strokeOf(gp: Props): Stroke {
  if (!gp.stroke || gp.stroke === 'none') return noStroke();
  const dashName = (gp['stroke-dash'] ?? '').toLowerCase();
  const dash: DashKind = gp.stroke === 'dash' ? (dashName.includes('dot') && dashName.includes('dash') ? 'dashDot' : dashName.includes('dot') ? 'dot' : 'dash') : 'solid';
  return { color: gp['stroke-color'] ?? '#3465a4', width: Math.max(0.75, len(gp['stroke-width'], 0.75)), dash };
}

function arrowOf(name: string | undefined): ArrowKind {
  if (!name) return 'none';
  const n = name.toLowerCase();
  if (n.includes('circle')) return 'oval';
  if (n.includes('square') || n.includes('diamond')) return 'diamond';
  if (n.includes('line')) return 'arrow';
  return 'triangle';
}

const TYPE_TO_SHAPE: Record<string, ShapeKind> = {
  rectangle: 'rect', 'round-rectangle': 'roundRect', ellipse: 'ellipse', circle: 'ellipse', 'isosceles-triangle': 'triangle', 'right-triangle': 'rtTriangle',
  diamond: 'diamond', parallelogram: 'parallelogram', trapezoid: 'trapezoid', pentagon: 'pentagon', hexagon: 'hexagon', octagon: 'octagon',
  star5: 'star5', cross: 'plus', 'right-arrow': 'rightArrow', 'left-arrow': 'leftArrow', 'up-arrow': 'upArrow', 'down-arrow': 'downArrow',
  chevron: 'chevron', 'pentagon-right': 'homePlate', 'rectangular-callout': 'wedgeRectCallout', heart: 'heart', 'round-rectangular-callout': 'wedgeRectCallout',
  'ooxml-rect': 'rect', 'ooxml-roundRect': 'roundRect', 'ooxml-ellipse': 'ellipse', 'ooxml-triangle': 'triangle', 'ooxml-rightArrow': 'rightArrow',
  'ooxml-chevron': 'chevron', 'ooxml-diamond': 'diamond', 'ooxml-hexagon': 'hexagon', 'ooxml-star5': 'star5',
};

interface Geo { x: number; y: number; w: number; h: number; rotation: number }

function geom(el: Element): Geo {
  const w = len(el.getAttribute('svg:width'));
  const h = len(el.getAttribute('svg:height'));
  const t = el.getAttribute('draw:transform');
  if (t) {
    const rot = /rotate\s*\(\s*(-?[\d.e-]+)\s*\)/.exec(t);
    const tr = /translate\s*\(\s*([^\s)]+)\s+([^\s)]+)\s*\)/.exec(t);
    const a = rot ? -parseFloat(rot[1]) : 0;
    const px = tr ? len(tr[1]) : len(el.getAttribute('svg:x'));
    const py = tr ? len(tr[2]) : len(el.getAttribute('svg:y'));
    const cx = px - ((-w / 2) * Math.cos(a) - (-h / 2) * Math.sin(a));
    const cy = py - ((-w / 2) * Math.sin(a) + (-h / 2) * Math.cos(a));
    let deg = (a * 180) / Math.PI;
    deg = ((deg % 360) + 360) % 360;
    return { x: cx - w / 2, y: cy - h / 2, w, h, rotation: Math.round(deg * 100) / 100 };
  }
  return { x: len(el.getAttribute('svg:x')), y: len(el.getAttribute('svg:y')), w, h, rotation: 0 };
}

async function picture(href: string, ctx: Ctx): Promise<string | null> {
  if (ctx.assetByPath.has(href)) return ctx.assetByPath.get(href)!;
  const f = ctx.zip.file(href.replace(/^\.\//, ''));
  if (!f) {
    ctx.issues.push({ severity: 'loss', feature: 'Linked image', detail: `Image ${href} is not embedded and was left out.`, slide: ctx.slideNo });
    return null;
  }
  const bytes = await f.async('uint8array');
  let mime = mimeFromName(href);
  if (mime === 'application/octet-stream') mime = bytes[0] === 0x89 ? 'image/png' : bytes[0] === 0xff ? 'image/jpeg' : 'image/png';
  if (/emf|wmf|tiff/.test(mime)) {
    ctx.issues.push({ severity: 'loss', feature: 'Image format', detail: `${mime} image cannot be shown in a browser.`, slide: ctx.slideNo });
    return null;
  }
  const d = imageDims(bytes) ?? { w: 400, h: 300 };
  const id = uid('asset');
  ctx.assets[id] = { id, mime, data: `data:${mime};base64,${bytesToBase64(bytes)}`, w: d.w, h: d.h, name: href.split('/').pop() };
  ctx.assetByPath.set(href, id);
  return id;
}

function phKind(cls: string | null): PlaceholderKind | null {
  return cls === 'title' ? 'title' : cls === 'subtitle' ? 'subtitle' : cls === 'outline' ? 'body' : null;
}

async function parseChartObject(href: string, ctx: Ctx): Promise<Partial<ChartElement> | null> {
  const local = href.replace(/^\.\//, '').replace(/\/$/, '');
  if (!local || local.split('/').some((part) => part === '.' || part === '..' || !part)
    || /[:\\?#]/.test(local)) return null;
  const f = ctx.zip.file(`${local}/content.xml`);
  if (!f) return null;
  const x = parseXml(await f.async('string'));
  const chart = x.getElementsByTagNameNS('urn:oasis:names:tc:opendocument:xmlns:chart:1.0', 'chart')[0];
  const cls = chart?.getAttribute('chart:class') ?? 'chart:bar';
  const plot = descendants(x, 'plot-area')[0];
  const plotName = plot?.getAttribute('chart:style-name');
  const plotStyle = descendants(x, 'style').find((style) => style.getAttribute('style:name') === plotName);
  const plotProps = kid(plotStyle, 'chart-properties');
  let chartType: ChartKind = 'column';
  if (cls.endsWith('line') || cls.endsWith('area') || cls.endsWith('scatter')) chartType = 'line';
  else if (cls.endsWith('circle') || cls.endsWith('ring')) chartType = 'pie';
  else if ((plotProps ?? plot)?.getAttribute('chart:vertical') === 'true') chartType = 'bar';
  const table = descendants(x, 'table')[0];
  const rowsEl = descendants(table, 'table-row');
  const cellText = (c: Element) => textOf(c).trim() || c.getAttribute('office:value') || '';
  const header = descendants(kid(table, 'table-header-rows'), 'table-row')[0];
  const headCells = header ? kids(header, 'table-cell') : [];
  const body = rowsEl.filter((r) => r !== header);
  const categories = body.map((r) => cellText(kids(r, 'table-cell')[0] ?? r));
  const series = headCells.slice(1).map((h, i) => ({
    name: cellText(h) || `Series ${i + 1}`, color: `theme:accent${(i % 6) + 1}`,
    values: body.map((r) => num(kids(r, 'table-cell')[i + 1]?.getAttribute('office:value') ?? cellText(kids(r, 'table-cell')[i + 1] ?? r))),
  }));
  const title = textOf(descendants(x, 'title')[0]).trim();
  return { chartType, categories, series, title, legend: descendants(x, 'legend').length > 0, dataLabels: false, textColor: '#333333', fontSize: 12 };
}

async function parseShapes(container: Element, ctx: Ctx, groupId: string | null, out: SlideElement[], conns: { el: SlideElement; st?: [string, number]; en?: [string, number] }[]) {
  for (const el of kids(container)) {
    const ln = el.localName;
    const name = el.getAttribute('draw:name') ?? undefined;
    const xmlId = el.getAttribute('draw:id') || el.getAttribute('xml:id');
    const common = (g: Geo) => {
      const id = uid('el');
      if (xmlId) ctx.idMap.set(xmlId, id);
      return { id, name, x: g.x, y: g.y, w: g.w, h: g.h, rotation: g.rotation, opacity: 1, ...(groupId ? { groupId } : {}) };
    };
    if (ln === 'g') {
      await parseShapes(el, ctx, groupId ?? uid('grp'), out, conns);
    } else if (ln === 'frame') {
      const g = geom(el);
      const gp = graphicProps(el, ctx);
      const tb = kid(el, 'text-box');
      const img = kid(el, 'image');
      const tbl = kid(el, 'table');
      const obj = kid(el, 'object');
      const cls = el.getAttribute('presentation:class');
      if (cls === 'notes' || cls === 'page' || cls === 'header' || cls === 'footer' || cls === 'date-time' || cls === 'page-number') {
        if (!tb || !textOf(tb).trim()) continue;
      }
      if (obj) {
        const chart = await parseChartObject(obj.getAttribute('xlink:href') ?? '', ctx);
        if (chart?.series?.length) {
          out.push({ ...common(g), type: 'chart', ...chart } as ChartElement);
          continue;
        }
        ctx.issues.push({ severity: img ? 'warning' : 'loss', feature: 'Embedded object',
          detail: img ? 'Only the embedded object’s preview could be imported.' : 'An embedded object could not be imported.', slide: ctx.slideNo });
      }
      if (tb) {
        const fill = fillOf(gp, ctx);
        const e: ShapeElement = {
          ...common(g), type: 'shape', shape: 'rect', textBox: true, fill, stroke: strokeOf(gp), text: textBody(el, gp, ctx, tb),
          ...(phKind(cls) ? { placeholder: phKind(cls) } : {}),
        };
        if (gp.opacity) e.opacity = parseFloat(gp.opacity) / 100;
        out.push(e);
      } else if (img && !tbl) {
        const assetId = await picture(img.getAttribute('xlink:href') ?? '', ctx);
        if (!assetId) continue;
        const a = ctx.assets[assetId];
        let crop = { l: 0, t: 0, r: 0, b: 0 };
        const clip = gp.clip;
        const m = clip ? /rect\(\s*([^,\s]+)[,\s]+([^,\s]+)[,\s]+([^,\s]+)[,\s]+([^,\s)]+)\s*\)/.exec(clip) : null;
        if (m) crop = { t: len(m[1]) / a.h, r: len(m[2]) / a.w, b: len(m[3]) / a.h, l: len(m[4]) / a.w };
        out.push({ ...common(g), type: 'image', assetId, crop, lockAspect: true, stroke: strokeOf(gp), ...(gp['image-opacity'] ? { opacity: parseFloat(gp['image-opacity']) / 100 } : {}) });
      } else if (tbl) {
        const colW: number[] = [];
        for (const c of kids(tbl, 'table-column')) {
          const w = len(ctx.ss.resolve('table-column', c.getAttribute('table:style-name'))['column-width'], 100);
          const repeated = num(c.getAttribute('table:number-columns-repeated'), 1);
          if (!Number.isInteger(repeated) || repeated < 1 || colW.length + repeated > 1024) {
            throw new Error('The ODP table exceeds the column import limit.');
          }
          for (let i = 0; i < repeated; i++) colW.push(w);
        }
        const rows = descendants(tbl, 'table-row').map((r) => ({
          h: len(ctx.ss.resolve('table-row', r.getAttribute('table:style-name'))['row-height'] ?? ctx.ss.resolve('table-row', r.getAttribute('table:style-name'))['min-row-height'], 30),
          cells: kids(r).filter((c) => c.localName === 'table-cell' || c.localName === 'covered-table-cell').map((c) => {
            const cp = ctx.ss.resolve('table-cell', c.getAttribute('table:style-name'));
            const body = textBody(c, cp, ctx, c);
            return { text: body, fill: cp['fill-color'] && cp.fill !== 'none' ? cp['fill-color'] : cp['background-color'] && cp['background-color'] !== 'transparent' ? cp['background-color'] : null };
          }),
        }));
        const nc = Math.max(colW.length, ...rows.map((r) => r.cells.length));
        while (colW.length < nc) colW.push(g.w / nc);
        rows.forEach((r) => {
          while (r.cells.length < nc) r.cells.push({ text: textBody(tbl, {}, ctx, tbl.ownerDocument!.createElement('x')), fill: null });
        });
        const border = (() => {
          const c0 = descendants(tbl, 'table-cell')[0];
          const b = c0 ? ctx.ss.resolve('table-cell', c0.getAttribute('table:style-name')).border : undefined;
          const m2 = b ? /([\d.]+\w+)\s+\w+\s+(#[0-9a-f]{6})/i.exec(b) : null;
          return m2 ? { w: len(m2[1]), c: m2[2] } : { w: 1, c: '#bfbfbf' };
        })();
        const t: TableElement = { ...common(g), type: 'table', colWidths: colW, rows, borderColor: border.c, borderWidth: border.w };
        t.h = Math.max(g.h, rows.reduce((a, r) => a + r.h, 0));
        if (rows.length) out.push(t);
      }
    } else if (ln === 'custom-shape' || ln === 'rect' || ln === 'ellipse' || ln === 'circle' || ln === 'polygon' || ln === 'path' || ln === 'polyline' || ln === 'regular-polygon') {
      const g = geom(el);
      const gp = graphicProps(el, ctx);
      let shape: ShapeKind = ln === 'ellipse' || ln === 'circle' ? 'ellipse' : 'rect';
      if (ln === 'custom-shape') {
        const eg = kid(el, 'enhanced-geometry');
        const t = eg?.getAttribute('draw:type') ?? 'rectangle';
        if (TYPE_TO_SHAPE[t]) shape = TYPE_TO_SHAPE[t];
        else ctx.issues.push({ severity: 'warning', feature: 'Shape geometry', detail: `"${t}" imported as a rectangle.`, slide: ctx.slideNo });
        if (eg?.getAttribute('draw:mirror-horizontal') === 'true') (g as any).flipH = true;
        if (eg?.getAttribute('draw:mirror-vertical') === 'true') (g as any).flipV = true;
      } else if (ln !== 'rect' && ln !== 'ellipse' && ln !== 'circle') {
        ctx.issues.push({ severity: 'warning', feature: 'Freeform', detail: `${ln} imported as a rectangle.`, slide: ctx.slideNo });
      }
      const body = textBody(el, gp, ctx, el);
      if (!gp['textarea-vertical-align']) body.vAlign = 'middle';
      if (!body.paragraphs.some((p) => p.align)) body.paragraphs = body.paragraphs.map((p) => ({ ...p, align: 'center' }));
      const e: ShapeElement = { ...common(g), type: 'shape', shape, fill: fillOf(gp, ctx), stroke: strokeOf(gp), text: body };
      if ((g as any).flipH) e.flipH = true;
      if ((g as any).flipV) e.flipV = true;
      if (gp.opacity) e.opacity = parseFloat(gp.opacity) / 100;
      out.push(e);
    } else if (ln === 'line' || ln === 'connector') {
      const gp = graphicProps(el, ctx);
      const x1 = len(el.getAttribute('svg:x1'));
      const y1 = len(el.getAttribute('svg:y1'));
      const x2 = len(el.getAttribute('svg:x2'));
      const y2 = len(el.getAttribute('svg:y2'));
      const stroke = strokeOf({ stroke: 'solid', 'stroke-color': '#000000', ...gp });
      const line = {
        ...common({ x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1), rotation: 0 }),
        type: 'line' as const, flipH: x2 < x1, flipV: y2 < y1, stroke, startArrow: arrowOf(gp['marker-start']), endArrow: arrowOf(gp['marker-end']),
        ...(ln === 'connector' ? { connector: { kind: el.getAttribute('draw:type') === 'line' || el.getAttribute('draw:type') === 'curve' ? 'straight' as const : 'elbow' as const, start: null, end: null } } : {}),
      };
      out.push(line);
      if (ln === 'connector') {
        const st = el.getAttribute('draw:start-shape');
        const en = el.getAttribute('draw:end-shape');
        conns.push({ el: line, st: st ? [st, num(el.getAttribute('draw:start-glue-point')) % 4] : undefined, en: en ? [en, num(el.getAttribute('draw:end-glue-point')) % 4] : undefined });
      }
    } else if (ln === 'plugin' || ln === 'applet' || ln === 'control') {
      ctx.issues.push({ severity: 'loss', feature: 'Embedded content', detail: `${ln} elements are not supported.`, slide: ctx.slideNo });
    }
  }
}

async function shapesOf(container: Element, ctx: Ctx): Promise<SlideElement[]> {
  const out: SlideElement[] = [];
  const conns: { el: SlideElement; st?: [string, number]; en?: [string, number] }[] = [];
  ctx.idMap = new Map();
  await parseShapes(container, ctx, null, out, conns);
  for (const c of conns) {
    const l = c.el;
    if (l.type !== 'line' || !l.connector) continue;
    if (c.st && ctx.idMap.has(c.st[0])) l.connector.start = { elementId: ctx.idMap.get(c.st[0])!, site: c.st[1] };
    if (c.en && ctx.idMap.has(c.en[0])) l.connector.end = { elementId: ctx.idMap.get(c.en[0])!, site: c.en[1] };
  }
  return out;
}

async function pageBackground(p: Props, ctx: Ctx, fillImages: Map<string, string>): Promise<Background | null> {
  if (p.fill === 'solid' && p['fill-color']) return { color: p['fill-color'] };
  if (p.fill === 'bitmap' && p['fill-image-name']) {
    const href = fillImages.get(p['fill-image-name']);
    const id = href ? await picture(href, ctx) : null;
    if (id) return { color: p['fill-color'] ?? '#ffffff', image: id, fit: 'stretch' };
  }
  if (p.fill === 'gradient') {
    ctx.issues.push({ severity: 'warning', feature: 'Background', detail: 'Gradient background replaced by a solid colour.', slide: ctx.slideNo });
    return { color: p['fill-color'] ?? '#ffffff' };
  }
  return null;
}

function transitionOf(p: Props, ctx: Ctx): Slide['transition'] {
  const type = p.type;
  const sub = p.subtype ?? '';
  const speed = p['transition-speed'];
  const duration = p.dur ? num(p.dur, 0.7) * (p.dur.endsWith('ms') ? 1 : 1000) : speed === 'slow' ? 1000 : speed === 'fast' ? 400 : 700;
  if (!type) return { type: 'none', duration: 500 };
  const map: Record<string, TransitionKind> = { fade: 'fade', pushWipe: 'push', barWipe: 'wipe', irisWipe: 'zoom', slideWipe: sub === 'fromBottom' ? 'cover' : 'slide' };
  if (!map[type]) ctx.issues.push({ severity: 'warning', feature: 'Transition', detail: 'An OpenDocument transition was approximated as a fade.', slide: ctx.slideNo });
  return { type: map[type] ?? 'fade', duration };
}

export async function importOdp(data: ArrayBuffer | Uint8Array, name = 'presentation.odp'): Promise<ImportResult> {
  const zip = await openOfficeArchive(data);
  const issues: FidelityIssue[] = [];
  const contentF = zip.file('content.xml');
  if (!contentF) throw new Error('This is not an OpenDocument presentation (content.xml is missing).');
  const content = parseXml(await contentF.async('string'));
  const presentation = kid(kid(content.documentElement, 'body'), 'presentation');
  if (presentation?.namespaceURI !== 'urn:oasis:names:tc:opendocument:xmlns:office:1.0') {
    throw new Error('This is not an OpenDocument presentation (office:presentation is missing).');
  }
  const stylesF = zip.file('styles.xml');
  const styles = stylesF ? parseXml(await stylesF.async('string')) : null;
  const ss = new StyleSheet();
  ss.addFonts(descendants(styles, 'font-face-decls')[0] ?? null);
  ss.addFonts(descendants(content, 'font-face-decls')[0] ?? null);
  ss.add(descendants(styles, 'styles')[0] ?? null);
  ss.add(descendants(styles, 'automatic-styles')[0] ?? null);
  const assets: Presentation['assets'] = {};
  const ctx: Ctx = { zip, ss, issues, assets, assetByPath: new Map(), idMap: new Map() };
  const fillImages = new Map<string, string>();
  for (const fi of descendants(styles, 'fill-image')) fillImages.set(fi.getAttribute('draw:name') ?? '', fi.getAttribute('xlink:href') ?? '');

  const pages = kids(presentation, 'page');
  const masterPages = descendants(styles, 'master-page');
  // Resolve the slide master’s page size. A notes page layout can precede it.
  const firstMaster = masterPages.find((master) =>
    master.getAttribute('style:name') === pages[0]?.getAttribute('draw:master-page-name')) ?? masterPages[0];
  const layoutsBySize = [...descendants(styles, 'page-layout'), ...descendants(content, 'page-layout')];
  const pageLayout = layoutsBySize.find((layout) =>
    layout.getAttribute('style:name') === firstMaster?.getAttribute('style:page-layout-name')) ?? layoutsBySize[0];
  const properties = kid(pageLayout, 'page-layout-properties');
  const size = { w: Math.round(len(properties?.getAttribute('fo:page-width'), 960)),
    h: Math.round(len(properties?.getAttribute('fo:page-height'), 540)) };

  // Master pages become layouts under one master.
  const master: Master = { id: uid('master'), name: 'Imported master', background: { color: '#ffffff' }, elements: [] };
  const layouts: Layout[] = [];
  const layoutByName = new Map<string, Layout>();
  for (const mp of masterPages) {
    const bgProps = ss.resolve('drawing-page', mp.getAttribute('draw:style-name'));
    const layout: Layout = {
      id: uid('layout'), name: mp.getAttribute('style:display-name') ?? mp.getAttribute('style:name') ?? 'Layout', masterId: master.id,
      background: await pageBackground(bgProps, ctx, fillImages), elements: (await shapesOf(mp, ctx)).filter((e) => !e.placeholder),
    };
    layouts.push(layout);
    layoutByName.set(mp.getAttribute('style:name') ?? '', layout);
  }
  if (!layouts.length) layouts.push({ id: uid('layout'), name: 'Blank', masterId: master.id, elements: [] });

  // Content styles override after master parsing (names are file-local).
  ss.add(descendants(content, 'automatic-styles')[0] ?? null);

  const slides: Slide[] = [];
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    ctx.slideNo = i + 1;
    const pp = ss.resolve('drawing-page', p.getAttribute('draw:style-name'));
    const elements = await shapesOf(p, ctx);
    const notesEl = kid(p, 'notes');
    let notes = '';
    if (notesEl) {
      const fr = kids(notesEl, 'frame').find((f) => f.getAttribute('presentation:class') === 'notes');
      if (fr) notes = descendants(fr, 'p').map((x) => textOf(x)).join('\n');
    }
    const timing = kids(p).find((node) => node.namespaceURI === 'urn:oasis:names:tc:opendocument:xmlns:animation:1.0');
    if (timing) issues.push({ severity: 'loss', feature: 'Animations', detail: 'ODP object animations were omitted.', slide: i + 1 });
    slides.push({
      id: uid('slide'), layoutId: (layoutByName.get(p.getAttribute('draw:master-page-name') ?? '') ?? layouts[0]).id,
      elements, background: await pageBackground(pp, ctx, fillImages), notes: notes.trim(), hidden: pp.visibility === 'hidden',
      transition: transitionOf(pp, ctx), animations: [],
    });
  }
  const title = textOf(descendants(await (async () => { const m = zip.file('meta.xml'); return m ? parseXml(await m.async('string')) : null; })(), 'title')[0]) || name.replace(/\.odp$/i, '');
  const base = createPresentation({ size, theme: THEMES[0] });
  const merged = new Map<string, FidelityIssue>();
  for (const is of issues) {
    const key = `${is.severity}|${is.feature}|${is.detail}`;
    const m = merged.get(key);
    if (m) m.count = (m.count ?? 1) + 1;
    else merged.set(key, { ...is });
  }
  return {
    doc: { ...base, title, size, masters: [master], layouts, slides: slides.length ? slides : base.slides.map((s) => ({ ...s, layoutId: layouts[0].id })), assets },
    issues: [...merged.values()],
  };
}

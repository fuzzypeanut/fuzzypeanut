/**
 * ODP (OpenDocument Presentation) writer.
 * Text, shapes, images, lines, connectors, tables and charts stay editable.
 */
import JSZip from 'jszip';
import type {
  ArrowKind, Background, ChartElement, ImageElement, LineElement, Paragraph, Presentation, RunStyle, ShapeElement,
  SlideElement, Stroke, TableElement, TextBody, TransitionKind,
} from '../../model/types';
import type { FidelityIssue } from '../../adapters/interfaces';
import { dataUrlToBytes, esc, extFromMime } from '../xml';
import { shapePath, lineEnds, elbowPoints } from '../../model/geometry';
import { resolveColor, resolveFont } from '../../model/util';
import { SOFT_BREAK } from '../../model/text';

const NS = [
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
  'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"',
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
  'xmlns:chart="urn:oasis:names:tc:opendocument:xmlns:chart:1.0"',
  'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"',
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"',
  'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"',
  'xmlns:xlink="http://www.w3.org/1999/xlink"',
  'xmlns:dc="http://purl.org/dc/elements/1.1/"',
  'xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0"',
  'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"',
  'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"',
  'xmlns:smil="urn:oasis:names:tc:opendocument:xmlns:smil-compatible:1.0"',
  'xmlns:anim="urn:oasis:names:tc:opendocument:xmlns:animation:1.0"',
].join(' ');
const DECL = '<?xml version="1.0" encoding="UTF-8"?>\n';

const cm = (px: number) => `${Math.round((px * 2.54 * 100000) / 96) / 100000}cm`;
const pt = (v: number) => `${Math.round(v * 100) / 100}pt`;

class Styles {
  private map = new Map<string, string>();
  xml: string[] = [];
  constructor(private family: string, private prefix: string) {}
  get(props: string): string {
    const key = props;
    if (this.map.has(key)) return this.map.get(key)!;
    const name = `${this.prefix}${this.map.size + 1}`;
    this.map.set(key, name);
    this.xml.push(`<style:style style:name="${name}" style:family="${this.family}">${props}</style:style>`);
    return name;
  }
}

interface Ctx {
  doc: Presentation;
  issues: FidelityIssue[];
  zip: JSZip;
  gr: Styles;
  par: Styles;
  txt: Styles;
  page: Styles;
  misc: Styles;
  lists: Map<string, string>;
  listXml: string[];
  pictures: Map<string, string>;
  fillImages: Map<string, string>;
  fillImageXml: string[];
  manifest: string[];
  chartCount: number;
  slideNo?: number;
  cell: (props: string) => string;
  row: (props: string) => string;
}

const color = (c: string | null | undefined, ctx: Ctx, fb = '#000000') => {
  const v = resolveColor(c, ctx.doc.theme, fb);
  return v.length === 9 ? v.slice(0, 7) : v;
};

function markerName(k: ArrowKind): string | null {
  return k === 'none' ? null : ({ arrow: 'Line_20_Arrow', triangle: 'Arrow', oval: 'Circle', diamond: 'Square_20_45' } as Record<string, string>)[k];
}

function strokeProps(s: Stroke, ctx: Ctx): string {
  if (!s.color) return 'draw:stroke="none"';
  const dash = s.dash === 'solid' ? 'draw:stroke="solid"' : `draw:stroke="dash" draw:stroke-dash="${s.dash === 'dot' ? 'Dot' : s.dash === 'dashDot' ? 'Dash_20_Dot' : 'Dash'}"`;
  return `${dash} svg:stroke-color="${color(s.color, ctx)}" svg:stroke-width="${cm(s.width)}"`;
}

function textAreaProps(body: TextBody): string {
  const [t, r, b, l] = body.insets;
  const va = { top: 'top', middle: 'middle', bottom: 'bottom' }[body.vAlign];
  const fit = body.autofit === 'shrink' ? ' draw:fit-to-size="false" style:shrink-to-fit="true"' : '';
  return `draw:textarea-vertical-align="${va}" draw:textarea-horizontal-align="justify" fo:padding-top="${cm(t)}" fo:padding-right="${cm(r)}" fo:padding-bottom="${cm(b)}" fo:padding-left="${cm(l)}" draw:auto-grow-height="${body.autofit === 'resize'}" draw:auto-grow-width="false" fo:wrap-option="${body.wrap ? 'wrap' : 'no-wrap'}"${fit}`;
}

function textProps(s: RunStyle, ctx: Ctx, scale = 1): string {
  const a: string[] = [];
  if (s.size) a.push(`fo:font-size="${pt(s.size * scale)}"`);
  a.push(`fo:font-weight="${s.bold ? 'bold' : 'normal'}"`);
  a.push(`fo:font-style="${s.italic ? 'italic' : 'normal'}"`);
  if (s.underline || s.link) a.push('style:text-underline-style="solid" style:text-underline-width="auto" style:text-underline-color="font-color"');
  if (s.strike) a.push('style:text-line-through-style="solid"');
  if (s.color) a.push(`fo:color="${color(s.color, ctx)}"`);
  else if (s.link) a.push(`fo:color="${ctx.doc.theme.colors.hlink}"`);
  if (s.highlight) a.push(`fo:background-color="${color(s.highlight, ctx)}"`);
  if (s.font) a.push(`fo:font-family="${esc(resolveFont(s.font, ctx.doc.theme))}"`);
  if (s.baseline) a.push(`style:text-position="${s.baseline} 58%"`);
  return `<style:text-properties ${a.join(' ')}/>`;
}

function paraProps(p: Paragraph): string {
  const a: string[] = [];
  a.push(`fo:text-align="${p.align === 'center' ? 'center' : p.align === 'right' ? 'end' : p.align === 'justify' ? 'justify' : 'start'}"`);
  if (p.spaceBefore) a.push(`fo:margin-top="${pt(p.spaceBefore)}"`);
  if (p.spaceAfter) a.push(`fo:margin-bottom="${pt(p.spaceAfter)}"`);
  if (p.lineHeight) a.push(`fo:line-height="${Math.round(p.lineHeight * 100)}%"`);
  if (!p.list && p.level) a.push(`fo:margin-left="${cm(p.level * 32)}"`);
  return `<style:paragraph-properties ${a.join(' ')}/>`;
}

function listStyle(kind: 'bullet' | 'number', ctx: Ctx): string {
  if (ctx.lists.has(kind)) return ctx.lists.get(kind)!;
  const name = `L${ctx.lists.size + 1}`;
  ctx.lists.set(kind, name);
  const levels = Array.from({ length: 5 }, (_, i) => {
    const props = `<style:list-level-properties text:space-before="${cm(i * 30)}" text:min-label-width="${cm(24)}"/>`;
    return kind === 'bullet'
      ? `<text:list-level-style-bullet text:level="${i + 1}" text:bullet-char="${['•', '◦', '▪', '◦', '▪'][i]}">${props}</text:list-level-style-bullet>`
      : `<text:list-level-style-number text:level="${i + 1}" style:num-format="${['1', 'a', 'i', '1', 'a'][i]}" style:num-suffix=".">${props}</text:list-level-style-number>`;
  }).join('');
  ctx.listXml.push(`<text:list-style style:name="${name}">${levels}</text:list-style>`);
  return name;
}

function paraXml(p: Paragraph, body: TextBody, ctx: Ctx): string {
  const pname = ctx.par.get(paraProps(p));
  const scale = body.fitScale ?? 1;
  const runs = p.runs.map((r) => {
    const style = { ...body.defaults, ...r };
    const tname = ctx.txt.get(textProps(style, ctx, scale));
    const content = r.text.split(SOFT_BREAK).map((t) => esc(t).replace(/ {2,}/g, (m) => ` <text:s text:c="${m.length - 1}"/>`).replace(/\t/g, '<text:tab/>')).join('<text:line-break/>');
    const span = `<text:span text:style-name="${tname}">${content}</text:span>`;
    return r.link ? `<text:a xlink:type="simple" xlink:href="${esc(r.link)}">${span}</text:a>` : span;
  }).join('');
  return `<text:p text:style-name="${pname}">${runs}</text:p>`;
}

function textXml(body: TextBody, ctx: Ctx): string {
  let out = '';
  const ps = body.paragraphs;
  let i = 0;
  while (i < ps.length) {
    const p = ps[i];
    if (!p.list) {
      out += paraXml(p, body, ctx);
      i++;
      continue;
    }
    const kind = p.list;
    const ls = listStyle(kind, ctx);
    let items = '';
    while (i < ps.length && ps[i].list === kind) {
      const q = ps[i];
      let inner = paraXml(q, body, ctx);
      for (let l = 0; l < (q.level ?? 0); l++) inner = `<text:list><text:list-item>${inner}</text:list-item></text:list>`;
      items += `<text:list-item>${inner}</text:list-item>`;
      i++;
    }
    out += `<text:list text:style-name="${ls}">${items}</text:list>`;
  }
  return out;
}

function frameGeom(e: SlideElement): string {
  if (!e.rotation) return `svg:x="${cm(e.x)}" svg:y="${cm(e.y)}" svg:width="${cm(e.w)}" svg:height="${cm(e.h)}"`;
  const th = (e.rotation * Math.PI) / 180;
  const cx = e.x + e.w / 2;
  const cy = e.y + e.h / 2;
  const px = cx + (-e.w / 2) * Math.cos(th) - (-e.h / 2) * Math.sin(th);
  const py = cy + (-e.w / 2) * Math.sin(th) + (-e.h / 2) * Math.cos(th);
  return `svg:width="${cm(e.w)}" svg:height="${cm(e.h)}" draw:transform="rotate (${(-th).toFixed(6)}) translate (${cm(px)} ${cm(py)})"`;
}

const ODF_TYPE: Record<string, string> = {
  rect: 'rectangle', roundRect: 'round-rectangle', ellipse: 'ellipse', triangle: 'isosceles-triangle', rtTriangle: 'right-triangle', diamond: 'diamond',
  parallelogram: 'parallelogram', trapezoid: 'trapezoid', pentagon: 'pentagon', hexagon: 'hexagon', octagon: 'octagon', star5: 'star5', plus: 'cross',
  rightArrow: 'right-arrow', leftArrow: 'left-arrow', upArrow: 'up-arrow', downArrow: 'down-arrow', chevron: 'chevron', homePlate: 'pentagon-right',
  wedgeRectCallout: 'rectangular-callout', heart: 'heart',
};

function enhancedPath(e: ShapeElement): { viewBox: string; path: string } {
  const S = 10;
  const cmds = shapePath(e.shape, e.w * S, e.h * S);
  const path = cmds.map((c) => c[0] + ' ' + (c.slice(1) as number[]).map((n) => Math.round(n)).join(' ')).join(' ') + ' N';
  return { viewBox: `0 0 ${Math.round(e.w * S)} ${Math.round(e.h * S)}`, path };
}

function placeholderClass(e: SlideElement): string {
  return e.placeholder === 'title' ? ' presentation:class="title"' : e.placeholder === 'subtitle' ? ' presentation:class="subtitle"' : '';
}

function shapeXml(e: ShapeElement, ctx: Ctx, id: string): string {
  const op = (e.opacity ?? 1) < 1 ? ` draw:opacity="${Math.round(e.opacity * 100)}%"` : '';
  const fill = e.fill ? `draw:fill="solid" draw:fill-color="${color(e.fill, ctx)}"` : 'draw:fill="none"';
  const gr = ctx.gr.get(`<style:graphic-properties ${fill}${op} ${strokeProps(e.stroke, ctx)} ${textAreaProps(e.text)}/>`);
  const text = textXml(e.text, ctx);
  const link = e.link ? `<office:event-listeners><presentation:event-listener script:event-name="dom:click" presentation:action="show" xlink:href="${esc(e.link)}" xlink:type="simple" xmlns:script="urn:oasis:names:tc:opendocument:xmlns:script:1.0"/></office:event-listeners>` : '';
  if (e.textBox && e.shape === 'rect') {
    return `<draw:frame draw:id="${id}" draw:style-name="${gr}" ${frameGeom(e)}${placeholderClass(e)}${e.name ? ` draw:name="${esc(e.name)}"` : ''}><draw:text-box>${text}</draw:text-box>${link}</draw:frame>`;
  }
  const g = enhancedPath(e);
  const mirror = `${e.flipH ? ' draw:mirror-horizontal="true"' : ''}${e.flipV ? ' draw:mirror-vertical="true"' : ''}`;
  return `<draw:custom-shape draw:id="${id}" draw:style-name="${gr}" ${frameGeom(e)}${e.name ? ` draw:name="${esc(e.name)}"` : ''}>${text}${link}<draw:enhanced-geometry svg:viewBox="${g.viewBox}" draw:type="${ODF_TYPE[e.shape] ?? 'non-primitive'}" draw:enhanced-path="${g.path}"${mirror}/></draw:custom-shape>`;
}

function picture(assetId: string, ctx: Ctx): string | null {
  if (ctx.pictures.has(assetId)) return ctx.pictures.get(assetId)!;
  const a = ctx.doc.assets[assetId];
  if (!a) return null;
  const name = `Pictures/img${ctx.pictures.size + 1}.${extFromMime(a.mime)}`;
  ctx.zip.file(name, dataUrlToBytes(a.data));
  ctx.manifest.push(`<manifest:file-entry manifest:full-path="${name}" manifest:media-type="${a.mime}"/>`);
  ctx.pictures.set(assetId, name);
  return name;
}

function imageXml(e: ImageElement, ctx: Ctx, id: string): string {
  const href = picture(e.assetId, ctx);
  if (!href) return '';
  const a = ctx.doc.assets[e.assetId];
  const c = e.crop;
  const clip = c.l || c.t || c.r || c.b ? ` fo:clip="rect(${cm(c.t * a.h)}, ${cm(c.r * a.w)}, ${cm(c.b * a.h)}, ${cm(c.l * a.w)})"` : '';
  const op = (e.opacity ?? 1) < 1 ? ` draw:image-opacity="${Math.round(e.opacity * 100)}%"` : '';
  const mirror = e.flipH || e.flipV ? ` style:mirror="${[e.flipH ? 'horizontal' : '', e.flipV ? 'vertical' : ''].filter(Boolean).join(' ')}"` : '';
  const gr = ctx.gr.get(`<style:graphic-properties draw:fill="none" ${strokeProps(e.stroke, ctx)}${clip}${op}${mirror}/>`);
  return `<draw:frame draw:id="${id}" draw:style-name="${gr}" ${frameGeom(e)}${e.name ? ` draw:name="${esc(e.name)}"` : ''}><draw:image xlink:href="${href}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"><text:p/></draw:image></draw:frame>`;
}

function lineXml(e: LineElement, ctx: Ctx, idOf: Map<string, string>, id: string): string {
  const ms = markerName(e.startArrow);
  const me = markerName(e.endArrow);
  const mw = cm(Math.max(6, e.stroke.width * 3.5));
  const markers = `${ms ? ` draw:marker-start="${ms}" draw:marker-start-width="${mw}"` : ''}${me ? ` draw:marker-end="${me}" draw:marker-end-width="${mw}"` : ''}`;
  const op = (e.opacity ?? 1) < 1 ? ` svg:stroke-opacity="${Math.round(e.opacity * 100)}%"` : '';
  const gr = ctx.gr.get(`<style:graphic-properties draw:fill="none" ${strokeProps(e.stroke, ctx)}${markers}${op}/>`);
  const [a, b] = lineEnds(e);
  const coords = `svg:x1="${cm(a.x)}" svg:y1="${cm(a.y)}" svg:x2="${cm(b.x)}" svg:y2="${cm(b.y)}"`;
  if (e.connector) {
    const st = e.connector.start ? idOf.get(e.connector.start.elementId) : null;
    const en = e.connector.end ? idOf.get(e.connector.end.elementId) : null;
    const attach = `${st ? ` draw:start-shape="${st}" draw:start-glue-point="${e.connector.start!.site}"` : ''}${en ? ` draw:end-shape="${en}" draw:end-glue-point="${e.connector.end!.site}"` : ''}`;
    const pts = e.connector.kind === 'elbow' ? elbowPoints(a, b) : [a, b];
    const d = pts.map((p, i) => `${i ? 'L' : 'M'}${Math.round(p.x * 26.458)} ${Math.round(p.y * 26.458)}`).join(' ');
    return `<draw:connector draw:id="${id}" draw:style-name="${gr}" draw:type="${e.connector.kind === 'elbow' ? 'standard' : 'line'}" ${coords}${attach} svg:d="${d}"><text:p/></draw:connector>`;
  }
  return `<draw:line draw:id="${id}" draw:style-name="${gr}" ${coords}><text:p/></draw:line>`;
}

function tableXml(e: TableElement, ctx: Ctx, id: string): string {
  const tw = e.colWidths.reduce((a, b) => a + b, 0) || 1;
  const cols = e.colWidths.map((w) => `<table:table-column table:style-name="${ctx.misc.get(`<style:table-column-properties style:column-width="${cm((w / tw) * e.w)}"/>`)}"/>`);
  const border = e.borderWidth ? `${cm(e.borderWidth)} solid ${color(e.borderColor, ctx)}` : 'none';
  const rows = e.rows.map((r) => {
    const cells = r.cells.map((c) => {
      const [t, ri, b, l] = c.text.insets;
      const fill = c.fill ? `draw:fill="solid" draw:fill-color="${color(c.fill, ctx)}"` : 'draw:fill="none"';
      const st = ctx.cell(`<style:graphic-properties ${fill} draw:textarea-vertical-align="${c.text.vAlign}" fo:padding-top="${cm(t)}" fo:padding-right="${cm(ri)}" fo:padding-bottom="${cm(b)}" fo:padding-left="${cm(l)}"/><style:paragraph-properties fo:border="${border}"/>`);
      return `<table:table-cell table:style-name="${st}">${textXml(c.text, ctx)}</table:table-cell>`;
    });
    const rs = ctx.row(`<style:table-row-properties style:row-height="${cm(r.h)}"/>`);
    return `<table:table-row table:style-name="${rs}">${cells.join('')}</table:table-row>`;
  });
  return `<draw:frame draw:id="${id}" ${frameGeom(e)}${e.name ? ` draw:name="${esc(e.name)}"` : ''}><table:table>${cols.join('')}${rows.join('')}</table:table></draw:frame>`;
}

function chartColumn(index: number): string {
  const digit = String.fromCharCode(65 + index % 26);
  return index < 26 ? digit : chartColumn(Math.floor(index / 26) - 1) + digit;
}

function chartXml(e: ChartElement, ctx: Ctx, id: string): string {
  const folder = `Chart${++ctx.chartCount}`;
  const source = 'local-table';
  const chartClass = `chart:${e.chartType === 'pie' ? 'circle' : e.chartType === 'line' ? 'line' : 'bar'}`;
  const series = e.chartType === 'pie' ? e.series.slice(0, 1) : e.series;
  const lastRow = Math.max(e.categories.length + 1, 2);
  const values = (column: string) => `${source}.$${column}$2:.$${column}$${lastRow}`;
  const styles = ['<style:style style:name="plot" style:family="chart"><style:chart-properties chart:vertical="' +
    (e.chartType === 'bar' ? 'true' : 'false') + '"/></style:style>'];
  const seriesXml = series.map((entry, index) => {
    const col = chartColumn(index + 1);
    const style = `series${index}`;
    styles.push(`<style:style style:name="${style}" style:family="chart"><style:chart-properties chart:data-label-number="${e.dataLabels ? 'value' : 'none'}"/><style:graphic-properties draw:fill="solid" draw:fill-color="${color(entry.color, ctx)}" svg:stroke-color="${color(entry.color, ctx)}"/></style:style>`);
    return `<chart:series chart:style-name="${style}" chart:values-cell-range-address="${values(col)}" chart:label-cell-address="${source}.$${col}$1" chart:class="${chartClass}"/>`;
  }).join('');
  const cell = (value: string | number) => typeof value === 'number'
    ? `<table:table-cell office:value-type="float" office:value="${Number.isFinite(value) ? value : 0}"><text:p>${Number.isFinite(value) ? value : 0}</text:p></table:table-cell>`
    : `<table:table-cell office:value-type="string"><text:p>${esc(value)}</text:p></table:table-cell>`;
  const row = (cells: (string | number)[]) => `<table:table-row>${cells.map(cell).join('')}</table:table-row>`;
  const table = `<table:table table:name="${source}"><table:table-header-columns><table:table-column/></table:table-header-columns><table:table-columns>${series.map(() => '<table:table-column/>').join('')}</table:table-columns><table:table-header-rows>${row(['', ...series.map((entry) => entry.name)])}</table:table-header-rows><table:table-rows>${e.categories.map((label, index) => row([label, ...series.map((entry) => entry.values[index] ?? 0)])).join('')}</table:table-rows></table:table>`;
  const axes = `<chart:axis chart:dimension="x" chart:name="primary-x"><chart:categories table:cell-range-address="${values('A')}"/></chart:axis><chart:axis chart:dimension="y" chart:name="primary-y"/>`;
  const title = e.title ? `<chart:title><text:p>${esc(e.title)}</text:p></chart:title>` : '';
  const legend = e.legend ? '<chart:legend chart:legend-position="bottom"/>' : '';
  ctx.zip.file(`${folder}/content.xml`,
    `${DECL}<office:document-content ${NS} office:version="1.3"><office:automatic-styles>${styles.join('')}</office:automatic-styles><office:body><office:chart><chart:chart chart:class="${chartClass}" svg:width="${cm(e.w)}" svg:height="${cm(e.h)}">${title}${legend}<chart:plot-area chart:style-name="plot" chart:data-source-has-labels="both">${axes}${seriesXml}</chart:plot-area>${table}</chart:chart></office:chart></office:body></office:document-content>`);
  ctx.manifest.push(`<manifest:file-entry manifest:full-path="${folder}/" manifest:version="1.3" manifest:media-type="application/vnd.oasis.opendocument.chart"/><manifest:file-entry manifest:full-path="${folder}/content.xml" manifest:media-type="text/xml"/>`);
  return `<draw:frame draw:id="${id}" ${frameGeom(e)}${e.name ? ` draw:name="${esc(e.name)}"` : ''}><draw:object xlink:href="./${folder}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/></draw:frame>`;
}

function elementXml(e: SlideElement, ctx: Ctx, idOf: Map<string, string>): string {
  const id = idOf.get(e.id)!;
  switch (e.type) {
    case 'shape':
      return shapeXml(e, ctx, id);
    case 'image':
      return imageXml(e, ctx, id);
    case 'line':
      return lineXml(e, ctx, idOf, id);
    case 'table':
      return tableXml(e, ctx, id);
    case 'chart':
      return chartXml(e, ctx, id);
  }
}

function objectIds(elements: SlideElement[], prefix: string) {
  return new Map(elements.map((element, index) => [element.id, `${prefix}o${index + 1}`]));
}

function elementsXml(els: SlideElement[], ctx: Ctx, idOf: Map<string, string>): string {
  let out = '';
  let i = 0;
  while (i < els.length) {
    const g = els[i].groupId;
    if (g) {
      let inner = '';
      while (i < els.length && els[i].groupId === g) inner += elementXml(els[i++], ctx, idOf);
      out += `<draw:g>${inner}</draw:g>`;
    } else out += elementXml(els[i++], ctx, idOf);
  }
  return out;
}

const TRANS: Record<Exclude<TransitionKind, 'none'>, string> = {
  fade: 'smil:type="fade" smil:subtype="crossfade"',
  slide: 'smil:type="slideWipe" smil:subtype="fromRight"',
  push: 'smil:type="pushWipe" smil:subtype="fromRight"',
  wipe: 'smil:type="barWipe" smil:subtype="leftToRight"',
  zoom: 'smil:type="irisWipe" smil:subtype="rectangle" smil:direction="reverse"',
  cover: 'smil:type="slideWipe" smil:subtype="fromBottom"',
};

function fillImage(assetId: string, ctx: Ctx): string | null {
  if (ctx.fillImages.has(assetId)) return ctx.fillImages.get(assetId)!;
  const href = picture(assetId, ctx);
  if (!href) return null;
  const name = `Background_${ctx.fillImages.size + 1}`;
  ctx.fillImages.set(assetId, name);
  ctx.fillImageXml.push(`<draw:fill-image draw:name="${name}" xlink:href="${href}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/>`);
  return name;
}

function bgProps(bg: Background | null | undefined, ctx: Ctx): string {
  if (!bg) return '';
  if (bg.image) {
    const name = fillImage(bg.image, ctx);
    if (name) return ` draw:fill="bitmap" draw:fill-image-name="${name}" style:repeat="stretch" draw:fill-color="${color(bg.color, ctx)}"`;
  }
  return ` draw:fill="solid" draw:fill-color="${color(bg.color, ctx, '#ffffff')}"`;
}

export async function exportOdp(doc: Presentation): Promise<{ data: Uint8Array; issues: FidelityIssue[] }> {
  const zip = new JSZip();
  zip.file('mimetype', 'application/vnd.oasis.opendocument.presentation', { compression: 'STORE' });
  const issues: FidelityIssue[] = [];
  const cellStyles = new Styles('table-cell', 'ce');
  const rowStyles = new Styles('table-row', 'ro');
  const ctx: Ctx = {
    doc, issues, zip,
    gr: new Styles('graphic', 'gr'), par: new Styles('paragraph', 'P'), txt: new Styles('text', 'T'), page: new Styles('drawing-page', 'dp'), misc: new Styles('table-column', 'co'),
    lists: new Map(), listXml: [], pictures: new Map(), fillImages: new Map(), fillImageXml: [], manifest: [], chartCount: 0,
    cell: (p) => cellStyles.get(p), row: (p) => rowStyles.get(p),
  };
  issues.push({ severity: 'info', feature: 'Theme colours', detail: 'Theme colour references are written as fixed colours (ODF has no theme colours).' });

  // Master pages: one per layout (master + layout decorations and background).
  const masterXml: string[] = [];
  const masterStyles: string[] = [];
  const masterName = new Map<string, string>();
  doc.layouts.forEach((l, i) => {
    const m = doc.masters.find((x) => x.id === l.masterId) ?? doc.masters[0];
    const name = `M${i + 1}`;
    masterName.set(l.id, name);
    const bg = l.background ?? m.background;
    const dp = `mdp${i + 1}`;
    masterStyles.push(`<style:style style:name="${dp}" style:family="drawing-page"><style:drawing-page-properties${bgProps(bg, ctx)} presentation:background-visible="true" presentation:background-objects-visible="true"/></style:style>`);
    const decoration = [...m.elements.filter((e) => !e.placeholder), ...l.elements.filter((e) => !e.placeholder)];
    const decor = elementsXml(decoration, ctx, objectIds(decoration, `m${i + 1}`));
    masterXml.push(`<style:master-page style:name="${name}" style:display-name="${esc(l.name)}" style:page-layout-name="PM1" draw:style-name="${dp}">${decor}</style:master-page>`);
  });

  let animated = 0;
  const pages = doc.slides.map((s, i) => {
    ctx.slideNo = i + 1;
    const t = s.transition.type !== 'none' ? ` presentation:transition-type="manual" presentation:transition-speed="${s.transition.duration <= 400 ? 'fast' : s.transition.duration <= 800 ? 'medium' : 'slow'}" smil:dur="${s.transition.duration / 1000}s" ${TRANS[s.transition.type]}` : '';
    const dp = ctx.page.get(`<style:drawing-page-properties${s.background ? bgProps(s.background, ctx) : ''} presentation:visibility="${s.hidden ? 'hidden' : 'visible'}" presentation:background-visible="true" presentation:background-objects-visible="true"${t}/>`);
    animated += s.animations.length;
    const ids = objectIds(s.elements, `s${i + 1}`);
    const notes = s.notes.trim()
      ? `<presentation:notes><draw:page-thumbnail presentation:class="page" svg:x="2cm" svg:y="2cm" svg:width="17cm" svg:height="9.6cm" draw:page-number="${i + 1}"/><draw:frame presentation:class="notes" svg:x="2cm" svg:y="12.5cm" svg:width="17cm" svg:height="13cm"><draw:text-box>${s.notes.split('\n').map((l) => `<text:p>${esc(l)}</text:p>`).join('')}</draw:text-box></draw:frame></presentation:notes>`
      : '';
    return `<draw:page draw:name="page${i + 1}" draw:style-name="${dp}" draw:master-page-name="${masterName.get(s.layoutId) ?? 'M1'}">${elementsXml(s.elements, ctx, ids)}${notes}</draw:page>`;
  });

  if (animated) issues.push({ severity: 'loss', feature: 'Animations', detail: `${animated} object animation(s) omitted from ODP. Slide transitions are preserved within the supported subset.` });

  const auto = [...ctx.page.xml, ...ctx.gr.xml, ...ctx.par.xml, ...ctx.txt.xml, ...ctx.misc.xml, ...rowStyles.xml, ...cellStyles.xml, ...ctx.listXml].join('');
  zip.file('content.xml', `${DECL}<office:document-content ${NS} office:version="1.3"><office:automatic-styles>${auto}</office:automatic-styles><office:body><office:presentation>${pages.join('')}</office:presentation></office:body></office:document-content>`);

  const markers = [
    '<draw:marker draw:name="Arrow" svg:viewBox="0 0 20 30" svg:d="M10 0l-10 30h20z"/>',
    '<draw:marker draw:name="Line_20_Arrow" draw:display-name="Line Arrow" svg:viewBox="0 0 1122 2243" svg:d="M0 2108v17 17l12 42 30 34 38 21 43 4 29-8 30-21 25-26 13-34 343-1532 339 1520 13 42 29 34 39 21 42 4 42-12 34-30 21-42v-39-12l-4 4-440-1998-9-42-25-39-38-25-43-8-42 8-38 25-26 39-8 42z"/>',
    '<draw:marker draw:name="Circle" svg:viewBox="0 0 1131 1131" svg:d="M462 1118l-102-29-102-51-93-72-72-93-51-102-29-102-13-105 13-102 29-106 51-102 72-89 93-72 102-50 102-34 106-9 101 9 106 34 98 50 93 72 72 89 51 102 29 106 13 102-13 105-29 102-51 102-72 93-93 72-98 51-106 29-101 13z"/>',
    '<draw:marker draw:name="Square_20_45" draw:display-name="Square 45" svg:viewBox="0 0 1131 1131" svg:d="M0 564l564 567 567-567-567-564z"/>',
  ].join('');
  const dashes = '<draw:stroke-dash draw:name="Dash" draw:style="rect" draw:dots1="1" draw:dots1-length="300%" draw:distance="200%"/><draw:stroke-dash draw:name="Dot" draw:style="round" draw:dots1="1" draw:dots1-length="100%" draw:distance="200%"/><draw:stroke-dash draw:name="Dash_20_Dot" draw:display-name="Dash Dot" draw:style="rect" draw:dots1="1" draw:dots1-length="300%" draw:dots2="1" draw:dots2-length="100%" draw:distance="150%"/>';
  zip.file('styles.xml',
    `${DECL}<office:document-styles ${NS} office:version="1.3"><office:styles>${markers}${dashes}${ctx.fillImageXml.join('')}` +
    `<style:default-style style:family="graphic"><style:graphic-properties draw:fill="none" draw:stroke="none"/><style:text-properties fo:font-size="18pt" fo:color="#000000"/></style:default-style></office:styles>` +
    `<office:automatic-styles><style:page-layout style:name="PM1"><style:page-layout-properties fo:margin-top="0cm" fo:margin-bottom="0cm" fo:margin-left="0cm" fo:margin-right="0cm" fo:page-width="${cm(doc.size.w)}" fo:page-height="${cm(doc.size.h)}" style:print-orientation="landscape"/></style:page-layout>${masterStyles.join('')}${ctx.gr.xml.join('')}${ctx.par.xml.join('')}${ctx.txt.xml.join('')}${ctx.misc.xml.join('')}${rowStyles.xml.join('')}${cellStyles.xml.join('')}${ctx.listXml.join('')}</office:automatic-styles>` +
    `<office:master-styles>${masterXml.join('')}</office:master-styles></office:document-styles>`);
  zip.file('meta.xml', `${DECL}<office:document-meta ${NS} office:version="1.3"><office:meta><dc:title>${esc(doc.title)}</dc:title><meta:generator>FuzzyPeanut Presentations</meta:generator></office:meta></office:document-meta>`);
  zip.file('META-INF/manifest.xml',
    `${DECL}<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3"><manifest:file-entry manifest:full-path="/" manifest:version="1.3" manifest:media-type="application/vnd.oasis.opendocument.presentation"/>` +
    `<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/><manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/><manifest:file-entry manifest:full-path="meta.xml" manifest:media-type="text/xml"/>${ctx.manifest.join('')}</manifest:manifest>`);
  const data = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', mimeType: 'application/vnd.oasis.opendocument.presentation' });
  return { data, issues };
}

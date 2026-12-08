/**
 * PPTX (Office Open XML PresentationML) writer.
 * Writes editable shapes, text, pictures, lines/connectors, tables and native
 * charts. See docs/INTEROP.md for the supported subset.
 */
import JSZip from 'jszip';
import type {
  ArrowKind, Background, ChartElement, ColorRef, DashKind, ImageElement, Layout, LineElement, Paragraph, Presentation,
  RunStyle, ShapeElement, Slide, SlideElement, TableElement, TextBody, TransitionKind,
} from '../../model/types';
import type { FidelityIssue } from '../../adapters/interfaces';
import { dataUrlToBytes, esc, extFromMime, toEmu } from '../xml';
import { pieColor } from '../../model/chart';
import { resolveColor } from '../../model/util';
import { SOFT_BREAK } from '../../model/text';

const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const NS_C = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const CT = 'application/vnd.openxmlformats-officedocument.presentationml';
const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

export interface ImageConverter {
  /** Convert images PowerPoint cannot show (e.g. SVG/WebP) to PNG. Return null if impossible. */
  (dataUrl: string, w: number, h: number): Promise<string | null>;
}

class Rels {
  items: { id: string; type: string; target: string; external?: boolean }[] = [];
  add(type: string, target: string, external = false): string {
    const existing = this.items.find((i) => i.type === type && i.target === target);
    if (existing) return existing.id;
    const id = `rId${this.items.length + 1}`;
    this.items.push({ id, type, target, external });
    return id;
  }
  xml(): string {
    return `${XML_DECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${this.items
      .map((i) => `<Relationship Id="${i.id}" Type="${REL}/${i.type}" Target="${esc(i.target)}"${i.external ? ' TargetMode="External"' : ''}/>`)
      .join('')}</Relationships>`;
  }
}

const SCHEME: Record<string, string> = { dk1: 'tx1', lt1: 'bg1', dk2: 'tx2', lt2: 'bg2' };

function colorXml(c: ColorRef | null | undefined, opacity = 1): string {
  if (!c) return '';
  const alpha = opacity < 1 ? `<a:alpha val="${Math.round(opacity * 100000)}"/>` : '';
  if (c.startsWith('theme:')) {
    const k = c.slice(6);
    return `<a:schemeClr val="${SCHEME[k] ?? k}">${alpha}</a:schemeClr>`;
  }
  let hex = c.replace('#', '');
  if (hex.length === 3) hex = hex.split('').map((x) => x + x).join('');
  let a = opacity;
  if (hex.length === 8) {
    a *= parseInt(hex.slice(6), 16) / 255;
    hex = hex.slice(0, 6);
  }
  const alpha2 = a < 1 ? `<a:alpha val="${Math.round(a * 100000)}"/>` : '';
  return `<a:srgbClr val="${hex.toUpperCase()}">${alpha2}</a:srgbClr>`;
}

const solid = (c: ColorRef | null | undefined, opacity = 1) => (c ? `<a:solidFill>${colorXml(c, opacity)}</a:solidFill>` : '<a:noFill/>');

const DASH: Record<DashKind, string> = { solid: 'solid', dash: 'dash', dot: 'sysDot', dashDot: 'dashDot' };
const ARROW: Record<ArrowKind, string> = { none: 'none', arrow: 'arrow', triangle: 'triangle', oval: 'oval', diamond: 'diamond' };

function lnXml(color: ColorRef | null, width: number, dash: DashKind, opacity: number, extra = ''): string {
  if (!color) return '<a:ln><a:noFill/></a:ln>';
  return `<a:ln w="${toEmu(width)}">${solid(color, opacity)}<a:prstDash val="${DASH[dash]}"/>${extra}</a:ln>`;
}

function fontXml(f: string | undefined): string {
  if (!f) return '';
  const face = f === 'theme:heading' ? '+mj-lt' : f === 'theme:body' ? '+mn-lt' : f;
  return `<a:latin typeface="${esc(face)}"/><a:cs typeface="${esc(face)}"/>`;
}

interface Ctx {
  rels: Rels;
  doc: Presentation;
  issues: FidelityIssue[];
  slideNo?: number;
  media: Map<string, string>;
  zip: JSZip;
  nextId: () => number;
  numId: Map<string, number>;
  charts: { n: number };
  images: Map<string, string>;
}

function rPr(s: RunStyle, ctx: Ctx, opacity: number, tag = 'a:rPr'): string {
  const at = [`lang="en-US"`];
  if (s.size) at.push(`sz="${Math.round(s.size * 100)}"`);
  if (s.bold) at.push('b="1"');
  if (s.italic) at.push('i="1"');
  if (s.underline) at.push('u="sng"');
  if (s.strike) at.push('strike="sngStrike"');
  if (s.baseline) at.push(`baseline="${s.baseline === 'super' ? 30000 : -25000}"`);
  at.push('dirty="0"');
  let inner = '';
  if (s.color) inner += solid(s.color, opacity);
  if (s.highlight) inner += `<a:highlight>${colorXml(s.highlight)}</a:highlight>`;
  inner += fontXml(s.font);
  if (s.link && tag === 'a:rPr') {
    if (/^https?:|^mailto:/i.test(s.link)) inner += `<a:hlinkClick r:id="${ctx.rels.add('hyperlink', s.link, true)}"/>`;
    else ctx.issues.push({ severity: 'warning', feature: 'Internal link', detail: `Link "${s.link}" is not exported.`, slide: ctx.slideNo });
  }
  return `<${tag} ${at.join(' ')}>${inner}</${tag}>`;
}

function pPr(p: Paragraph): string {
  const at: string[] = [];
  const lvl = p.level ?? 0;
  if (p.align) at.push(`algn="${{ left: 'l', center: 'ctr', right: 'r', justify: 'just' }[p.align]}"`);
  if (lvl) at.push(`lvl="${lvl}"`);
  if (p.list) {
    at.push(`marL="${toEmu(lvl * 24 + 24)}" indent="${toEmu(-21)}"`);
  } else if (lvl) at.push(`marL="${toEmu(lvl * 24)}" indent="0"`);
  else at.push('marL="0" indent="0"');
  let inner = '';
  if (p.lineHeight) inner += `<a:lnSpc><a:spcPct val="${Math.round(p.lineHeight * 100000)}"/></a:lnSpc>`;
  if (p.spaceBefore) inner += `<a:spcBef><a:spcPts val="${Math.round(p.spaceBefore * 100)}"/></a:spcBef>`;
  if (p.spaceAfter) inner += `<a:spcAft><a:spcPts val="${Math.round(p.spaceAfter * 100)}"/></a:spcAft>`;
  if (p.list === 'bullet') inner += `<a:buFont typeface="Arial"/><a:buChar char="${['•', '◦', '▪'][lvl % 3]}"/>`;
  else if (p.list === 'number') inner += `<a:buFont typeface="+mj-lt"/><a:buAutoNum type="${['arabicPeriod', 'alphaLcPeriod', 'romanLcPeriod'][lvl % 3]}"/>`;
  else inner += '<a:buNone/>';
  return `<a:pPr ${at.join(' ')}>${inner}</a:pPr>`;
}

function paragraphsXml(body: TextBody, ctx: Ctx, opacity: number): string {
  return body.paragraphs
    .map((p) => {
      let runs = '';
      for (const r of p.runs) {
        const style = { ...body.defaults, ...r };
        const parts = r.text.split(SOFT_BREAK);
        parts.forEach((t, i) => {
          if (i > 0) runs += `<a:br>${rPr(style, ctx, opacity)}</a:br>`;
          if (t) runs += `<a:r>${rPr(style, ctx, opacity)}<a:t>${esc(t)}</a:t></a:r>`;
        });
      }
      const end = { ...body.defaults, ...(p.runs[p.runs.length - 1] ?? {}) };
      return `<a:p>${pPr(p)}${runs}${rPr({ ...end, link: undefined }, ctx, opacity, 'a:endParaRPr')}</a:p>`;
    })
    .join('');
}

function bodyPr(body: TextBody, extra = ''): string {
  const [t, r, b, l] = body.insets;
  const anchor = { top: 't', middle: 'ctr', bottom: 'b' }[body.vAlign];
  const fit = body.autofit === 'shrink'
    ? `<a:normAutofit${body.fitScale && body.fitScale < 1 ? ` fontScale="${Math.round(body.fitScale * 100000)}"` : ''}/>`
    : body.autofit === 'resize' ? '<a:spAutoFit/>' : '<a:noAutofit/>';
  return `<a:bodyPr wrap="${body.wrap ? 'square' : 'none'}" lIns="${toEmu(l)}" tIns="${toEmu(t)}" rIns="${toEmu(r)}" bIns="${toEmu(b)}" rtlCol="0" anchor="${anchor}"${extra}>${fit}</a:bodyPr>`;
}

function xfrm(e: SlideElement, tag = 'a:xfrm'): string {
  const at: string[] = [];
  if (e.rotation) at.push(`rot="${Math.round(((e.rotation % 360) + 360) % 360 * 60000)}"`);
  if (e.flipH) at.push('flipH="1"');
  if (e.flipV) at.push('flipV="1"');
  return `<${tag}${at.length ? ' ' + at.join(' ') : ''}><a:off x="${toEmu(e.x)}" y="${toEmu(e.y)}"/><a:ext cx="${toEmu(Math.max(0, e.w))}" cy="${toEmu(Math.max(0, e.h))}"/></${tag}>`;
}

function cNvPr(e: SlideElement, ctx: Ctx, kind: string): string {
  const id = ctx.numId.get(e.id) ?? ctx.nextId();
  const name = esc(e.name || `${kind} ${id}`);
  let link = '';
  if (e.link) {
    if (/^https?:|^mailto:/i.test(e.link)) link = `<a:hlinkClick r:id="${ctx.rels.add('hyperlink', e.link, true)}"/>`;
    else ctx.issues.push({ severity: 'warning', feature: 'Internal link', detail: `Object link "${e.link}" is not exported.`, slide: ctx.slideNo });
  }
  return `<p:cNvPr id="${id}" name="${name}">${link}</p:cNvPr>`;
}

const PH: Record<string, string> = { title: 'type="title"', subtitle: 'type="subTitle" idx="1"', body: 'type="body"' };

function phXml(e: SlideElement, phIndex: Map<string, number>): string {
  if (!e.placeholder) return '<p:nvPr/>';
  if (e.placeholder === 'body') {
    const n = (phIndex.get('body') ?? 0) + 1;
    phIndex.set('body', n);
    return `<p:nvPr><p:ph type="body" idx="${n + 1}"/></p:nvPr>`;
  }
  return `<p:nvPr><p:ph ${PH[e.placeholder]}/></p:nvPr>`;
}

function shapeXml(e: ShapeElement, ctx: Ctx, ph: Map<string, number>): string {
  const op = e.opacity ?? 1;
  return `<p:sp><p:nvSpPr>${cNvPr(e, ctx, e.textBox ? 'TextBox' : 'Shape')}<p:cNvSpPr${e.textBox ? ' txBox="1"' : ''}/>${phXml(e, ph)}</p:nvSpPr>` +
    `<p:spPr>${xfrm(e)}<a:prstGeom prst="${e.shape}"><a:avLst/></a:prstGeom>${solid(e.fill, op)}${lnXml(e.stroke.color, e.stroke.width, e.stroke.dash, op)}</p:spPr>` +
    `<p:txBody>${bodyPr(e.text)}<a:lstStyle/>${paragraphsXml(e.text, ctx, op)}</p:txBody></p:sp>`;
}

async function mediaTarget(assetId: string, ctx: Ctx, convert?: ImageConverter): Promise<string | null> {
  if (ctx.media.has(assetId)) return ctx.media.get(assetId)!;
  const asset = ctx.doc.assets[assetId];
  if (!asset) return null;
  let data = asset.data;
  let mime = asset.mime;
  if (!['image/png', 'image/jpeg', 'image/gif', 'image/bmp'].includes(mime)) {
    const png = convert ? await convert(data, asset.w, asset.h) : null;
    if (!png) {
      ctx.issues.push({ severity: 'loss', feature: 'Image format', detail: `${mime} image could not be converted and was left out.` });
      return null;
    }
    data = png;
    mime = 'image/png';
    ctx.issues.push({ severity: 'info', feature: 'Image format', detail: `${asset.mime} image converted to PNG.` });
  }
  const name = `media/image${ctx.media.size + 1}.${extFromMime(mime)}`;
  ctx.zip.file(`ppt/${name}`, dataUrlToBytes(data));
  ctx.media.set(assetId, `../${name}`);
  return `../${name}`;
}

async function picXml(e: ImageElement, ctx: Ctx, convert?: ImageConverter): Promise<string> {
  const target = await mediaTarget(e.assetId, ctx, convert);
  if (!target) return '';
  const rid = ctx.rels.add('image', target);
  const c = e.crop;
  const pct = (v: number) => Math.round(v * 100000);
  const src = c.l || c.t || c.r || c.b ? `<a:srcRect l="${pct(c.l)}" t="${pct(c.t)}" r="${pct(c.r)}" b="${pct(c.b)}"/>` : '<a:srcRect/>';
  const alpha = (e.opacity ?? 1) < 1 ? `<a:alphaModFix amt="${Math.round(e.opacity * 100000)}"/>` : '';
  return `<p:pic><p:nvPicPr>${cNvPr(e, ctx, 'Picture')}<p:cNvPicPr><a:picLocks noChangeAspect="${e.lockAspect ? 1 : 0}"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>` +
    `<p:blipFill><a:blip r:embed="${rid}">${alpha}</a:blip>${src}<a:stretch><a:fillRect/></a:stretch></p:blipFill>` +
    `<p:spPr>${xfrm(e)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${lnXml(e.stroke.color, e.stroke.width, e.stroke.dash, 1)}</p:spPr></p:pic>`;
}

const SITE_TO_PPTX = [0, 3, 2, 1];

function lineXml(e: LineElement, ctx: Ctx): string {
  const geom = e.connector ? (e.connector.kind === 'elbow' ? 'bentConnector3' : 'straightConnector1') : 'line';
  let cxn = '';
  if (e.connector) {
    const st = e.connector.start && ctx.numId.get(e.connector.start.elementId);
    const en = e.connector.end && ctx.numId.get(e.connector.end.elementId);
    if (st) cxn += `<a:stCxn id="${st}" idx="${SITE_TO_PPTX[e.connector.start!.site] ?? 0}"/>`;
    if (en) cxn += `<a:endCxn id="${en}" idx="${SITE_TO_PPTX[e.connector.end!.site] ?? 0}"/>`;
  }
  const heads = `<a:headEnd type="${ARROW[e.startArrow]}"/><a:tailEnd type="${ARROW[e.endArrow]}"/>`;
  return `<p:cxnSp><p:nvCxnSpPr>${cNvPr(e, ctx, e.connector ? 'Connector' : 'Line')}<p:cNvCxnSpPr>${cxn}</p:cNvCxnSpPr><p:nvPr/></p:nvCxnSpPr>` +
    `<p:spPr>${xfrm({ ...e, rotation: e.rotation })}<a:prstGeom prst="${geom}"><a:avLst/></a:prstGeom>${lnXml(e.stroke.color, e.stroke.width, e.stroke.dash, e.opacity ?? 1, heads)}</p:spPr></p:cxnSp>`;
}

function tableXml(e: TableElement, ctx: Ctx): string {
  const border = (tag: string) => (e.borderWidth ? `<a:${tag} w="${toEmu(e.borderWidth)}">${solid(e.borderColor)}</a:${tag}>` : `<a:${tag}><a:noFill/></a:${tag}>`);
  const tw = e.colWidths.reduce((a, b) => a + b, 0) || 1;
  const cols = e.colWidths.map((w) => `<a:gridCol w="${toEmu((w / tw) * e.w)}"/>`).join('');
  const rows = e.rows
    .map((r) => `<a:tr h="${toEmu(r.h)}">${r.cells
      .map((c) => {
        const [t, ri, b, l] = c.text.insets;
        const anchor = { top: 't', middle: 'ctr', bottom: 'b' }[c.text.vAlign];
        return `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/>${paragraphsXml(c.text, ctx, e.opacity ?? 1)}</a:txBody>` +
          `<a:tcPr marL="${toEmu(l)}" marR="${toEmu(ri)}" marT="${toEmu(t)}" marB="${toEmu(b)}" anchor="${anchor}">${border('lnL')}${border('lnR')}${border('lnT')}${border('lnB')}${solid(c.fill, e.opacity ?? 1)}</a:tcPr></a:tc>`;
      })
      .join('')}</a:tr>`)
    .join('');
  return `<p:graphicFrame><p:nvGraphicFramePr>${cNvPr(e, ctx, 'Table')}<p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>` +
    `${xfrm(e, 'p:xfrm')}<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1" bandRow="1"/><a:tblGrid>${cols}</a:tblGrid>${rows}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
}

function colLetter(i: number): string {
  let s = '';
  i++;
  while (i > 0) {
    const m = (i - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    i = Math.floor((i - 1) / 26);
  }
  return s;
}

/** A small, self-contained chart workbook. User labels are inline text, never formulas. */
async function chartWorkbook(chart: ChartElement): Promise<Uint8Array> {
  const zip = new JSZip();
  const x = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const cell = (col: number, row: number, value: string | number) => {
    const ref = colLetter(col) + row;
    return typeof value === 'string'
      ? `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${esc(value)}</t></is></c>`
      : `<c r="${ref}"><v>${Number.isFinite(value) ? value : 0}</v></c>`;
  };
  const rows = [
    ['Category', ...chart.series.map(series => series.name)],
    ...chart.categories.map((label, index) => [label, ...chart.series.map(series => series.values[index] ?? 0)]),
  ].map((values, i) => `<row r="${i + 1}">${values.map((value, column) => cell(column, i + 1, value)).join('')}</row>`);
  const root = new Rels();
  root.add('officeDocument', 'xl/workbook.xml');
  const rels = new Rels();
  const sheet = rels.add('worksheet', 'worksheets/sheet1.xml');
  zip.file('_rels/.rels', root.xml());
  zip.file('xl/_rels/workbook.xml.rels', rels.xml());
  zip.file('xl/workbook.xml', `${XML_DECL}<workbook xmlns="${x}" xmlns:r="${NS_R}"><sheets><sheet name="Sheet1" sheetId="1" r:id="${sheet}"/></sheets></workbook>`);
  zip.file('xl/worksheets/sheet1.xml', `${XML_DECL}<worksheet xmlns="${x}"><sheetData>${rows.join('')}</sheetData></worksheet>`);
  zip.file('[Content_Types].xml', `${XML_DECL}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`);
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

export function chartPartXml(c: ChartElement, doc: Presentation, workbook?: string): string {
  const n = c.categories.length;
  const cat = `<c:cat><c:strRef><c:f>Sheet1!$A$2:$A$${n + 1}</c:f><c:strCache><c:ptCount val="${n}"/>${c.categories.map((v, i) => `<c:pt idx="${i}"><c:v>${esc(v)}</c:v></c:pt>`).join('')}</c:strCache></c:strRef></c:cat>`;
  const dl = c.dataLabels
    ? '<c:dLbls><c:showLegendKey val="0"/><c:showVal val="1"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/></c:dLbls>'
    : '';
  const series = (c.chartType === 'pie' ? c.series.slice(0, 1) : c.series).map((s, si) => {
    const col = colLetter(si + 1);
    const tx = `<c:tx><c:strRef><c:f>Sheet1!$${col}$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>${esc(s.name)}</c:v></c:pt></c:strCache></c:strRef></c:tx>`;
    const val = `<c:val><c:numRef><c:f>Sheet1!$${col}$2:$${col}$${n + 1}</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="${n}"/>${c.categories.map((_, i) => `<c:pt idx="${i}"><c:v>${Number(s.values[i] ?? 0)}</c:v></c:pt>`).join('')}</c:numCache></c:numRef></c:val>`;
    const hex = resolveColor(s.color, doc.theme, '#4472c4');
    const sp = c.chartType === 'line'
      ? `<c:spPr><a:ln w="28575" cap="rnd">${solid(hex)}<a:round/></a:ln></c:spPr>`
      : `<c:spPr>${solid(hex)}</c:spPr>`;
    const head = `<c:idx val="${si}"/><c:order val="${si}"/>${tx}${sp}`;
    if (c.chartType === 'pie') {
      const dpts = c.categories.map((_, i) => `<c:dPt><c:idx val="${i}"/><c:bubble3D val="0"/><c:spPr>${solid(pieColor(i, doc.theme))}<a:ln w="19050">${solid('#FFFFFF')}</a:ln></c:spPr></c:dPt>`).join('');
      return `<c:ser>${head}${dpts}${dl}${cat}${val}</c:ser>`;
    }
    if (c.chartType === 'line') return `<c:ser>${head}<c:marker><c:symbol val="circle"/><c:size val="6"/></c:marker>${dl}${cat}${val}<c:smooth val="0"/></c:ser>`;
    return `<c:ser>${head}<c:invertIfNegative val="0"/>${dl}${cat}${val}</c:ser>`;
  }).join('');
  const axes = (catPos: string, valPos: string) =>
    `<c:catAx><c:axId val="5001"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="${catPos}"/><c:numFmt formatCode="General" sourceLinked="1"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:crossAx val="5002"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/><c:noMultiLvlLbl val="0"/></c:catAx>` +
    `<c:valAx><c:axId val="5002"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="${valPos}"/><c:majorGridlines><c:spPr><a:ln w="9525">${solid('#D9D9D9')}</a:ln></c:spPr></c:majorGridlines><c:numFmt formatCode="General" sourceLinked="1"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:crossAx val="5001"/><c:crosses val="autoZero"/><c:crossBetween val="between"/></c:valAx>`;
  let plot = '';
  if (c.chartType === 'pie') plot = `<c:pieChart><c:varyColors val="1"/>${series}<c:firstSliceAng val="0"/></c:pieChart>`;
  else if (c.chartType === 'line') plot = `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${series}<c:marker val="1"/><c:axId val="5001"/><c:axId val="5002"/></c:lineChart>${axes('b', 'l')}`;
  else plot = `<c:barChart><c:barDir val="${c.chartType === 'bar' ? 'bar' : 'col'}"/><c:grouping val="clustered"/><c:varyColors val="0"/>${series}<c:gapWidth val="80"/><c:axId val="5001"/><c:axId val="5002"/></c:barChart>${c.chartType === 'bar' ? axes('l', 'b') : axes('b', 'l')}`;
  const title = c.title
    ? `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="${Math.round(c.fontSize * 1.3 * 100)}" b="1"/></a:pPr><a:r><a:rPr lang="en-US" sz="${Math.round(c.fontSize * 1.3 * 100)}" b="1"/><a:t>${esc(c.title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title><c:autoTitleDeleted val="0"/>`
    : '<c:autoTitleDeleted val="1"/>';
  const legend = c.legend ? '<c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend>' : '';
  const txt = `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="${Math.round(c.fontSize * 100)}">${solid(c.textColor)}</a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>`;
  return `${XML_DECL}<c:chartSpace xmlns:c="${NS_C}" xmlns:a="${NS_A}" xmlns:r="${NS_R}"><c:roundedCorners val="0"/><c:chart>${title}<c:plotArea><c:layout/>${plot}</c:plotArea>${legend}<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart><c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr>${txt}${workbook ? `<c:externalData r:id="${workbook}"><c:autoUpdate val="0"/></c:externalData>` : ''}</c:chartSpace>`;
}

async function chartXml(e: ChartElement, ctx: Ctx): Promise<string> {
  const n = ++ctx.charts.n;
  const rels = new Rels();
  const workbook = rels.add('package', `../embeddings/chart${n}.xlsx`);
  ctx.zip.file(`ppt/embeddings/chart${n}.xlsx`, await chartWorkbook(e));
  ctx.zip.file(`ppt/charts/_rels/chart${n}.xml.rels`, rels.xml());
  ctx.zip.file(`ppt/charts/chart${n}.xml`, chartPartXml(e, ctx.doc, workbook));
  const rid = ctx.rels.add('chart', `../charts/chart${n}.xml`);
  return `<p:graphicFrame><p:nvGraphicFramePr>${cNvPr(e, ctx, 'Chart')}<p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>${xfrm(e, 'p:xfrm')}` +
    `<a:graphic><a:graphicData uri="${NS_C}"><c:chart xmlns:c="${NS_C}" r:id="${rid}"/></a:graphicData></a:graphic></p:graphicFrame>`;
}

async function elementXml(e: SlideElement, ctx: Ctx, ph: Map<string, number>, convert?: ImageConverter): Promise<string> {
  switch (e.type) {
    case 'shape':
      return shapeXml(e, ctx, ph);
    case 'image':
      return picXml(e, ctx, convert);
    case 'line':
      return lineXml(e, ctx);
    case 'table':
      return tableXml(e, ctx);
    case 'chart':
      return chartXml(e, ctx);
  }
}

async function treeXml(els: SlideElement[], ctx: Ctx, convert?: ImageConverter): Promise<string> {
  const ph = new Map<string, number>();
  // Pre-assign numeric shape ids so connectors can reference shapes that come later.
  ctx.numId = new Map(els.map((e, i) => [e.id, i + 2]));
  let groupId = els.length + 2;
  let out = '';
  let i = 0;
  while (i < els.length) {
    const e = els[i];
    if (e.groupId) {
      const members: SlideElement[] = [];
      while (i < els.length && els[i].groupId === e.groupId) members.push(els[i++]);
      if (members.length > 1) {
        const gid = groupId++;
        const xs = members.map((m) => m.x);
        const ys = members.map((m) => m.y);
        const gx = Math.min(...xs);
        const gy = Math.min(...ys);
        const gw = Math.max(...members.map((m) => m.x + m.w)) - gx;
        const gh = Math.max(...members.map((m) => m.y + m.h)) - gy;
        const off = `<a:off x="${toEmu(gx)}" y="${toEmu(gy)}"/><a:ext cx="${toEmu(gw)}" cy="${toEmu(gh)}"/>`;
        const ch = `<a:chOff x="${toEmu(gx)}" y="${toEmu(gy)}"/><a:chExt cx="${toEmu(gw)}" cy="${toEmu(gh)}"/>`;
        let inner = '';
        for (const m of members) inner += await elementXml(m, ctx, ph, convert);
        out += `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${gid}" name="Group ${gid}"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm>${off}${ch}</a:xfrm></p:grpSpPr>${inner}</p:grpSp>`;
      } else out += await elementXml(members[0], ctx, ph, convert);
      continue;
    }
    out += await elementXml(e, ctx, ph, convert);
    i++;
  }
  return out;
}

function bgXml(bg: Background | null | undefined, ctx: Ctx, imgTarget: string | null): string {
  if (!bg) return '';
  if (bg.image && imgTarget) {
    const rid = ctx.rels.add('image', imgTarget);
    return `<p:bg><p:bgPr><a:blipFill dpi="0" rotWithShape="1"><a:blip r:embed="${rid}"/><a:srcRect/><a:stretch><a:fillRect/></a:stretch></a:blipFill><a:effectLst/></p:bgPr></p:bg>`;
  }
  return `<p:bg><p:bgPr>${solid(bg.color)}<a:effectLst/></p:bgPr></p:bg>`;
}

const spTreeHead = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
const ROOT_NS = `xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"`;

function timingXml(slide: Slide, ctx: Ctx): string {
  let next = 3;
  let omitted = 0;
  const effects = slide.animations.flatMap((effect) => {
    const target = ctx.numId.get(effect.elementId);
    if (effect.effect !== 'appear' || effect.trigger !== 'click' || effect.delay !== 0 || !target) {
      omitted++;
      return [];
    }
    const step = next++;
    const effectId = next++;
    const setId = next++;
    return [`<p:par><p:cTn id="${step}" fill="hold"><p:stCondLst><p:cond delay="indefinite"/></p:stCondLst><p:childTnLst>`
      + `<p:par><p:cTn id="${effectId}" presetID="1" presetClass="entr" presetSubtype="0" fill="hold" nodeType="clickEffect"><p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst>`
      + `<p:set><p:cBhvr><p:cTn id="${setId}" dur="1" fill="hold"/><p:tgtEl><p:spTgt spid="${target}"/></p:tgtEl><p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst></p:cBhvr><p:to><p:strVal val="visible"/></p:to></p:set>`
      + '</p:childTnLst></p:cTn></p:par></p:childTnLst></p:cTn></p:par>'];
  });
  if (omitted) ctx.issues.push({ severity: 'loss', feature: 'Animations', detail: `${omitted} unsupported animation(s) omitted. PPTX supports only immediate on-click appearances.`, slide: ctx.slideNo });
  if (!effects.length) return '';
  return `<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst><p:seq concurrent="1" nextAc="seek"><p:cTn id="2" dur="indefinite" nodeType="mainSeq"><p:childTnLst>${effects.join('')}</p:childTnLst></p:cTn><p:nextCondLst><p:cond evt="onNext" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:nextCondLst></p:seq></p:childTnLst></p:cTn></p:par></p:tnLst></p:timing>`;
}

function transitionXml(t: Slide['transition']): string {
  if (t.type === 'none') return '';
  const spd = t.duration <= 400 ? 'fast' : t.duration <= 800 ? 'med' : 'slow';
  const inner: Record<Exclude<TransitionKind, 'none'>, string> = {
    fade: '<p:fade/>', slide: '<p:cover dir="l"/>', push: '<p:push dir="l"/>', wipe: '<p:wipe dir="r"/>', zoom: '<p:zoom/>', cover: '<p:cover dir="u"/>',
  };
  return `<p:transition spd="${spd}">${inner[t.type]}</p:transition>`;
}

function themeXml(doc: Presentation, name = doc.theme.name): string {
  const c = doc.theme.colors;
  const clr = (tag: string, hex: string) => `<a:${tag}><a:srgbClr val="${hex.replace('#', '').toUpperCase()}"/></a:${tag}>`;
  const f = doc.theme.fonts;
  return `${XML_DECL}<a:theme xmlns:a="${NS_A}" name="${esc(name)}"><a:themeElements><a:clrScheme name="${esc(name)}">` +
    clr('dk1', c.dk1) + clr('lt1', c.lt1) + clr('dk2', c.dk2) + clr('lt2', c.lt2) + clr('accent1', c.accent1) + clr('accent2', c.accent2) +
    clr('accent3', c.accent3) + clr('accent4', c.accent4) + clr('accent5', c.accent5) + clr('accent6', c.accent6) + clr('hlink', c.hlink) + clr('folHlink', c.hlink) +
    `</a:clrScheme><a:fontScheme name="${esc(name)}"><a:majorFont><a:latin typeface="${esc(f.heading)}"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="${esc(f.body)}"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>` +
    `<a:fmtScheme name="Office"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>` +
    `<a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>` +
    `<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>` +
    `<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>` +
    `</a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>`;
}

const CLRMAP = 'bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"';

function lvlStyles(size: number, font: string, color = 'tx1'): string {
  return [0, 1, 2, 3, 4].map((i) => `<a:lvl${i + 1}pPr marL="${toEmu(i * 24)}" algn="l"><a:defRPr sz="${size * 100}"><a:solidFill><a:schemeClr val="${color}"/></a:solidFill><a:latin typeface="${font}"/></a:defRPr></a:lvl${i + 1}pPr>`).join('');
}

export interface PptxOptions {
  convertImage?: ImageConverter;
}

export async function exportPptx(doc: Presentation, opts: PptxOptions = {}): Promise<{ data: Uint8Array; issues: FidelityIssue[] }> {
  const zip = new JSZip();
  const issues: FidelityIssue[] = [];
  const media = new Map<string, string>();
  const charts = { n: 0 };
  const ct: string[] = [];
  const presRels = new Rels();
  const mkCtx = (rels: Rels, slideNo?: number): Ctx => {
    let n = 100000;
    return { rels, doc, issues, slideNo, media, zip, nextId: () => n++, numId: new Map(), charts, images: new Map() };
  };

  const masterIndex = new Map(doc.masters.map((master, index) => [master.id, index]));
  const layoutMaster = (layout: Layout) => masterIndex.get(layout.masterId) ?? 0;
  const masterIds: string[] = [];
  for (const [index, master] of doc.masters.entries()) {
    const masterRels = new Rels();
    const masterCtx = mkCtx(masterRels);
    const masterBgImg = master.background.image ? await mediaTarget(master.background.image, masterCtx, opts.convertImage) : null;
    const masterTree = await treeXml(master.elements, masterCtx, opts.convertImage);
    const layoutIds = doc.layouts.flatMap((layout, i) => layoutMaster(layout) === index
      ? [`<p:sldLayoutId id="${2147483648 + doc.masters.length + i}" r:id="${masterRels.add('slideLayout', `../slideLayouts/slideLayout${i + 1}.xml`)}"/>`] : []);
    masterRels.add('theme', '../theme/theme1.xml');
    zip.file(`ppt/slideMasters/slideMaster${index + 1}.xml`,
      `${XML_DECL}<p:sldMaster ${ROOT_NS}><p:cSld name="${esc(master.name)}">${bgXml(master.background, masterCtx, masterBgImg) || '<p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg>'}<p:spTree>${spTreeHead}${masterTree}</p:spTree></p:cSld>` +
      `<p:clrMap ${CLRMAP}/><p:sldLayoutIdLst>${layoutIds.join('')}</p:sldLayoutIdLst>` +
      `<p:txStyles><p:titleStyle>${lvlStyles(32, '+mj-lt').replace(/<a:lvl[2-5]pPr.*?<\/a:lvl[2-5]pPr>/g, '')}</p:titleStyle><p:bodyStyle>${lvlStyles(18, '+mn-lt')}</p:bodyStyle><p:otherStyle>${lvlStyles(18, '+mn-lt')}</p:otherStyle></p:txStyles></p:sldMaster>`);
    zip.file(`ppt/slideMasters/_rels/slideMaster${index + 1}.xml.rels`, masterRels.xml());
    ct.push(`<Override PartName="/ppt/slideMasters/slideMaster${index + 1}.xml" ContentType="${CT}.slideMaster+xml"/>`);
    const rid = presRels.add('slideMaster', `slideMasters/slideMaster${index + 1}.xml`);
    masterIds.push(`<p:sldMasterId id="${2147483648 + index}" r:id="${rid}"/>`);
  }

  // Layouts
  for (let i = 0; i < doc.layouts.length; i++) {
    const l: Layout = doc.layouts[i];
    const rels = new Rels();
    rels.add('slideMaster', `../slideMasters/slideMaster${layoutMaster(l) + 1}.xml`);
    const ctx = mkCtx(rels);
    const img = l.background?.image ? await mediaTarget(l.background.image, ctx, opts.convertImage) : null;
    const tree = await treeXml(l.elements, ctx, opts.convertImage);
    zip.file(`ppt/slideLayouts/slideLayout${i + 1}.xml`,
      `${XML_DECL}<p:sldLayout ${ROOT_NS} preserve="1" userDrawn="1"><p:cSld name="${esc(l.name)}">${bgXml(l.background, ctx, img)}<p:spTree>${spTreeHead}${tree}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`);
    zip.file(`ppt/slideLayouts/_rels/slideLayout${i + 1}.xml.rels`, rels.xml());
    ct.push(`<Override PartName="/ppt/slideLayouts/slideLayout${i + 1}.xml" ContentType="${CT}.slideLayout+xml"/>`);
  }

  // Slides
  const sldIds: string[] = [];
  let notesCount = 0;
  for (let i = 0; i < doc.slides.length; i++) {
    const s = doc.slides[i];
    const rels = new Rels();
    const li = Math.max(0, doc.layouts.findIndex((l) => l.id === s.layoutId));
    rels.add('slideLayout', `../slideLayouts/slideLayout${li + 1}.xml`);
    const ctx = mkCtx(rels, i + 1);
    const img = s.background?.image ? await mediaTarget(s.background.image, ctx, opts.convertImage) : null;
    const tree = await treeXml(s.elements, ctx, opts.convertImage);
    if (s.notes.trim()) {
      notesCount++;
      const nrels = new Rels();
      nrels.add('notesMaster', '../notesMasters/notesMaster1.xml');
      nrels.add('slide', `../slides/slide${i + 1}.xml`);
      const paras = s.notes.split('\n').map((t) => `<a:p><a:r><a:rPr lang="en-US" dirty="0"/><a:t>${esc(t)}</a:t></a:r></a:p>`).join('');
      zip.file(`ppt/notesSlides/notesSlide${i + 1}.xml`,
        `${XML_DECL}<p:notes ${ROOT_NS}><p:cSld><p:spTree>${spTreeHead}` +
        `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp>` +
        `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${paras}</p:txBody></p:sp>` +
        `</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>`);
      zip.file(`ppt/notesSlides/_rels/notesSlide${i + 1}.xml.rels`, nrels.xml());
      ct.push(`<Override PartName="/ppt/notesSlides/notesSlide${i + 1}.xml" ContentType="${CT}.notesSlide+xml"/>`);
      rels.add('notesSlide', `../notesSlides/notesSlide${i + 1}.xml`);
    }
    zip.file(`ppt/slides/slide${i + 1}.xml`,
      `${XML_DECL}<p:sld ${ROOT_NS}${s.hidden ? ' show="0"' : ''}><p:cSld>${bgXml(s.background, ctx, img)}<p:spTree>${spTreeHead}${tree}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>${transitionXml(s.transition)}${timingXml(s, ctx)}</p:sld>`);
    zip.file(`ppt/slides/_rels/slide${i + 1}.xml.rels`, rels.xml());
    ct.push(`<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="${CT}.slide+xml"/>`);
    sldIds.push(`<p:sldId id="${256 + i}" r:id="${presRels.add('slide', `slides/slide${i + 1}.xml`)}"/>`);
  }

  // Notes master (required when notes slides exist)
  let notesMasterLst = '';
  if (notesCount) {
    const nmRels = new Rels();
    nmRels.add('theme', '../theme/theme2.xml');
    zip.file('ppt/notesMasters/notesMaster1.xml',
      `${XML_DECL}<p:notesMaster ${ROOT_NS}><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree>${spTreeHead}` +
      `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg" idx="2"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="381000" y="685800"/><a:ext cx="6096000" cy="3429000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr></p:sp>` +
      `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="685800" y="4343400"/><a:ext cx="5486400" cy="4114800"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="en-US"/></a:p></p:txBody></p:sp>` +
      `</p:spTree></p:cSld><p:clrMap ${CLRMAP}/><p:notesStyle>${lvlStyles(12, '+mn-lt')}</p:notesStyle></p:notesMaster>`);
    zip.file('ppt/notesMasters/_rels/notesMaster1.xml.rels', nmRels.xml());
    zip.file('ppt/theme/theme2.xml', themeXml(doc, 'Notes'));
    ct.push(`<Override PartName="/ppt/notesMasters/notesMaster1.xml" ContentType="${CT}.notesMaster+xml"/>`);
    ct.push('<Override PartName="/ppt/theme/theme2.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>');
    notesMasterLst = `<p:notesMasterIdLst><p:notesMasterId r:id="${presRels.add('notesMaster', 'notesMasters/notesMaster1.xml')}"/></p:notesMasterIdLst>`;
  }
  presRels.add('theme', 'theme/theme1.xml');
  presRels.add('presProps', 'presProps.xml');
  presRels.add('viewProps', 'viewProps.xml');
  presRels.add('tableStyles', 'tableStyles.xml');

  zip.file('ppt/theme/theme1.xml', themeXml(doc));
  ct.push('<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>');
  for (let n = 1; n <= charts.n; n++) ct.push(`<Override PartName="/ppt/charts/chart${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`);

  zip.file('ppt/presentation.xml',
    `${XML_DECL}<p:presentation ${ROOT_NS} saveSubsetFonts="1"><p:sldMasterIdLst>${masterIds.join('')}</p:sldMasterIdLst>${notesMasterLst}` +
    `<p:sldIdLst>${sldIds.join('')}</p:sldIdLst><p:sldSz cx="${toEmu(doc.size.w)}" cy="${toEmu(doc.size.h)}"/><p:notesSz cx="6858000" cy="9144000"/>` +
    `<p:defaultTextStyle>${lvlStyles(18, '+mn-lt')}</p:defaultTextStyle></p:presentation>`);
  zip.file('ppt/_rels/presentation.xml.rels', presRels.xml());
  zip.file('ppt/presProps.xml', `${XML_DECL}<p:presentationPr ${ROOT_NS}/>`);
  zip.file('ppt/viewProps.xml', `${XML_DECL}<p:viewPr ${ROOT_NS}><p:normalViewPr><p:restoredLeft sz="15620"/><p:restoredTop sz="94660"/></p:normalViewPr><p:gridSpacing cx="76200" cy="76200"/></p:viewPr>`);
  zip.file('ppt/tableStyles.xml', `${XML_DECL}<a:tblStyleLst xmlns:a="${NS_A}" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>`);
  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  zip.file('docProps/core.xml',
    `${XML_DECL}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
    `<dc:title>${esc(doc.title)}</dc:title><dc:creator>FuzzyPeanut Presentations</dc:creator><cp:revision>1</cp:revision>` +
    `<dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified></cp:coreProperties>`);
  zip.file('docProps/app.xml',
    `${XML_DECL}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application>FuzzyPeanut Presentations</Application><Slides>${doc.slides.length}</Slides><Notes>${notesCount}</Notes><HiddenSlides>${doc.slides.filter((s) => s.hidden).length}</HiddenSlides><PresentationFormat>Custom</PresentationFormat></Properties>`);
  zip.file('_rels/.rels',
    `${XML_DECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="ppt/presentation.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="${REL}/extended-properties" Target="docProps/app.xml"/></Relationships>`);
  zip.file('[Content_Types].xml',
    `${XML_DECL}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>` +
    `<Default Extension="xlsx" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/><Default Extension="jpg" ContentType="image/jpeg"/><Default Extension="gif" ContentType="image/gif"/><Default Extension="bmp" ContentType="image/bmp"/>` +
    `<Override PartName="/ppt/presentation.xml" ContentType="${CT}.presentation.main+xml"/><Override PartName="/ppt/presProps.xml" ContentType="${CT}.presProps+xml"/><Override PartName="/ppt/viewProps.xml" ContentType="${CT}.viewProps+xml"/><Override PartName="/ppt/tableStyles.xml" ContentType="${CT}.tableStyles+xml"/>` +
    `<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>${ct.join('')}</Types>`);

  const data = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' });
  return { data, issues };
}

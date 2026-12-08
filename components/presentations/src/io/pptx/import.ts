import { openOfficeArchive } from '../archive';
/**
 * PPTX reader: converts PresentationML into the editable model.
 * Unsupported constructs are reported as FidelityIssues rather than dropped silently.
 */
import JSZip from 'jszip';
import type {
  Animation, ArrowKind, Background, ChartElement, ChartKind, DashKind, Layout, LineElement, Master, Paragraph, PlaceholderKind, Presentation,
  Run, RunStyle, ShapeElement, ShapeKind, Slide, SlideElement, TableElement, TextBody, Theme, TransitionKind,
} from '../../model/types';
import { SHAPE_KINDS } from '../../model/types';
import type { FidelityIssue, ImportResult } from '../../adapters/interfaces';
import { attr, relId, bytesToBase64, descendants, fromEmu, imageDims, kid, kids, mimeFromName, num, parseXml, path, textOf } from '../xml';
import { createPresentation, noStroke } from '../../model/defaults';
import { normalizeParagraph, SOFT_BREAK } from '../../model/text';
import { hexToRgb, rgbToHex, uid } from '../../model/util';
import { THEMES } from '../../model/themes';

type Rels = Map<string, { type: string; target: string; external: boolean }>;

function resolvePath(base: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1);
  const parts = base.split('/');
  parts.pop();
  for (const seg of target.split('/')) {
    if (seg === '..') parts.pop();
    else if (seg !== '.') parts.push(seg);
  }
  return parts.join('/');
}

async function readRels(zip: JSZip, part: string): Promise<Rels> {
  const dir = part.split('/');
  const file = dir.pop();
  const relPath = [...dir, '_rels', `${file}.rels`].join('/');
  const map: Rels = new Map();
  const f = zip.file(relPath);
  if (!f) return map;
  const x = parseXml(await f.async('string'));
  for (const r of kids(x.documentElement, 'Relationship')) {
    const external = attr(r, 'TargetMode') === 'External';
    const target = attr(r, 'Target') ?? '';
    map.set(attr(r, 'Id') ?? '', { type: (attr(r, 'Type') ?? '').split('/').pop()!, target: external ? target : resolvePath(part, target), external });
  }
  return map;
}

async function readXml(zip: JSZip, p: string): Promise<Document | null> {
  const f = zip.file(p);
  return f ? parseXml(await f.async('string')) : null;
}

/* ------------------------------------------------------------- colours */

const SCHEME_MAP: Record<string, string> = { tx1: 'dk1', bg1: 'lt1', tx2: 'dk2', bg2: 'lt2', dk1: 'dk1', lt1: 'lt1', dk2: 'dk2', lt2: 'lt2', folHlink: 'hlink' };
const PRESET: Record<string, string> = { black: '#000000', white: '#ffffff', red: '#ff0000', green: '#008000', blue: '#0000ff', yellow: '#ffff00', gray: '#808080', grey: '#808080' };

interface Ctx {
  zip: JSZip;
  theme: Theme;
  issues: FidelityIssue[];
  slideNo?: number;
  rels: Rels;
  assets: Presentation['assets'];
  assetByPath: Map<string, string>;
  /** placeholder lookups for inheritance */
  inherit: PlaceholderSource[];
  styles: TxStyles;
  /** numeric shape id -> element id, for connectors */
  idMap: Map<string, string>;
}

interface ParsedColor { ref: string; alpha: number }

function applyMods(hex: string, el: Element): string {
  let [r, g, b] = hexToRgb(hex);
  for (const m of kids(el)) {
    const v = num(attr(m, 'val')) / 100000;
    const name = m.localName;
    if (name === 'lumMod') [r, g, b] = [r * v, g * v, b * v];
    else if (name === 'lumOff') [r, g, b] = [r + 255 * v, g + 255 * v, b + 255 * v];
    else if (name === 'tint') [r, g, b] = [r + (255 - r) * (1 - v), g + (255 - g) * (1 - v), b + (255 - b) * (1 - v)];
    else if (name === 'shade') [r, g, b] = [r * v, g * v, b * v];
  }
  return rgbToHex(r, g, b);
}

function parseColor(parent: Element | null, theme: Theme, phColor?: string): ParsedColor | null {
  if (!parent) return null;
  const c = kids(parent).find((k) => ['srgbClr', 'schemeClr', 'sysClr', 'prstClr', 'scrgbClr', 'hslClr'].includes(k.localName));
  if (!c) return null;
  const alphaEl = kid(c, 'alpha');
  const alpha = alphaEl ? num(attr(alphaEl, 'val'), 100000) / 100000 : 1;
  const hasMods = kids(c).some((k) => ['lumMod', 'lumOff', 'tint', 'shade'].includes(k.localName));
  let ref: string;
  switch (c.localName) {
    case 'srgbClr':
      ref = '#' + (attr(c, 'val') ?? '000000').toLowerCase();
      break;
    case 'sysClr':
      ref = '#' + (attr(c, 'lastClr') ?? (attr(c, 'val') === 'window' ? 'ffffff' : '000000')).toLowerCase();
      break;
    case 'prstClr':
      ref = PRESET[attr(c, 'val') ?? ''] ?? '#000000';
      break;
    case 'schemeClr': {
      const v = attr(c, 'val') ?? 'tx1';
      if (v === 'phClr') ref = phColor ?? 'theme:accent1';
      else ref = `theme:${SCHEME_MAP[v] ?? v}`;
      break;
    }
    default:
      ref = '#000000';
  }
  if (hasMods) {
    const hex = ref.startsWith('theme:') ? theme.colors[ref.slice(6) as keyof Theme['colors']] ?? '#000000' : ref;
    ref = applyMods(hex, c);
  }
  return { ref, alpha };
}

/** Fill from an spPr-like element: undefined = not specified, null = no fill. */
function parseFill(sp: Element | null, ctx: Ctx, what: string): ParsedColor | null | undefined {
  if (!sp) return undefined;
  if (kid(sp, 'noFill')) return null;
  const s = kid(sp, 'solidFill');
  if (s) return parseColor(s, ctx.theme);
  const g = kid(sp, 'gradFill');
  if (g) {
    ctx.issues.push({ severity: 'warning', feature: 'Gradient fill', detail: `${what}: gradient replaced by its first colour.`, slide: ctx.slideNo });
    const gs = descendants(g, 'gs')[0];
    return parseColor(gs, ctx.theme);
  }
  if (kid(sp, 'pattFill')) {
    ctx.issues.push({ severity: 'warning', feature: 'Pattern fill', detail: `${what}: pattern replaced by its foreground colour.`, slide: ctx.slideNo });
    return parseColor(kid(kid(sp, 'pattFill'), 'fgClr'), ctx.theme);
  }
  if (kid(sp, 'blipFill')) {
    ctx.issues.push({ severity: 'loss', feature: 'Picture fill', detail: `${what}: picture fill inside a shape is not supported.`, slide: ctx.slideNo });
    return null;
  }
  return undefined;
}

/* --------------------------------------------------------- text styles */

interface LevelStyle { size?: number; bold?: boolean; italic?: boolean; color?: string; font?: string; list?: 'bullet' | 'number' | null; align?: Paragraph['align'] }
interface TxStyles { title: LevelStyle[]; body: LevelStyle[]; other: LevelStyle[] }

function fontRef(face: string | null): string | undefined {
  if (!face) return undefined;
  if (face.startsWith('+mj')) return 'theme:heading';
  if (face.startsWith('+mn')) return 'theme:body';
  return face;
}

function levelStyles(lst: Element | null, theme: Theme): LevelStyle[] {
  const out: LevelStyle[] = [];
  if (!lst) return out;
  for (let i = 0; i < 9; i++) {
    const p = kid(lst, `lvl${i + 1}pPr`);
    if (!p) continue;
    const d = kid(p, 'defRPr');
    const s: LevelStyle = {};
    if (d) {
      if (attr(d, 'sz')) s.size = num(attr(d, 'sz')) / 100;
      if (attr(d, 'b')) s.bold = attr(d, 'b') === '1';
      if (attr(d, 'i')) s.italic = attr(d, 'i') === '1';
      const c = parseColor(kid(d, 'solidFill'), theme);
      if (c) s.color = c.ref;
      const f = fontRef(attr(kid(d, 'latin'), 'typeface'));
      if (f) s.font = f;
    }
    if (kid(p, 'buChar')) s.list = 'bullet';
    else if (kid(p, 'buAutoNum')) s.list = 'number';
    else if (kid(p, 'buNone')) s.list = null;
    const al = attr(p, 'algn');
    if (al) s.align = ({ l: 'left', ctr: 'center', r: 'right', just: 'justify', dist: 'justify' } as const)[al as 'l'];
    out[i] = s;
  }
  return out;
}

interface PlaceholderSource { type: string; idx: string; xfrm?: { x: number; y: number; w: number; h: number; rot: number }; levels: LevelStyle[]; bodyPr: Element | null }

function phKind(type: string | null): PlaceholderKind | 'skip' | null {
  const t = type ?? 'body';
  if (t === 'title' || t === 'ctrTitle') return 'title';
  if (t === 'subTitle') return 'subtitle';
  if (t === 'body' || t === 'obj') return 'body';
  if (t === 'dt' || t === 'ftr' || t === 'sldNum' || t === 'hdr') return 'skip';
  return null;
}

function findPh(srcs: PlaceholderSource[], type: string, idx: string): PlaceholderSource | undefined {
  const norm = (t: string) => (t === 'ctrTitle' ? 'title' : t === 'obj' ? 'body' : t);
  return srcs.find((s) => s.idx === idx && idx !== '' && norm(s.type) === norm(type)) ?? srcs.find((s) => idx !== '' && s.idx === idx) ?? srcs.find((s) => norm(s.type) === norm(type));
}

/* ----------------------------------------------------------------- xfrm */

interface Xf { x: number; y: number; w: number; h: number; rot: number; flipH: boolean; flipV: boolean }

function parseXfrm(x: Element | null): Xf | null {
  if (!x) return null;
  const off = kid(x, 'off');
  const ext = kid(x, 'ext');
  if (!off || !ext) return null;
  return {
    x: fromEmu(attr(off, 'x')), y: fromEmu(attr(off, 'y')), w: fromEmu(attr(ext, 'cx')), h: fromEmu(attr(ext, 'cy')),
    rot: num(attr(x, 'rot')) / 60000, flipH: attr(x, 'flipH') === '1', flipV: attr(x, 'flipV') === '1',
  };
}

/* ----------------------------------------------------------------- text */

function parseBody(txBody: Element | null, ctx: Ctx, kind: 'title' | 'body' | 'other', inherited: LevelStyle[][], bodyPrFallback: Element | null, defaults: RunStyle): TextBody {
  const bp = kid(txBody, 'bodyPr') ?? bodyPrFallback;
  const ins = (name: string, d: number) => (attr(bp, name) !== null ? fromEmu(attr(bp, name)) : d);
  const anchor = attr(bp, 'anchor') ?? (bodyPrFallback ? attr(bodyPrFallback, 'anchor') : null);
  let autofit: TextBody['autofit'] = 'none';
  let fitScale: number | undefined;
  if (kid(bp, 'normAutofit')) {
    autofit = 'shrink';
    const fs = attr(kid(bp, 'normAutofit'), 'fontScale');
    if (fs) fitScale = num(fs) / 100000;
  } else if (kid(bp, 'spAutoFit')) autofit = 'resize';
  const local = levelStyles(kid(txBody, 'lstStyle'), ctx.theme);
  const chain = [local, ...inherited, ctx.styles[kind]];
  const lvlStyle = (lvl: number): LevelStyle => {
    const out: LevelStyle = {};
    for (const src of [...chain].reverse()) Object.assign(out, Object.fromEntries(Object.entries(src[lvl] ?? {}).filter(([, v]) => v !== undefined)));
    return out;
  };
  const paragraphs: Paragraph[] = kids(txBody, 'p').map((p) => {
    const ppr = kid(p, 'pPr');
    const lvl = num(attr(ppr, 'lvl'));
    const ls = lvlStyle(lvl);
    const para: Paragraph = { runs: [] };
    const al = attr(ppr, 'algn');
    const align = al ? ({ l: 'left', ctr: 'center', r: 'right', just: 'justify', dist: 'justify' } as const)[al as 'l'] : ls.align;
    if (align && align !== 'left') para.align = align;
    if (lvl) para.level = lvl;
    let list = ls.list ?? null;
    if (kid(ppr, 'buChar')) list = 'bullet';
    else if (kid(ppr, 'buAutoNum')) list = 'number';
    else if (kid(ppr, 'buNone')) list = null;
    else if (kid(ppr, 'buBlip')) list = 'bullet';
    if (list) para.list = list;
    const spc = (name: string) => {
      const e = kid(ppr, name);
      const pts = kid(e, 'spcPts');
      if (pts) return num(attr(pts, 'val')) / 100;
      const pct = kid(e, 'spcPct');
      if (pct) return (num(attr(pct, 'val')) / 100000) * (ls.size ?? 18);
      return undefined;
    };
    const sb = spc('spcBef');
    const sa = spc('spcAft');
    if (sb) para.spaceBefore = Math.round(sb * 10) / 10;
    if (sa) para.spaceAfter = Math.round(sa * 10) / 10;
    const ln = kid(kid(ppr, 'lnSpc'), 'spcPct');
    if (ln) para.lineHeight = Math.round((num(attr(ln, 'val')) / 100000) * 100) / 100;
    const base: RunStyle = { ...defaults };
    if (ls.size) base.size = ls.size;
    if (ls.bold !== undefined) base.bold = ls.bold;
    if (ls.italic !== undefined) base.italic = ls.italic;
    if (ls.color) base.color = ls.color;
    if (ls.font) base.font = ls.font;
    for (const r of kids(p)) {
      const ln = r.localName;
      if (ln === 'r' || ln === 'fld') {
        para.runs.push({ ...runProps(kid(r, 'rPr'), base, ctx), text: textOf(kid(r, 't')) });
      } else if (ln === 'br') {
        para.runs.push({ ...runProps(kid(r, 'rPr'), base, ctx), text: SOFT_BREAK });
      }
    }
    if (!para.runs.length) para.runs.push({ ...runProps(kid(p, 'endParaRPr'), base, ctx), text: '' });
    return normalizeParagraph(para);
  });
  const vAlign = anchor === 'ctr' ? 'middle' : anchor === 'b' ? 'bottom' : 'top';
  return {
    paragraphs: paragraphs.length ? paragraphs : [{ runs: [{ text: '' }] }],
    vAlign,
    insets: [ins('tIns', 4.8), ins('rIns', 9.6), ins('bIns', 4.8), ins('lIns', 9.6)],
    autofit,
    fitScale,
    wrap: attr(bp, 'wrap') !== 'none',
    defaults: { size: 18, color: 'theme:dk1', font: 'theme:body' },
  };
}

function runProps(rPr: Element | null, base: RunStyle, ctx: Ctx): RunStyle {
  const s: RunStyle = { ...base };
  if (!rPr) return s;
  if (attr(rPr, 'sz')) s.size = num(attr(rPr, 'sz')) / 100;
  if (attr(rPr, 'b') !== null) s.bold = attr(rPr, 'b') === '1' || attr(rPr, 'b') === 'true';
  if (attr(rPr, 'i') !== null) s.italic = attr(rPr, 'i') === '1' || attr(rPr, 'i') === 'true';
  const u = attr(rPr, 'u');
  if (u) s.underline = u !== 'none';
  const st = attr(rPr, 'strike');
  if (st) s.strike = st !== 'noStrike';
  const bl = num(attr(rPr, 'baseline'));
  if (bl > 0) s.baseline = 'super';
  else if (bl < 0) s.baseline = 'sub';
  const c = parseColor(kid(rPr, 'solidFill'), ctx.theme);
  if (c) s.color = c.ref;
  const hl = parseColor(kid(rPr, 'highlight'), ctx.theme);
  if (hl) s.highlight = hl.ref;
  const f = fontRef(attr(kid(rPr, 'latin'), 'typeface'));
  if (f) s.font = f;
  const link = kid(rPr, 'hlinkClick');
  if (link) {
    const rel = ctx.rels.get(attr(link, 'id') ?? '');
    if (rel?.external) s.link = rel.target;
  }
  for (const k of Object.keys(s) as (keyof RunStyle)[]) if (s[k] === false || s[k] === undefined) delete s[k];
  return s;
}

/* ------------------------------------------------------------- shapes */

const GEOM_ALIASES: Record<string, ShapeKind> = {
  flowChartProcess: 'rect', flowChartAlternateProcess: 'roundRect', snip1Rect: 'rect', round1Rect: 'roundRect', round2SameRect: 'roundRect',
  flowChartDecision: 'diamond', flowChartConnector: 'ellipse', ellipseRibbon: 'rect', star4: 'star5', star6: 'star5', star7: 'star5', star8: 'star5',
  wedgeRoundRectCallout: 'wedgeRectCallout', wedgeEllipseCallout: 'wedgeRectCallout', cloudCallout: 'wedgeRectCallout', mathPlus: 'plus', flowChartTerminator: 'roundRect',
  notchedRightArrow: 'rightArrow', stripedRightArrow: 'rightArrow', leftRightArrow: 'rightArrow', upDownArrow: 'upArrow', textBox: 'rect', frame: 'rect', decagon: 'octagon', heptagon: 'hexagon', dodecagon: 'octagon',
};

function geometry(spPr: Element | null, ctx: Ctx): ShapeKind {
  const prst = attr(kid(spPr, 'prstGeom'), 'prst');
  if (prst && (SHAPE_KINDS as readonly string[]).includes(prst)) return prst as ShapeKind;
  if (prst && GEOM_ALIASES[prst]) {
    ctx.issues.push({ severity: 'info', feature: 'Shape geometry', detail: `"${prst}" approximated as "${GEOM_ALIASES[prst]}".`, slide: ctx.slideNo });
    return GEOM_ALIASES[prst];
  }
  if (kid(spPr, 'custGeom')) ctx.issues.push({ severity: 'warning', feature: 'Custom geometry', detail: 'Freeform shape imported as a rectangle.', slide: ctx.slideNo });
  else if (prst) ctx.issues.push({ severity: 'warning', feature: 'Shape geometry', detail: `"${prst}" is not supported; imported as a rectangle.`, slide: ctx.slideNo });
  return 'rect';
}

function parseLn(ln: Element | null, ctx: Ctx, styleColor?: string | null): { color: string | null; width: number; dash: DashKind; head: ArrowKind; tail: ArrowKind } | undefined {
  if (!ln && styleColor === undefined) return undefined;
  const width = ln && attr(ln, 'w') ? fromEmu(attr(ln, 'w')) : 0.75;
  let color: string | null = styleColor ?? null;
  if (ln && kid(ln, 'noFill')) color = null;
  const c = ln ? parseColor(kid(ln, 'solidFill'), ctx.theme) : null;
  if (c) color = c.ref;
  const d = attr(kid(ln, 'prstDash'), 'val') ?? 'solid';
  const dash: DashKind = d === 'solid' ? 'solid' : /dot/i.test(d) && /dash/i.test(d) ? 'dashDot' : /dot/i.test(d) ? 'dot' : 'dash';
  const arrow = (e: Element | null): ArrowKind => {
    const t = attr(e, 'type') ?? 'none';
    return t === 'triangle' ? 'triangle' : t === 'arrow' || t === 'stealth' ? (t === 'stealth' ? 'triangle' : 'arrow') : t === 'oval' ? 'oval' : t === 'diamond' ? 'diamond' : 'none';
  };
  return { color, width, dash, head: arrow(kid(ln, 'headEnd')), tail: arrow(kid(ln, 'tailEnd')) };
}

function styleRef(node: Element, name: string, ctx: Ctx): string | null | undefined {
  const st = kid(node, 'style');
  if (!st) return undefined;
  const ref = kid(st, name);
  if (!ref) return undefined;
  if (name !== 'fontRef' && attr(ref, 'idx') === '0') return null;
  return parseColor(ref, ctx.theme)?.ref ?? null;
}

async function asset(target: string, ctx: Ctx): Promise<string | null> {
  if (ctx.assetByPath.has(target)) return ctx.assetByPath.get(target)!;
  const f = ctx.zip.file(target);
  if (!f) return null;
  const bytes = await f.async('uint8array');
  const mime = mimeFromName(target);
  if (mime === 'image/x-emf' || mime === 'image/x-wmf' || mime === 'image/tiff') {
    ctx.issues.push({ severity: 'loss', feature: 'Image format', detail: `${target.split('/').pop()} (${mime}) cannot be shown in a browser and was left out.`, slide: ctx.slideNo });
    return null;
  }
  const dims = imageDims(bytes) ?? { w: 400, h: 300 };
  const id = uid('asset');
  ctx.assets[id] = { id, mime, data: `data:${mime};base64,${bytesToBase64(bytes)}`, w: dims.w, h: dims.h, name: target.split('/').pop() };
  ctx.assetByPath.set(target, id);
  return id;
}

interface GroupXf { apply(x: Xf): Xf }
const identity: GroupXf = { apply: (x) => x };

async function parseTree(tree: Element, ctx: Ctx, gx: GroupXf, groupId: string | null, out: SlideElement[], pending: { el: LineElement; st?: [string, number]; en?: [string, number] }[]) {
  for (const node of kids(tree)) {
    let n = node;
    if (n.localName === 'AlternateContent') {
      const fb = kid(n, 'Fallback') ?? kid(n, 'Choice');
      const inner = fb ? kids(fb)[0] : null;
      if (!inner) continue;
      n = inner;
    }
    const name = n.localName;
    if (name === 'nvGrpSpPr' || name === 'grpSpPr' || name === 'extLst') continue;
    if (name === 'sp') await parseSp(n, ctx, gx, groupId, out);
    else if (name === 'pic') await parsePic(n, ctx, gx, groupId, out);
    else if (name === 'cxnSp') parseCxn(n, ctx, gx, groupId, out, pending);
    else if (name === 'graphicFrame') await parseFrame(n, ctx, gx, groupId, out);
    else if (name === 'grpSp') {
      const x = kid(kid(n, 'grpSpPr'), 'xfrm');
      const xf = parseXfrm(x);
      const chOff = kid(x, 'chOff');
      const chExt = kid(x, 'chExt');
      let inner = gx;
      if (xf && chOff && chExt) {
        const cx = fromEmu(attr(chOff, 'x'));
        const cy = fromEmu(attr(chOff, 'y'));
        const sx = fromEmu(attr(chExt, 'cx')) ? xf.w / fromEmu(attr(chExt, 'cx')) : 1;
        const sy = fromEmu(attr(chExt, 'cy')) ? xf.h / fromEmu(attr(chExt, 'cy')) : 1;
        if (xf.rot) ctx.issues.push({ severity: 'warning', feature: 'Group rotation', detail: 'Rotated group: members keep their own rotation only.', slide: ctx.slideNo });
        inner = { apply: (c) => gx.apply({ ...c, x: xf.x + (c.x - cx) * sx, y: xf.y + (c.y - cy) * sy, w: c.w * sx, h: c.h * sy }) };
      }
      await parseTree(n, ctx, inner, groupId ?? uid('grp'), out, pending);
    } else if (name === 'contentPart') {
      ctx.issues.push({ severity: 'loss', feature: 'Ink', detail: 'Ink annotations are not supported.', slide: ctx.slideNo });
    }
  }
}

function nvProps(n: Element): { id: string; name: string; ph: Element | null; link: string | null; descr: string | null } {
  const nv = kids(n).find((k) => k.localName.startsWith('nv'));
  const c = kid(nv, 'cNvPr');
  return { id: attr(c, 'id') ?? '', name: attr(c, 'name') ?? '', ph: kid(kid(nv, 'nvPr'), 'ph'), link: attr(kid(c, 'hlinkClick'), 'id'), descr: attr(c, 'descr') };
}

function base(xf: Xf, nv: ReturnType<typeof nvProps>, ctx: Ctx, groupId: string | null) {
  const id = uid('el');
  ctx.idMap.set(nv.id, id);
  const link = nv.link ? ctx.rels.get(nv.link) : null;
  return {
    id, name: nv.name || undefined, x: xf.x, y: xf.y, w: xf.w, h: xf.h, rotation: xf.rot, opacity: 1,
    ...(xf.flipH ? { flipH: true } : {}), ...(xf.flipV ? { flipV: true } : {}),
    ...(groupId ? { groupId } : {}), ...(link?.external ? { link: link.target } : {}),
  };
}

async function parseSp(n: Element, ctx: Ctx, gx: GroupXf, groupId: string | null, out: SlideElement[]) {
  const nv = nvProps(n);
  const spPr = kid(n, 'spPr');
  let kind: PlaceholderKind | 'skip' | null = null;
  let src: PlaceholderSource | undefined;
  if (nv.ph) {
    kind = phKind(attr(nv.ph, 'type'));
    src = findPh(ctx.inherit, attr(nv.ph, 'type') ?? 'body', attr(nv.ph, 'idx') ?? '');
  }
  const txBody = kid(n, 'txBody');
  const hasText = descendants(txBody, 't').some((t) => textOf(t).length > 0);
  if (kind === 'skip' && !hasText) return;
  let xf = parseXfrm(kid(spPr, 'xfrm'));
  if (!xf && src?.xfrm) xf = { x: src.xfrm.x, y: src.xfrm.y, w: src.xfrm.w, h: src.xfrm.h, rot: src.xfrm.rot, flipH: false, flipV: false };
  if (!xf) return;
  xf = gx.apply(xf);
  const fill = parseFill(spPr, ctx, 'Shape');
  const styleFill = styleRef(n, 'fillRef', ctx);
  const styleLn = styleRef(n, 'lnRef', ctx);
  const ln = parseLn(kid(spPr, 'ln'), ctx, styleLn);
  const fontColor = styleRef(n, 'fontRef', ctx);
  const textKind = kind === 'title' ? 'title' : kind === 'body' || kind === 'subtitle' ? 'body' : 'other';
  const defaults: RunStyle = { size: 18, color: fontColor ?? 'theme:dk1', font: kind === 'title' ? 'theme:heading' : 'theme:body' };
  const body = parseBody(txBody, ctx, textKind, src ? [src.levels] : [], src?.bodyPr ?? null, defaults);
  if (!txBody && !kind) body.vAlign = 'middle';
  const isTextBox = attr(kid(kid(n, 'nvSpPr'), 'cNvSpPr'), 'txBox') === '1' || (!!kind && kind !== 'skip');
  const el: ShapeElement = {
    ...base(xf, nv, ctx, groupId),
    type: 'shape',
    shape: geometry(spPr, ctx),
    fill: fill === undefined ? (styleFill ?? null) : fill ? fill.ref : null,
    stroke: ln ? { color: ln.color, width: ln.width, dash: ln.dash } : noStroke(),
    text: body,
    ...(isTextBox ? { textBox: true } : {}),
    ...(kind && kind !== 'skip' ? { placeholder: kind } : {}),
  };
  if (fill && fill.alpha < 1) el.opacity = fill.alpha;
  out.push(el);
}

async function parsePic(n: Element, ctx: Ctx, gx: GroupXf, groupId: string | null, out: SlideElement[]) {
  const nv = nvProps(n);
  const spPr = kid(n, 'spPr');
  const xf0 = parseXfrm(kid(spPr, 'xfrm'));
  if (!xf0) return;
  const xf = gx.apply(xf0);
  const blipFill = kid(n, 'blipFill');
  const blip = kid(blipFill, 'blip');
  const rid = attr(blip, 'embed');
  const rel = rid ? ctx.rels.get(rid) : null;
  if (!rel) {
    if (attr(blip, 'link')) ctx.issues.push({ severity: 'loss', feature: 'Linked image', detail: 'Externally linked pictures are not imported.', slide: ctx.slideNo });
    return;
  }
  if (rel.type === 'video' || rel.type === 'audio' || rel.type === 'media') ctx.issues.push({ severity: 'loss', feature: 'Media', detail: 'Audio/video replaced by its poster image.', slide: ctx.slideNo });
  const assetId = await asset(rel.target, ctx);
  if (!assetId) return;
  const src = kid(blipFill, 'srcRect');
  const pc = (k: string) => Math.max(0, Math.min(0.95, num(attr(src, k)) / 100000));
  const ln = parseLn(kid(spPr, 'ln'), ctx);
  const alpha = kid(blip, 'alphaModFix');
  out.push({
    ...base(xf, nv, ctx, groupId),
    type: 'image', assetId, crop: { l: pc('l'), t: pc('t'), r: pc('r'), b: pc('b') }, lockAspect: true,
    stroke: ln ? { color: ln.color, width: ln.width, dash: ln.dash } : noStroke(),
    ...(alpha ? { opacity: num(attr(alpha, 'amt'), 100000) / 100000 } : {}),
  });
}

const SITE_FROM_PPTX = [0, 3, 2, 1];

function parseCxn(n: Element, ctx: Ctx, gx: GroupXf, groupId: string | null, out: SlideElement[], pending: { el: LineElement; st?: [string, number]; en?: [string, number] }[]) {
  const nv = nvProps(n);
  const spPr = kid(n, 'spPr');
  const xf0 = parseXfrm(kid(spPr, 'xfrm'));
  if (!xf0) return;
  const xf = gx.apply(xf0);
  const ln = parseLn(kid(spPr, 'ln'), ctx, styleRef(n, 'lnRef', ctx) ?? undefined);
  const prst = attr(kid(spPr, 'prstGeom'), 'prst') ?? 'line';
  const cnv = kid(kid(n, 'nvCxnSpPr'), 'cNvCxnSpPr');
  const st = kid(cnv, 'stCxn');
  const en = kid(cnv, 'endCxn');
  const isConn = prst !== 'line' || !!st || !!en;
  if (/curved/.test(prst)) ctx.issues.push({ severity: 'info', feature: 'Curved connector', detail: 'Curved connector imported as an elbow connector.', slide: ctx.slideNo });
  const el: LineElement = {
    ...base(xf, nv, ctx, groupId),
    type: 'line',
    stroke: { color: ln?.color ?? 'theme:dk1', width: ln?.width ?? 1, dash: ln?.dash ?? 'solid' },
    startArrow: ln?.head ?? 'none',
    endArrow: ln?.tail ?? 'none',
    ...(isConn ? { connector: { kind: /bent|curved/.test(prst) ? 'elbow' : 'straight', start: null, end: null } } : {}),
  } as LineElement;
  if (xf.rot) {
    // Lines are stored by endpoints; bake rotation into them.
    const cx = xf.x + xf.w / 2;
    const cy = xf.y + xf.h / 2;
    const a = (xf.rot * Math.PI) / 180;
    const ends = [[el.flipH ? xf.x + xf.w : xf.x, el.flipV ? xf.y + xf.h : xf.y], [el.flipH ? xf.x : xf.x + xf.w, el.flipV ? xf.y : xf.y + xf.h]].map(([x, y]) => [cx + (x - cx) * Math.cos(a) - (y - cy) * Math.sin(a), cy + (x - cx) * Math.sin(a) + (y - cy) * Math.cos(a)]);
    Object.assign(el, { x: Math.min(ends[0][0], ends[1][0]), y: Math.min(ends[0][1], ends[1][1]), w: Math.abs(ends[1][0] - ends[0][0]), h: Math.abs(ends[1][1] - ends[0][1]), flipH: ends[1][0] < ends[0][0], flipV: ends[1][1] < ends[0][1], rotation: 0 });
  }
  out.push(el);
  if (isConn) pending.push({ el, st: st ? [attr(st, 'id') ?? '', SITE_FROM_PPTX[num(attr(st, 'idx')) % 4]] : undefined, en: en ? [attr(en, 'id') ?? '', SITE_FROM_PPTX[num(attr(en, 'idx')) % 4]] : undefined });
}

async function parseFrame(n: Element, ctx: Ctx, gx: GroupXf, groupId: string | null, out: SlideElement[]) {
  const nv = nvProps(n);
  const xf0 = parseXfrm(kid(n, 'xfrm'));
  if (!xf0) return;
  const xf = gx.apply(xf0);
  const gd = path(n, 'graphic', 'graphicData');
  const uri = attr(gd, 'uri') ?? '';
  if (uri.endsWith('/table')) {
    const tbl = kid(gd, 'tbl');
    const cols = kids(kid(tbl, 'tblGrid'), 'gridCol').map((c) => fromEmu(attr(c, 'w')));
    let merged = false;
    const rows = kids(tbl, 'tr').map((tr) => ({
      h: fromEmu(attr(tr, 'h')) || 30,
      cells: kids(tr, 'tc').map((tc) => {
        if (attr(tc, 'gridSpan') || attr(tc, 'rowSpan') || attr(tc, 'hMerge') || attr(tc, 'vMerge')) merged = true;
        const tcPr = kid(tc, 'tcPr');
        const f = parseFill(tcPr, ctx, 'Table cell');
        const body = parseBody(kid(tc, 'txBody'), ctx, 'other', [], null, { size: 18, color: 'theme:dk1', font: 'theme:body' });
        body.insets = [
          attr(tcPr, 'marT') ? fromEmu(attr(tcPr, 'marT')) : 4.8, attr(tcPr, 'marR') ? fromEmu(attr(tcPr, 'marR')) : 9.6,
          attr(tcPr, 'marB') ? fromEmu(attr(tcPr, 'marB')) : 4.8, attr(tcPr, 'marL') ? fromEmu(attr(tcPr, 'marL')) : 9.6,
        ];
        const anchor = attr(tcPr, 'anchor');
        body.vAlign = anchor === 'ctr' ? 'middle' : anchor === 'b' ? 'bottom' : 'top';
        return { text: body, fill: f ? f.ref : null };
      }),
    }));
    if (merged) ctx.issues.push({ severity: 'warning', feature: 'Merged cells', detail: 'Merged table cells are split into separate cells.', slide: ctx.slideNo });
    const firstLn = descendants(tbl, 'lnL')[0] ?? descendants(tbl, 'lnB')[0];
    const ln = parseLn(firstLn ?? null, ctx);
    if (attr(kid(tbl, 'tblPr'), 'tableStyleId') !== null || descendants(tbl, 'tableStyleId').length) ctx.issues.push({ severity: 'info', feature: 'Table style', detail: 'Table style applied as explicit cell formatting where present.', slide: ctx.slideNo });
    const t: TableElement = {
      ...base(xf, nv, ctx, groupId), type: 'table', colWidths: cols.length ? cols : [xf.w], rows: rows.length ? rows : [],
      borderColor: ln?.color ?? '#bfbfbf', borderWidth: ln ? (ln.color ? ln.width : 0) : 1,
    };
    // Normalise ragged rows.
    const nc = t.colWidths.length;
    t.rows.forEach((r) => {
      while (r.cells.length < nc) r.cells.push({ text: parseBody(null, ctx, 'other', [], null, {}), fill: null });
      r.cells.length = nc;
    });
    t.h = Math.max(xf.h, t.rows.reduce((a, r) => a + r.h, 0));
    if (t.rows.length) out.push(t);
    return;
  }
  if (uri.endsWith('/chart')) {
    const rid = attr(kid(gd, 'chart'), 'id');
    const rel = rid ? ctx.rels.get(rid) : null;
    const chart = rel ? await parseChart(rel.target, ctx) : null;
    if (chart) out.push({ ...base(xf, nv, ctx, groupId), ...chart });
    return;
  }
  if (uri.includes('diagram')) ctx.issues.push({ severity: 'loss', feature: 'SmartArt', detail: 'SmartArt diagrams are not supported and were left out.', slide: ctx.slideNo });
  else ctx.issues.push({ severity: 'loss', feature: 'Embedded object', detail: `Embedded object (${uri.split('/').pop()}) was left out.`, slide: ctx.slideNo });
}

async function parseChart(target: string, ctx: Ctx): Promise<Omit<ChartElement, 'id' | 'x' | 'y' | 'w' | 'h' | 'rotation' | 'opacity'> | null> {
  const x = await readXml(ctx.zip, target);
  if (!x) return null;
  const plot = descendants(x, 'plotArea')[0];
  const types = kids(plot).filter((k) => k.localName.endsWith('Chart'));
  if (!types.length) return null;
  const t = types[0];
  if (types.length > 1) ctx.issues.push({ severity: 'warning', feature: 'Combo chart', detail: 'Only the first chart type of a combination chart is kept.', slide: ctx.slideNo });
  let chartType: ChartKind = 'column';
  const ln = t.localName;
  if (ln === 'barChart' || ln === 'bar3DChart') chartType = attr(kid(t, 'barDir'), 'val') === 'bar' ? 'bar' : 'column';
  else if (ln === 'lineChart' || ln === 'line3DChart' || ln === 'areaChart' || ln === 'scatterChart') chartType = 'line';
  else if (ln === 'pieChart' || ln === 'pie3DChart' || ln === 'doughnutChart') chartType = 'pie';
  if (!['barChart', 'lineChart', 'pieChart'].includes(ln)) ctx.issues.push({ severity: 'warning', feature: 'Chart type', detail: `${ln} shown as a ${chartType} chart.`, slide: ctx.slideNo });
  const pts = (el: Element | null) => {
    const cache = descendants(el, 'strCache')[0] ?? descendants(el, 'numCache')[0] ?? descendants(el, 'strLit')[0] ?? descendants(el, 'numLit')[0];
    const out: string[] = [];
    for (const p of kids(cache, 'pt')) out[num(attr(p, 'idx'))] = textOf(kid(p, 'v'));
    return out;
  };
  const sers = kids(t, 'ser');
  let categories: string[] = [];
  const series = sers.map((s, i) => {
    const cats = pts(kid(s, 'cat') ?? kid(s, 'xVal'));
    if (cats.length > categories.length) categories = cats.map((c) => c ?? '');
    const vals = pts(kid(s, 'val') ?? kid(s, 'yVal')).map((v) => num(v));
    const tx = kid(s, 'tx');
    const name = tx ? (pts(tx)[0] ?? textOf(kid(tx, 'v'))) : `Series ${i + 1}`;
    const c = parseColor(kid(kid(s, 'spPr'), 'solidFill'), ctx.theme) ?? parseColor(kid(kid(kid(s, 'spPr'), 'ln'), 'solidFill'), ctx.theme);
    return { name: name || `Series ${i + 1}`, color: c?.ref ?? `theme:accent${(i % 6) + 1}`, values: vals };
  });
  const n = Math.max(categories.length, ...series.map((s) => s.values.length));
  categories = Array.from({ length: n }, (_, i) => categories[i] ?? String(i + 1));
  series.forEach((s) => (s.values = Array.from({ length: n }, (_, i) => s.values[i] ?? 0)));
  const titleEl = descendants(x, 'title')[0];
  const title = titleEl ? descendants(titleEl, 't').map(textOf).join('') : '';
  const autoDel = attr(descendants(x, 'autoTitleDeleted')[0], 'val') === '1';
  const showVal = descendants(t, 'showVal').some((e) => attr(e, 'val') === '1');
  const sz = attr(descendants(kid(x.documentElement, 'txPr'), 'defRPr')[0], 'sz');
  return {
    type: 'chart', chartType, title: autoDel ? '' : title || (sers.length === 1 && titleEl ? series[0]?.name ?? '' : ''), categories, series,
    legend: descendants(x, 'legend').length > 0, dataLabels: showVal, textColor: 'theme:dk1', fontSize: sz ? num(sz) / 100 : 12,
  };
}

/* ------------------------------------------------------------ backgrounds */

async function parseBg(cSld: Element | null, ctx: Ctx): Promise<Background | null> {
  const bg = kid(cSld, 'bg');
  if (!bg) return null;
  const pr = kid(bg, 'bgPr');
  if (pr) {
    const blip = kid(kid(pr, 'blipFill'), 'blip');
    if (blip) {
      const rel = ctx.rels.get(attr(blip, 'embed') ?? '');
      const id = rel ? await asset(rel.target, ctx) : null;
      if (id) return { color: '#ffffff', image: id, fit: 'stretch' };
    }
    const f = parseFill(pr, ctx, 'Background');
    return { color: f ? f.ref : '#ffffff' };
  }
  const ref = kid(bg, 'bgRef');
  if (ref) {
    const c = parseColor(ref, ctx.theme);
    return { color: c?.ref ?? 'theme:lt1' };
  }
  return null;
}

/* --------------------------------------------------------------- theme */

function parseTheme(x: Document | null): Theme {
  const base = structuredClone(THEMES[0]);
  if (!x) return base;
  const cs = descendants(x, 'clrScheme')[0];
  const theme: Theme = { ...base, id: uid('theme'), name: attr(descendants(x, 'theme')[0] ?? x.documentElement, 'name') ?? 'Imported theme' };
  for (const k of Object.keys(theme.colors) as (keyof Theme['colors'])[]) {
    const el = kid(cs, k);
    const c = parseColor(el, base);
    if (c && !c.ref.startsWith('theme:')) theme.colors[k] = c.ref;
  }
  const major = attr(kid(descendants(x, 'majorFont')[0], 'latin'), 'typeface');
  const minor = attr(kid(descendants(x, 'minorFont')[0], 'latin'), 'typeface');
  theme.fonts = { heading: major || base.fonts.heading, body: minor || base.fonts.body };
  return theme;
}

/* ---------------------------------------------------------- transitions */

function parseTransition(sld: Element, ctx: Ctx): Slide['transition'] {
  let tr = kid(sld, 'transition');
  if (!tr) {
    const ac = kids(sld, 'AlternateContent')[0];
    tr = kid(kid(ac, 'Fallback'), 'transition') ?? kid(kid(ac, 'Choice'), 'transition');
  }
  if (!tr) return { type: 'none', duration: 500 };
  const spd = attr(tr, 'spd');
  const dur = attr(tr, 'dur') ? num(attr(tr, 'dur')) : spd === 'slow' ? 1000 : spd === 'fast' ? 400 : 700;
  const eff = kids(tr)[0];
  if (!eff) return { type: 'none', duration: dur };
  const n = eff.localName;
  const dir = attr(eff, 'dir');
  const map: Record<string, TransitionKind> = { fade: 'fade', push: 'push', wipe: 'wipe', zoom: 'zoom', cover: dir === 'u' ? 'cover' : 'slide', pull: 'slide', dissolve: 'fade', cut: 'none' };
  if (!map[n] || ['pull', 'dissolve'].includes(n)) ctx.issues.push({ severity: 'warning', feature: 'Transition', detail: 'A PowerPoint transition was approximated.', slide: ctx.slideNo });
  return { type: map[n] ?? 'fade', duration: dur };
}

/* ---------------------------------------------------------------- main */

async function placeholderSources(x: Document | null, ctx: Ctx): Promise<PlaceholderSource[]> {
  const tree = x ? descendants(x, 'spTree')[0] : null;
  const out: PlaceholderSource[] = [];
  for (const sp of kids(tree, 'sp')) {
    const ph = kid(kid(kid(sp, 'nvSpPr'), 'nvPr'), 'ph');
    if (!ph) continue;
    const xf = parseXfrm(kid(kid(sp, 'spPr'), 'xfrm'));
    out.push({
      type: attr(ph, 'type') ?? 'body', idx: attr(ph, 'idx') ?? '',
      xfrm: xf ? { x: xf.x, y: xf.y, w: xf.w, h: xf.h, rot: xf.rot } : undefined,
      levels: levelStyles(kid(kid(sp, 'txBody'), 'lstStyle'), ctx.theme),
      bodyPr: kid(kid(sp, 'txBody'), 'bodyPr'),
    });
  }
  return out;
}

function mergeSources(child: PlaceholderSource[], parent: PlaceholderSource[]): PlaceholderSource[] {
  const out: PlaceholderSource[] = child.map((c) => {
    const p = findPh(parent, c.type, c.idx);
    return { ...c, xfrm: c.xfrm ?? p?.xfrm, levels: c.levels.length ? c.levels.map((l, i) => ({ ...(p?.levels[i] ?? {}), ...l })) : p?.levels ?? [], bodyPr: c.bodyPr ?? p?.bodyPr ?? null };
  });
  for (const p of parent) if (!out.some((o) => o.type === p.type && o.idx === p.idx)) out.push(p);
  return out;
}

async function elementsOf(x: Document | null, ctx: Ctx, keepPlaceholders: boolean): Promise<SlideElement[]> {
  const tree = x ? descendants(x, 'spTree')[0] : null;
  if (!tree) return [];
  const out: SlideElement[] = [];
  const pending: { el: LineElement; st?: [string, number]; en?: [string, number] }[] = [];
  ctx.idMap = new Map();
  await parseTree(tree, ctx, identity, null, out, pending);
  for (const p of pending) {
    if (!p.el.connector) continue;
    if (p.st && ctx.idMap.has(p.st[0])) p.el.connector.start = { elementId: ctx.idMap.get(p.st[0])!, site: p.st[1] };
    if (p.en && ctx.idMap.has(p.en[0])) p.el.connector.end = { elementId: ctx.idMap.get(p.en[0])!, site: p.en[1] };
  }
  return keepPlaceholders ? out : out.filter((e) => !e.placeholder);
}

export async function importPptx(data: ArrayBuffer | Uint8Array, name = 'presentation.pptx'): Promise<ImportResult> {
  const zip = await openOfficeArchive(data);
  const issues: FidelityIssue[] = [];
  const presX = await readXml(zip, 'ppt/presentation.xml');
  if (!presX) throw new Error('This is not a PowerPoint presentation (ppt/presentation.xml is missing).');
  const presRels = await readRels(zip, 'ppt/presentation.xml');
  const sz = descendants(presX, 'sldSz')[0];
  const size = { w: Math.round(fromEmu(attr(sz, 'cx') ?? '9144000')), h: Math.round(fromEmu(attr(sz, 'cy') ?? '5143500')) };

  const masterPaths = [...new Set(descendants(presX, 'sldMasterId')
    .map((part) => presRels.get(relId(part) ?? '')).filter((rel) => rel?.type === 'slideMaster' && !rel.external)
    .map((rel) => rel!.target))];
  if (!masterPaths.length) {
    const fallback = [...presRels.values()].find((rel) => rel.type === 'slideMaster' && !rel.external);
    if (fallback) masterPaths.push(fallback.target);
  }
  if (!masterPaths.length) throw new Error('The presentation has no slide master.');
  const firstRels = await readRels(zip, masterPaths[0]);
  const themePathOf = (rels: Rels) => [...rels.values()].find((rel) => rel.type === 'theme' && !rel.external)?.target;
  const themePath = themePathOf(firstRels) ?? 'ppt/theme/theme1.xml';
  const theme = parseTheme(await readXml(zip, themePath));
  const assets: Presentation['assets'] = {};
  const assetByPath = new Map<string, string>();
  const masters: Master[] = [];
  const layouts: Layout[] = [];
  const layoutByPath = new Map<string, { layout: Layout; src: PlaceholderSource[]; styles: TxStyles }>();
  const mkCtx = (rels: Rels, inherit: PlaceholderSource[], styles: TxStyles, slideNo?: number): Ctx =>
    ({ zip, theme, issues, slideNo, rels, assets, assetByPath, inherit, styles, idMap: new Map() });
  let fallbackStyles: TxStyles = { title: [], body: [], other: [] };
  let fallbackSources: PlaceholderSource[] = [];
  for (const path of masterPaths) {
    const rels = await readRels(zip, path);
    const root = await readXml(zip, path);
    if (!root) continue;
    const masterTheme = themePathOf(rels);
    if (masterTheme && masterTheme !== themePath && JSON.stringify(parseTheme(await readXml(zip, masterTheme))) !== JSON.stringify(theme)) {
      issues.push({ severity: 'warning', feature: 'Master theme', detail: 'Additional masters use the first master’s theme colors and fonts.' });
    }
    const txStyles = descendants(root, 'txStyles')[0];
    const styles: TxStyles = {
      title: levelStyles(kid(txStyles, 'titleStyle'), theme),
      body: levelStyles(kid(txStyles, 'bodyStyle'), theme),
      other: levelStyles(kid(txStyles, 'otherStyle'), theme),
    };
    const ctx = mkCtx(rels, [], styles);
    const masterSrc = await placeholderSources(root, ctx);
    const cSld = descendants(root, 'cSld')[0];
    const master: Master = { id: uid('master'), name: attr(cSld, 'name') || `Imported master ${masters.length + 1}`,
      background: (await parseBg(cSld, ctx)) ?? { color: 'theme:lt1' }, elements: await elementsOf(root, ctx, false) };
    if (!masters.length) { fallbackStyles = styles; fallbackSources = masterSrc; }
    masters.push(master);
    for (const rel of rels.values()) {
      if (rel.type !== 'slideLayout' || rel.external || layoutByPath.has(rel.target)) continue;
      const lx = await readXml(zip, rel.target);
      if (!lx) continue;
      const layoutRels = await readRels(zip, rel.target);
      const src = mergeSources(await placeholderSources(lx, mkCtx(layoutRels, [], styles)), masterSrc);
      const layoutCtx = mkCtx(layoutRels, src, styles);
      const node = descendants(lx, 'cSld')[0];
      const layout: Layout = { id: uid('layout'), name: attr(node, 'name') || `Layout ${layouts.length + 1}`,
        masterId: master.id, background: await parseBg(node, layoutCtx), elements: await elementsOf(lx, layoutCtx, true) };
      layouts.push(layout);
      layoutByPath.set(rel.target, { layout, src, styles });
    }
  }
  if (!masters.length) throw new Error('No slide master could be read.');
  if (!layouts.length) layouts.push({ id: uid('layout'), name: 'Blank', masterId: masters[0].id, elements: [] });

  // Slides
  const slides: Slide[] = [];
  const sldIds = descendants(presX, 'sldId');
  for (let i = 0; i < sldIds.length; i++) {
    const rel = presRels.get(relId(sldIds[i]) ?? '');
    if (!rel) continue;
    const sx = await readXml(zip, rel.target);
    if (!sx) continue;
    const rels = await readRels(zip, rel.target);
    const layoutRel = [...rels.values()].find((r) => r.type === 'slideLayout');
    const lay = layoutRel ? layoutByPath.get(layoutRel.target) : undefined;
    const ctx = mkCtx(rels, lay?.src ?? fallbackSources, lay?.styles ?? fallbackStyles, i + 1);
    const root = sx.documentElement;
    const cSld = kid(root, 'cSld');
    const elements = await elementsOf(sx, ctx, true);
    let notes = '';
    const notesRel = [...rels.values()].find((r) => r.type === 'notesSlide');
    if (notesRel) {
      const nx = await readXml(zip, notesRel.target);
      for (const sp of descendants(nx, 'sp')) {
        const ph = kid(kid(kid(sp, 'nvSpPr'), 'nvPr'), 'ph');
        if (ph && attr(ph, 'type') === 'body') {
          notes = kids(kid(sp, 'txBody'), 'p').map((p) => descendants(p, 't').map(textOf).join('')).join('\n');
        }
      }
    }
    const timing = kid(root, 'timing');
    const animations: Animation[] = [];
    let unsupported = 0;
    for (const effect of descendants(timing, 'cTn').filter((node) => attr(node, 'presetClass'))) {
      const actions = kids(kid(effect, 'childTnLst'));
      const action = actions[0];
      const behavior = kid(action, 'cBhvr');
      const target = kid(kid(behavior, 'tgtEl'), 'spTgt');
      const elementId = ctx.idMap.get(attr(target, 'spid') ?? '');
      const start = kids(kid(effect, 'stCondLst'));
      if (attr(effect, 'presetClass') === 'entr' && attr(effect, 'presetID') === '1' &&
          attr(effect, 'nodeType') === 'clickEffect' && actions.length === 1 && action.localName === 'set'
          && elementId && !kids(target).length && start.every((cond) => num(attr(cond, 'delay'), -1) === 0 && !attr(cond, 'evt'))
          && textOf(kid(kid(behavior, 'attrNameLst'), 'attrName')) === 'style.visibility'
          && attr(kid(kid(action, 'to'), 'strVal'), 'val') === 'visible') {
        animations.push({ id: uid('anim'), elementId, effect: 'appear', trigger: 'click', duration: 1, delay: 0 });
      } else unsupported++;
    }
    if (timing && (unsupported || !animations.length)) issues.push({ severity: 'loss', feature: 'Animations', detail: 'Unsupported animation effects or timing were omitted.', slide: i + 1 });
    if (descendants(root, 'cmAuthorLst').length || [...rels.values()].some((r) => r.type === 'comments')) issues.push({ severity: 'info', feature: 'Comments', detail: 'Slide comments are not imported.', slide: i + 1 });
    slides.push({
      id: uid('slide'), layoutId: lay?.layout.id ?? layouts[layouts.length - 1].id, elements,
      background: await parseBg(cSld, ctx), notes, hidden: attr(root, 'show') === '0',
      transition: parseTransition(root, ctx), animations,
    });
  }
  const base = createPresentation({ size });
  const doc: Presentation = {
    ...base,
    title: name.replace(/\.pptx$/i, ''),
    size,
    theme,
    masters,
    layouts,
    slides: slides.length ? slides : base.slides.map((s) => ({ ...s, layoutId: layouts[0].id })),
    assets,
  };
  // Collapse duplicate issues
  const merged = new Map<string, FidelityIssue>();
  for (const is of issues) {
    const key = `${is.severity}|${is.feature}|${is.detail}`;
    const m = merged.get(key);
    if (m) m.count = (m.count ?? 1) + 1;
    else merged.set(key, { ...is });
  }
  return { doc, issues: [...merged.values()] };
}

export type { Run };

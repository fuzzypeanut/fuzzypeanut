import type { Asset, Presentation, Slide, SlideElement, TextBody } from './types';
import { createPresentation, noStroke, textBody } from './defaults';
import { isEmbeddedRaster } from './util';
import { THEMES } from './themes';

export const FILE_MAGIC = 'fuzzypeanut-presentation';

/** Serialise to the native JSON format (assets included as data URLs). */
export function serialize(doc: Presentation, pretty = false): string {
  return JSON.stringify({ format: FILE_MAGIC, version: 1, presentation: pruneAssets(doc) }, null, pretty ? 2 : 0);
}

/** Drop assets nothing refers to. */
export function pruneAssets(doc: Presentation): Presentation {
  const used = new Set<string>();
  const visit = (els: SlideElement[]) => els.forEach((e) => e.type === 'image' && used.add(e.assetId));
  doc.slides.forEach((s) => {
    visit(s.elements);
    if (s.background?.image) used.add(s.background.image);
  });
  doc.layouts.forEach((l) => {
    visit(l.elements);
    if (l.background?.image) used.add(l.background.image);
  });
  doc.masters.forEach((m) => {
    visit(m.elements);
    if (m.background.image) used.add(m.background.image);
  });
  const assets = Object.fromEntries(Object.entries(doc.assets).filter(([k]) => used.has(k)));
  return Object.keys(assets).length === Object.keys(doc.assets).length ? doc : { ...doc, assets };
}

export class FormatError extends Error {}

/** Parse and normalise a native file; fills defaults so older or partial files still load. */
export function deserialize(json: string): Presentation {
  let raw: any;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new FormatError('The file is not valid JSON.');
  }
  const p = raw?.format === FILE_MAGIC ? raw.presentation : raw;
  if (!p || !Array.isArray(p.slides) || p.slides.length > 1000) throw new FormatError('The file does not contain a presentation.');
  return normalize(p);
}

function normBody(b: any, fallback?: TextBody): TextBody {
  const base = fallback ?? textBody('');
  if (!b || !Array.isArray(b.paragraphs)) return base;
  return {
    ...base,
    ...b,
    paragraphs: b.paragraphs.length
      ? b.paragraphs.map((p: any) => ({ ...p, runs: Array.isArray(p.runs) && p.runs.length ? p.runs.map((r: any) => ({ ...r, text: String(r.text ?? '') })) : [{ text: '' }] }))
      : base.paragraphs,
    insets: Array.isArray(b.insets) && b.insets.length === 4 ? b.insets : base.insets,
    defaults: { ...base.defaults, ...(b.defaults ?? {}) },
  };
}

function normElement(e: any): SlideElement | null {
  if (!e || typeof e !== 'object' || !e.type || !e.id) return null;
  const common = { rotation: 0, opacity: 1, x: 0, y: 0, w: 100, h: 100 };
  switch (e.type) {
    case 'shape':
      return { ...common, shape: 'rect', fill: null, ...e, stroke: { ...noStroke(), ...(e.stroke ?? {}) }, text: normBody(e.text) };
    case 'image':
      return { ...common, crop: { l: 0, t: 0, r: 0, b: 0 }, lockAspect: true, ...e, stroke: { ...noStroke(), ...(e.stroke ?? {}) } };
    case 'line':
      return { ...common, startArrow: 'none', endArrow: 'none', ...e, stroke: { color: '#000000', width: 1, dash: 'solid', ...(e.stroke ?? {}) } };
    case 'table':
      return {
        ...common, borderColor: '#bdc1c6', borderWidth: 1, ...e,
        rows: (e.rows ?? []).map((r: any) => ({ h: r.h ?? 30, cells: (r.cells ?? []).map((c: any) => ({ fill: c.fill ?? null, text: normBody(c.text) })) })),
      };
    case 'chart':
      return { ...common, chartType: 'column', title: '', categories: [], series: [], legend: true, dataLabels: false, textColor: 'theme:dk1', fontSize: 12, ...e };
    default:
      return null;
  }
}

const normEls = (els: any): SlideElement[] => (Array.isArray(els) ? els.map(normElement).filter(Boolean) as SlideElement[] : []);

export function normalizeSlide(s: any, layouts: Presentation['layouts']): Slide {
  return {
    id: s.id,
    layoutId: layouts.some((layout) => layout.id === s.layoutId) ? s.layoutId : layouts[layouts.length - 1].id,
    elements: normEls(s.elements),
    background: s.background ?? null,
    notes: String(s.notes ?? ''),
    hidden: !!s.hidden,
    transition: { type: 'none', duration: 500, ...(s.transition ?? {}) },
    animations: Array.isArray(s.animations) ? s.animations : [],
  };
}


export function normalize(p: any): Presentation {
  const base = createPresentation();
  const masters = Array.isArray(p.masters) && p.masters.length ? p.masters.map((m: any) => ({ ...m, background: m.background ?? { color: 'theme:lt1' }, elements: normEls(m.elements) })) : base.masters;
  const layouts = Array.isArray(p.layouts) && p.layouts.length
    ? p.layouts.map((l: any) => ({ ...l, masterId: l.masterId ?? masters[0].id, elements: normEls(l.elements) }))
    : base.layouts.map((l) => ({ ...l, masterId: masters[0].id }));
  const slides: Slide[] = p.slides.map((slide: unknown) => normalizeSlide(slide, layouts));
  return {
    schema: 1,
    id: p.id ?? base.id,
    title: p.title ?? 'Untitled presentation',
    size: [p.size?.w, p.size?.h].every(n => Number.isFinite(n) && n >= 1 && n <= 10000) ? { w: p.size.w, h: p.size.h } : base.size,
    theme: p.theme?.colors ? { ...THEMES[0], ...p.theme, colors: { ...THEMES[0].colors, ...p.theme.colors }, fonts: { ...THEMES[0].fonts, ...(p.theme.fonts ?? {}) } } : base.theme,
    masters,
    layouts,
    slides: slides.length ? slides : base.slides,
    assets: Object.fromEntries(Object.entries(p.assets ?? {}).flatMap(([id, value]) => {
      const asset = value as Partial<Asset> | null;
      if (!asset || !isEmbeddedRaster(asset.data) || typeof asset.mime !== 'string') return [];
      return [[id, { id, mime: asset.mime, data: asset.data,
        w: Number.isFinite(asset.w) ? asset.w! : 1, h: Number.isFinite(asset.h) ? asset.h! : 1,
        name: typeof asset.name === 'string' ? asset.name : undefined }]];
    })),
    guides: { x: p.guides?.x ?? [], y: p.guides?.y ?? [] },
    meta: { created: p.meta?.created ?? base.meta.created, modified: p.meta?.modified ?? base.meta.modified },
  };
}

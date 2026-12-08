import { isEmbeddedRaster } from '../model/util';
/**
 * Canvas 2D renderer of the model. Used for PDF export through jsPDF's
 * vector context2d (shapes and text stay vector) and for PNG snapshots.
 */
import type { Background, Paragraph, Presentation, RunStyle, Slide, SlideElement, TextBody } from '../model/types';
import { arrowHead, arrowInset, elbowPoints, lineEnds, shapePath, type PathCmd, type Pt } from '../model/geometry';
import { chartPrims } from '../model/chart';
import { resolveColor, resolveFont } from '../model/util';
import { paraText, SOFT_BREAK } from '../model/text';

export type Ctx2D = CanvasRenderingContext2D;

export interface RenderOptions {
  /** Map a CSS family to the family the target context can render. */
  fontFamily?: (family: string) => string;
  bulletGlyphs?: [string, string, string];
  /** Pre-loaded images keyed by asset id. */
  images: Map<string, CanvasImageSource>;
}

function tracePath(ctx: Ctx2D, cmds: PathCmd[]) {
  ctx.beginPath();
  for (const c of cmds) {
    if (c[0] === 'M') ctx.moveTo(c[1], c[2]);
    else if (c[0] === 'L') ctx.lineTo(c[1], c[2]);
    else if (c[0] === 'C') ctx.bezierCurveTo(c[1], c[2], c[3], c[4], c[5], c[6]);
    else ctx.closePath();
  }
}

function dashArray(d: string, w: number): number[] {
  return d === 'dash' ? [w * 4, w * 3] : d === 'dot' ? [w, w * 2] : d === 'dashDot' ? [w * 4, w * 2, w, w * 2] : [];
}

function cleanColor(c: string): string {
  return c.length === 9 ? c.slice(0, 7) : c;
}

const px = (pt: number) => (pt * 96) / 72;

interface Token { text: string; style: RunStyle; width: number; size: number; br?: boolean }

function fontString(s: RunStyle, doc: Presentation, opts: RenderOptions, scale: number): string {
  const fam = resolveFont(s.font, doc.theme);
  const mapped = opts.fontFamily ? opts.fontFamily(fam) : `"${fam}"`;
  const size = px((s.size ?? 18) * scale * (s.baseline ? 0.65 : 1));
  return `${s.italic ? 'italic ' : ''}${s.bold ? 'bold ' : ''}${size.toFixed(2)}px ${mapped}`;
}

interface Line { tokens: Token[]; width: number; height: number; ascent: number }

function layoutParagraph(ctx: Ctx2D, p: Paragraph, body: TextBody, doc: Presentation, opts: RenderOptions, maxW: number): Line[] {
  const scale = body.fitScale ?? 1;
  const tokens: Token[] = [];
  for (const r of p.runs) {
    const style: RunStyle = { ...body.defaults, ...r };
    const size = px((style.size ?? 18) * scale);
    ctx.font = fontString(style, doc, opts, scale);
    const parts = r.text.split(SOFT_BREAK);
    parts.forEach((part, i) => {
      if (i > 0) tokens.push({ text: '', style, width: 0, size, br: true });
      for (const w of part.match(/\S+\s*|\s+/g) ?? []) tokens.push({ text: w, style, width: ctx.measureText(w).width, size });
    });
  }
  const first = { ...body.defaults, ...(p.runs[0] ?? {}) };
  const baseSize = px((first.size ?? 18) * scale);
  if (!tokens.length) tokens.push({ text: '', style: first, width: 0, size: baseSize });
  const lh = (p.lineHeight ?? 1) * 1.2;
  const lines: Line[] = [];
  let cur: Token[] = [];
  let w = 0;
  const flush = () => {
    const size = Math.max(baseSize * 0.5, ...cur.map((t) => t.size), cur.length ? 0 : baseSize);
    lines.push({ tokens: cur, width: w, height: size * lh, ascent: size * (0.5 + lh / 2 - 0.12) });
    cur = [];
    w = 0;
  };
  for (const t of tokens) {
    if (t.br) {
      flush();
      continue;
    }
    if (body.wrap && cur.length && w + t.width.valueOf() - trailing(t) > maxW) {
      flush();
      if (!t.text.trim()) continue;
    }
    // Break a single word that is wider than the box.
    if (body.wrap && !cur.length && t.width > maxW && t.text.length > 1) {
      ctx.font = fontString(t.style, doc, opts, scale);
      let chunk = '';
      for (const ch of t.text) {
        if (ctx.measureText(chunk + ch).width > maxW && chunk) {
          cur.push({ ...t, text: chunk, width: ctx.measureText(chunk).width });
          w = ctx.measureText(chunk).width;
          flush();
          chunk = '';
        }
        chunk += ch;
      }
      if (chunk) {
        const cw = ctx.measureText(chunk).width;
        cur.push({ ...t, text: chunk, width: cw });
        w += cw;
      }
      continue;
    }
    cur.push(t);
    w += t.width;
  }
  if (cur.length || !lines.length) flush();
  return lines;
  function trailing(t: Token) {
    const m = /\s+$/.exec(t.text);
    if (!m) return 0;
    ctx.font = fontString(t.style, doc, opts, scale);
    return ctx.measureText(m[0]).width;
  }
}

function listMarker(p: Paragraph, index: number, bullets = ['•', '◦', '▪']): string {
  const lvl = p.level ?? 0;
  if (p.list === 'bullet') return bullets[lvl % 3];
  const n = index;
  if (lvl % 3 === 1) return String.fromCharCode(96 + ((n - 1) % 26) + 1) + '.';
  if (lvl % 3 === 2) return ['i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x'][(n - 1) % 10] + '.';
  return `${n}.`;
}

export function drawText(ctx: Ctx2D, body: TextBody, doc: Presentation, opts: RenderOptions, x: number, y: number, w: number, h: number) {
  const [it, ir, ib, il] = body.insets;
  const innerW = Math.max(1, w - il - ir);
  const scale = body.fitScale ?? 1;
  const blocks: { p: Paragraph; lines: Line[]; indent: number; marker: string | null; before: number; after: number }[] = [];
  const counters = [0, 0, 0, 0, 0];
  for (const p of body.paragraphs) {
    const first = { ...body.defaults, ...(p.runs[0] ?? {}) };
    const em = px((first.size ?? 18) * scale);
    const lvl = p.level ?? 0;
    const indent = p.list ? lvl * 1.6 * em + 1.3 * em : 0;
    let marker: string | null = null;
    if (p.list === 'number') {
      counters[lvl]++;
      for (let k = lvl + 1; k < 5; k++) counters[k] = 0;
      marker = listMarker(p, counters[lvl], opts.bulletGlyphs);
    } else {
      counters.fill(0);
      if (p.list === 'bullet') marker = listMarker(p, 0, opts.bulletGlyphs);
    }
    blocks.push({ p, lines: layoutParagraph(ctx, p, body, doc, opts, innerW - indent), indent, marker, before: px((p.spaceBefore ?? 0) * scale), after: px((p.spaceAfter ?? 0) * scale) });
  }
  const total = blocks.reduce((a, b) => a + b.before + b.after + b.lines.reduce((s, l) => s + l.height, 0), 0);
  const avail = h - it - ib;
  let cy = y + it + (body.vAlign === 'middle' ? (avail - total) / 2 : body.vAlign === 'bottom' ? avail - total : 0);
  ctx.textBaseline = 'alphabetic';
  for (const b of blocks) {
    cy += b.before;
    b.lines.forEach((line, li) => {
      const align = b.p.align ?? 'left';
      const lw = line.width - trailingWidth(line);
      const free = innerW - b.indent - lw;
      let cx = x + il + b.indent + (align === 'center' ? free / 2 : align === 'right' ? free : 0);
      const baseline = cy + line.ascent;
      if (li === 0 && b.marker) {
        const first = { ...body.defaults, ...(b.p.runs[0] ?? {}) };
        ctx.font = fontString({ ...first, bold: false, italic: false }, doc, opts, scale);
        ctx.fillStyle = cleanColor(resolveColor(first.color, doc.theme, '#000000'));
        const em = px((first.size ?? 18) * scale);
        ctx.fillText(b.marker, x + il + (b.p.level ?? 0) * 1.6 * em, baseline);
      }
      const justify = align === 'justify' && li < b.lines.length - 1;
      const spaces = justify ? line.tokens.filter((t) => /\s$/.test(t.text)).length : 0;
      const extra = justify && spaces ? free / spaces : 0;
      for (const t of line.tokens) {
        if (!t.text) continue;
        const s = t.style;
        ctx.font = fontString(s, doc, opts, scale);
        const tw = t.width;
        if (s.highlight) {
          ctx.fillStyle = cleanColor(resolveColor(s.highlight, doc.theme, '#ffff00'));
          ctx.fillRect(cx, baseline - t.size * 0.9, tw, t.size * 1.15);
        }
        ctx.fillStyle = cleanColor(resolveColor(s.color ?? (s.link ? 'theme:hlink' : undefined), doc.theme, '#000000'));
        const by = s.baseline === 'super' ? baseline - t.size * 0.35 : s.baseline === 'sub' ? baseline + t.size * 0.15 : baseline;
        const txt = t.text.replace(/\s+$/, '');
        if (txt) ctx.fillText(txt, cx, by);
        if (s.underline || s.link || s.strike) {
          const tw2 = ctx.measureText(txt).width;
          ctx.strokeStyle = ctx.fillStyle as string;
          ctx.lineWidth = Math.max(0.5, t.size / 16);
          ctx.setLineDash([]);
          if (s.underline || s.link) {
            ctx.beginPath();
            ctx.moveTo(cx, by + t.size * 0.12);
            ctx.lineTo(cx + tw2, by + t.size * 0.12);
            ctx.stroke();
          }
          if (s.strike) {
            ctx.beginPath();
            ctx.moveTo(cx, by - t.size * 0.3);
            ctx.lineTo(cx + tw2, by - t.size * 0.3);
            ctx.stroke();
          }
        }
        cx += tw + (/\s$/.test(t.text) ? extra : 0);
      }
      cy += line.height;
    });
    cy += b.after;
  }
  function trailingWidth(line: Line): number {
    const last = line.tokens[line.tokens.length - 1];
    if (!last) return 0;
    const m = /\s+$/.exec(last.text);
    if (!m) return 0;
    ctx.font = fontString(last.style, doc, opts, scale);
    return ctx.measureText(m[0]).width;
  }
}

function drawBackground(ctx: Ctx2D, bg: Background, doc: Presentation, opts: RenderOptions) {
  ctx.fillStyle = cleanColor(resolveColor(bg.color, doc.theme, '#ffffff'));
  ctx.fillRect(0, 0, doc.size.w, doc.size.h);
  const img = bg.image ? opts.images.get(bg.image) : null;
  const a = bg.image ? doc.assets[bg.image] : null;
  if (img && a) {
    const W = doc.size.w;
    const H = doc.size.h;
    if (bg.fit === 'stretch') ctx.drawImage(img, 0, 0, W, H);
    else {
      const s = bg.fit === 'contain' ? Math.min(W / a.w, H / a.h) : Math.max(W / a.w, H / a.h);
      const w = a.w * s;
      const h = a.h * s;
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, W, H);
      ctx.clip();
      ctx.drawImage(img, (W - w) / 2, (H - h) / 2, w, h);
      ctx.restore();
    }
  }
}

export function drawElement(ctx: Ctx2D, e: SlideElement, doc: Presentation, opts: RenderOptions) {
  ctx.save();
  ctx.globalAlpha = e.opacity ?? 1;
  if (e.type !== 'line') {
    ctx.translate(e.x + e.w / 2, e.y + e.h / 2);
    if (e.rotation) ctx.rotate((e.rotation * Math.PI) / 180);
    ctx.translate(-e.w / 2, -e.h / 2);
  }
  switch (e.type) {
    case 'shape': {
      if (e.fill || e.stroke.color) {
        ctx.save();
        if (e.flipH || e.flipV) {
          ctx.translate(e.flipH ? e.w : 0, e.flipV ? e.h : 0);
          ctx.scale(e.flipH ? -1 : 1, e.flipV ? -1 : 1);
        }
        tracePath(ctx, shapePath(e.shape, e.w, e.h));
        if (e.fill) {
          ctx.fillStyle = cleanColor(resolveColor(e.fill, doc.theme));
          ctx.fill();
        }
        if (e.stroke.color && e.stroke.width > 0) {
          ctx.strokeStyle = cleanColor(resolveColor(e.stroke.color, doc.theme));
          ctx.lineWidth = e.stroke.width;
          ctx.setLineDash(dashArray(e.stroke.dash, e.stroke.width));
          ctx.lineJoin = 'round';
          ctx.stroke();
        }
        ctx.restore();
      }
      if (e.text.paragraphs.some((p) => paraText(p).length)) drawText(ctx, e.text, doc, opts, 0, 0, e.w, e.h);
      break;
    }
    case 'image': {
      const img = opts.images.get(e.assetId);
      const a = doc.assets[e.assetId];
      if (img && a) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, e.w, e.h);
        ctx.clip();
        if (e.flipH || e.flipV) {
          ctx.translate(e.flipH ? e.w : 0, e.flipV ? e.h : 0);
          ctx.scale(e.flipH ? -1 : 1, e.flipV ? -1 : 1);
        }
        const fw = e.w / Math.max(0.01, 1 - e.crop.l - e.crop.r);
        const fh = e.h / Math.max(0.01, 1 - e.crop.t - e.crop.b);
        ctx.drawImage(img, -e.crop.l * fw, -e.crop.t * fh, fw, fh);
        ctx.restore();
      }
      if (e.stroke.color) {
        ctx.strokeStyle = cleanColor(resolveColor(e.stroke.color, doc.theme));
        ctx.lineWidth = e.stroke.width;
        ctx.setLineDash(dashArray(e.stroke.dash, e.stroke.width));
        ctx.strokeRect(0, 0, e.w, e.h);
      }
      break;
    }
    case 'line': {
      const [a, b] = lineEnds(e);
      const pts: Pt[] = e.connector?.kind === 'elbow' ? elbowPoints(a, b) : [a, b];
      const col = cleanColor(resolveColor(e.stroke.color, doc.theme, '#000000'));
      const w = e.stroke.width;
      const pull = (p: Pt, t: Pt, d: number) => {
        const l = Math.hypot(t.x - p.x, t.y - p.y) || 1;
        return { x: p.x + ((t.x - p.x) / l) * Math.min(d, l / 2), y: p.y + ((t.y - p.y) / l) * Math.min(d, l / 2) };
      };
      const drawn = [...pts];
      drawn[0] = pull(pts[0], pts[1], arrowInset(e.startArrow, w));
      drawn[drawn.length - 1] = pull(pts[pts.length - 1], pts[pts.length - 2], arrowInset(e.endArrow, w));
      ctx.strokeStyle = col;
      ctx.fillStyle = col;
      ctx.lineWidth = w;
      ctx.lineJoin = 'round';
      ctx.setLineDash(dashArray(e.stroke.dash, w));
      ctx.beginPath();
      drawn.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
      ctx.stroke();
      ctx.setLineDash([]);
      for (const head of [arrowHead(e.startArrow, pts[0], pts[1], w), arrowHead(e.endArrow, pts[pts.length - 1], pts[pts.length - 2], w)]) {
        if (!head) continue;
        tracePath(ctx, head.cmds);
        if (head.filled) ctx.fill();
        else ctx.stroke();
      }
      break;
    }
    case 'table': {
      const tw = e.colWidths.reduce((a, b) => a + b, 0) || 1;
      const th = e.rows.reduce((a, r) => a + r.h, 0) || 1;
      const sy = e.h / th;
      let yy = 0;
      for (const row of e.rows) {
        let xx = 0;
        const rh = row.h * sy;
        row.cells.forEach((c, ci) => {
          const cw = (e.colWidths[ci] / tw) * e.w;
          if (c.fill) {
            ctx.fillStyle = cleanColor(resolveColor(c.fill, doc.theme));
            ctx.fillRect(xx, yy, cw, rh);
          }
          drawText(ctx, c.text, doc, opts, xx, yy, cw, rh);
          if (e.borderWidth) {
            ctx.strokeStyle = cleanColor(resolveColor(e.borderColor, doc.theme));
            ctx.lineWidth = e.borderWidth;
            ctx.setLineDash([]);
            ctx.strokeRect(xx, yy, cw, rh);
          }
          xx += cw;
        });
        yy += rh;
      }
      break;
    }
    case 'chart': {
      for (const p of chartPrims(e, doc.theme)) {
        if (p.t === 'rect') {
          ctx.fillStyle = p.fill;
          ctx.fillRect(p.x, p.y, p.w, p.h);
        } else if (p.t === 'line') {
          ctx.strokeStyle = p.stroke;
          ctx.lineWidth = p.width;
          ctx.setLineDash([]);
          ctx.beginPath();
          ctx.moveTo(p.x1, p.y1);
          ctx.lineTo(p.x2, p.y2);
          ctx.stroke();
        } else if (p.t === 'path') {
          tracePath(ctx, p.cmds);
          if (p.fill) {
            ctx.fillStyle = p.fill;
            ctx.fill();
          }
          if (p.stroke) {
            ctx.strokeStyle = p.stroke;
            ctx.lineWidth = p.width;
            ctx.stroke();
          }
        } else {
          const mapped = opts.fontFamily ? opts.fontFamily('Roboto') : 'Roboto, Arial, sans-serif';
          ctx.font = `${p.bold ? 'bold ' : ''}${p.size.toFixed(2)}px ${mapped}`;
          ctx.fillStyle = p.color;
          ctx.textAlign = p.anchor === 'middle' ? 'center' : p.anchor === 'end' ? 'right' : 'left';
          ctx.fillText(p.text, p.x, p.y);
          ctx.textAlign = 'left';
        }
      }
      break;
    }
  }
  ctx.restore();
}

export function drawSlide(ctx: Ctx2D, doc: Presentation, slide: Slide, opts: RenderOptions) {
  const layout = doc.layouts.find((l) => l.id === slide.layoutId) ?? doc.layouts[0];
  const master = doc.masters.find((m) => m.id === layout?.masterId) ?? doc.masters[0];
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, doc.size.w, doc.size.h);
  ctx.clip();
  drawBackground(ctx, slide.background ?? layout?.background ?? master.background, doc, opts);
  const decor = [...master.elements, ...(layout?.elements ?? [])].filter((e) => !e.placeholder);
  for (const e of decor) drawElement(ctx, e, doc, opts);
  for (const e of slide.elements) {
    if (e.placeholder && e.type === 'shape' && e.text.paragraphs.every((p) => !paraText(p))) continue;
    drawElement(ctx, e, doc, opts);
  }
  ctx.restore();
}

/** Load every image asset the slides use (browser only). */
export async function loadImages(doc: Presentation, slides: Slide[]): Promise<Map<string, CanvasImageSource>> {
  const ids = new Set<string>();
  const add = (els: SlideElement[]) => els.forEach((e) => e.type === 'image' && ids.add(e.assetId));
  for (const s of slides) {
    add(s.elements);
    if (s.background?.image) ids.add(s.background.image);
  }
  doc.layouts.forEach((l) => {
    add(l.elements);
    if (l.background?.image) ids.add(l.background.image);
  });
  doc.masters.forEach((m) => {
    add(m.elements);
    if (m.background.image) ids.add(m.background.image);
  });
  const out = new Map<string, CanvasImageSource>();
  await Promise.all(
    [...ids].map(
      (id) =>
        new Promise<void>((resolve) => {
          const a = doc.assets[id];
          if (!a) return resolve();
          const img = new Image();
          img.onload = () => {
            out.set(id, img);
            resolve();
          };
          img.onerror = () => resolve();
          img.src = isEmbeddedRaster(a.data) ? a.data : '';
        }),
    ),
  );
  return out;
}

/** Render a slide to a PNG data URL. */
export async function slideToPng(doc: Presentation, slide: Slide, width = doc.size.w): Promise<string> {
  const scale = width / doc.size.w;
  const c = document.createElement('canvas');
  c.width = Math.round(doc.size.w * scale);
  c.height = Math.round(doc.size.h * scale);
  const ctx = c.getContext('2d')!;
  ctx.scale(scale, scale);
  drawSlide(ctx, doc, slide, { images: await loadImages(doc, [slide]) });
  return c.toDataURL('image/png');
}

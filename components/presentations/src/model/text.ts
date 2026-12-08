import type { Paragraph, Run, RunStyle, TextBody, Theme } from './types';
import { cssFontFamily, escapeHtml, resolveColor, resolveFont } from './util';

/** A caret position: paragraph index and character offset within it. */
export interface TextPos { p: number; o: number }
export interface TextRange { start: TextPos; end: TextPos }

/** Soft line break inside a paragraph (as in PPTX <a:br/>). */
export const SOFT_BREAK = '\u000b';

const STYLE_KEYS: (keyof RunStyle)[] = ['bold', 'italic', 'underline', 'strike', 'color', 'highlight', 'size', 'font', 'baseline', 'link'];

export function runStyle(r: RunStyle): RunStyle {
  const s: RunStyle = {};
  for (const k of STYLE_KEYS) if (r[k] !== undefined && r[k] !== null && r[k] !== false) (s as any)[k] = r[k];
  return s;
}

function sameStyle(a: RunStyle, b: RunStyle): boolean {
  return STYLE_KEYS.every((k) => (a[k] ?? false) === (b[k] ?? false));
}

export function paraText(p: Paragraph): string {
  return p.runs.map((r) => r.text).join('');
}

export function plainText(body: TextBody): string {
  return body.paragraphs.map((p) => paraText(p).replace(/\u000b/g, '\n')).join('\n');
}

export function isEmptyBody(body: TextBody): boolean {
  return body.paragraphs.every((p) => paraText(p).length === 0);
}

export function normalizeParagraph(p: Paragraph): Paragraph {
  const runs: Run[] = [];
  for (const r of p.runs) {
    const last = runs[runs.length - 1];
    if (last && sameStyle(last, r)) last.text += r.text;
    else runs.push({ ...runStyle(r), text: r.text });
  }
  const nonEmpty = runs.filter((r) => r.text.length > 0);
  return { ...p, runs: nonEmpty.length ? nonEmpty : [runs[0] ?? { text: '' }] };
}

/** Split runs so that a boundary exists at `offset`; returns the index of the first run at/after it. */
function splitAt(runs: Run[], offset: number): number {
  let pos = 0;
  for (let i = 0; i < runs.length; i++) {
    const len = runs[i].text.length;
    if (offset === pos) return i;
    if (offset < pos + len) {
      const r = runs[i];
      runs.splice(i, 1, { ...r, text: r.text.slice(0, offset - pos) }, { ...r, text: r.text.slice(offset - pos) });
      return i + 1;
    }
    pos += len;
  }
  return runs.length;
}

export function fullRange(body: TextBody): TextRange {
  const last = body.paragraphs.length - 1;
  return { start: { p: 0, o: 0 }, end: { p: last, o: paraText(body.paragraphs[last]).length } };
}

export function orderRange(r: TextRange): TextRange {
  const { start, end } = r;
  if (start.p < end.p || (start.p === end.p && start.o <= end.o)) return r;
  return { start: end, end: start };
}

export function isCollapsed(r: TextRange): boolean {
  return r.start.p === r.end.p && r.start.o === r.end.o;
}

type StylePatch = { [K in keyof RunStyle]?: RunStyle[K] | null };

function patchRun(r: Run, patch: StylePatch): Run {
  const out: any = { ...r };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === undefined || v === false) delete out[k];
    else out[k] = v;
  }
  return out;
}

/** Apply a run style patch to a range (or the whole body). Returns a new body. */
export function applyRunStyle(body: TextBody, range: TextRange | null, patch: StylePatch): TextBody {
  const r = orderRange(range ?? fullRange(body));
  const paragraphs = body.paragraphs.map((p, pi) => {
    if (pi < r.start.p || pi > r.end.p) return p;
    const runs = p.runs.map((x) => ({ ...x }));
    const len = paraText(p).length;
    const from = pi === r.start.p ? r.start.o : 0;
    const to = pi === r.end.p ? r.end.o : len;
    if (len === 0) return normalizeParagraph({ ...p, runs: runs.map((x) => patchRun(x, patch)) });
    if (from === to) return p;
    const i0 = splitAt(runs, from);
    const i1 = splitAt(runs, to);
    for (let i = i0; i < i1; i++) runs[i] = patchRun(runs[i], patch);
    return normalizeParagraph({ ...p, runs });
  });
  return { ...body, paragraphs };
}

export function applyParagraphProps(body: TextBody, range: TextRange | null, patch: Partial<Paragraph>): TextBody {
  const r = orderRange(range ?? fullRange(body));
  return {
    ...body,
    paragraphs: body.paragraphs.map((p, i) => {
      if (i < r.start.p || i > r.end.p) return p;
      const out: any = { ...p };
      for (const [k, v] of Object.entries(patch)) {
        if (v === null || v === undefined) delete out[k];
        else out[k] = v;
      }
      return out as Paragraph;
    }),
  };
}

/** Removes every run-level style (keeps text, links and paragraph props). */
export function clearFormatting(body: TextBody, range: TextRange | null): TextBody {
  return applyRunStyle(body, range, { bold: null, italic: null, underline: null, strike: null, color: null, highlight: null, size: null, font: null, baseline: null });
}

/** Style shared by every run in the range, resolved against the body defaults. */
export function commonStyle(body: TextBody, range: TextRange | null): RunStyle {
  const r = orderRange(range ?? fullRange(body));
  const styles: RunStyle[] = [];
  body.paragraphs.forEach((p, pi) => {
    if (pi < r.start.p || pi > r.end.p) return;
    let pos = 0;
    const from = pi === r.start.p ? r.start.o : 0;
    const to = pi === r.end.p ? r.end.o : Infinity;
    for (const run of p.runs) {
      const end = pos + run.text.length;
      const touches = from === to ? pos <= from && from <= end : end > from && pos < to;
      if (touches || p.runs.length === 1) styles.push({ ...body.defaults, ...runStyle(run) });
      pos = end;
    }
  });
  if (!styles.length) return { ...body.defaults };
  const out: RunStyle = {};
  for (const k of STYLE_KEYS) {
    const v = styles[0][k];
    if (styles.every((s) => (s[k] ?? false) === (v ?? false))) (out as any)[k] = v;
  }
  return out;
}

export function wordRange(body: TextBody, pos: TextPos): TextRange | null {
  const t = paraText(body.paragraphs[pos.p] ?? { runs: [] });
  const isW = (c: string | undefined) => !!c && /[\p{L}\p{N}_'-]/u.test(c);
  if (!isW(t[pos.o - 1]) || !isW(t[pos.o])) return null;
  let s = pos.o;
  let e = pos.o;
  while (s > 0 && isW(t[s - 1])) s--;
  while (e < t.length && isW(t[e])) e++;
  return { start: { p: pos.p, o: s }, end: { p: pos.p, o: e } };
}

export function bodyFromPlainText(text: string, base: TextBody): TextBody {
  const style = runStyle(base.paragraphs[0]?.runs[0] ?? {});
  const pprops = { ...base.paragraphs[0], runs: [] };
  return {
    ...base,
    paragraphs: text.split(/\r?\n/).map((line) => ({ ...pprops, runs: [{ ...style, text: line }] })),
  };
}

/* ------------------------------------------------------------------ HTML */

export interface HtmlOptions {
  theme: Theme;
  /** Grey prompt text shown when the body is empty (editor only). */
  prompt?: string;
}

export function runCss(s: RunStyle, theme: Theme, scale: number): string {
  const css: string[] = [];
  if (s.bold) css.push('font-weight:700');
  if (s.italic) css.push('font-style:italic');
  const deco = [s.underline || s.link ? 'underline' : '', s.strike ? 'line-through' : ''].filter(Boolean).join(' ');
  if (deco) css.push(`text-decoration:${deco}`);
  if (s.color) css.push(`color:${resolveColor(s.color, theme)}`);
  else if (s.link) css.push(`color:${resolveColor('theme:hlink', theme)}`);
  if (s.highlight) css.push(`background-color:${resolveColor(s.highlight, theme)}`);
  if (s.size) css.push(`font-size:${round(s.size * scale * (s.baseline ? 0.65 : 1))}pt`);
  if (s.font) css.push(`font-family:${cssFontFamily(resolveFont(s.font, theme))}`);
  if (s.baseline === 'sub' || s.baseline === 'super') css.push(`vertical-align:${s.baseline}`);
  return css.join(';');
}

const round = (n: number) => Math.round(n * 100) / 100;

function attrJson(v: unknown): string {
  return escapeHtml(JSON.stringify(v));
}

/** Render a text body to HTML. The same markup is used for display and for contenteditable editing. */
export function textBodyToHtml(body: TextBody, opts: HtmlOptions): string {
  const scale = body.fitScale ?? 1;
  const empty = isEmptyBody(body);
  return body.paragraphs
    .map((p, pi) => {
      const { runs, ...pp } = p;
      const first = { ...body.defaults, ...runStyle(runs[0] ?? {}) };
      const pcss: string[] = [];
      if (p.align && ['left', 'center', 'right', 'justify'].includes(p.align)) pcss.push(`text-align:${p.align}`);
      if (p.spaceBefore) pcss.push(`margin-top:${round(p.spaceBefore * scale)}pt`);
      if (p.spaceAfter) pcss.push(`margin-bottom:${round(p.spaceAfter * scale)}pt`);
      if (p.lineHeight) pcss.push(`line-height:${round(p.lineHeight * 1.2)}`);
      if (first.size) pcss.push(`font-size:${round(first.size * scale)}pt`);
      if (first.color) pcss.push(`color:${resolveColor(first.color, opts.theme)}`);
      pcss.push(`--lvl:${Number(p.level ?? 0)}`);
      const listAttr = p.list ? ` data-list="${escapeHtml(String(p.list))}" data-level="${Math.min(p.level ?? 0, 4)}"` : '';
      let inner = runs
        .map((r) => {
          const s = runStyle(r);
          const linkAttr = r.link ? ` data-link="${escapeHtml(r.link)}" class="fp-link"` : '';
          const parts = r.text.split(SOFT_BREAK).map((t) => escapeHtml(t));
          return `<span data-r="${attrJson(s)}" style="${escapeHtml(runCss(s, opts.theme, scale))}"${linkAttr}>${parts.join('<br>')}</span>`;
        })
        .join('');
      const text = paraText(p);
      if (empty && pi === 0 && opts.prompt) {
        inner = `<span data-r="{}" data-prompt="${escapeHtml(opts.prompt)}" class="fp-prompt"><br></span>`;
      } else if (text.length === 0) {
        inner = `<span data-r="${attrJson(runStyle(runs[0] ?? {}))}" style="${escapeHtml(runCss(runStyle(runs[0] ?? {}), opts.theme, scale))}"><br></span>`;
      } else if (text.endsWith(SOFT_BREAK)) inner += '<br>';
      return `<p data-p="${attrJson(pp)}"${listAttr} style="${escapeHtml(pcss.join(';'))}">${inner}</p>`;
    })
    .join('');
}

/* ------------------------------------------------------------- DOM parse */

interface Leaf { node: Node; len: number; br: boolean }

function isBlock(n: Node): n is HTMLElement {
  return n.nodeType === 1 && /^(P|DIV|LI|H\d)$/.test((n as HTMLElement).tagName);
}

/** Top-level paragraph nodes of an editing root (wrapping stray inline content). */
function paragraphNodes(root: HTMLElement): HTMLElement[] {
  const out: HTMLElement[] = [];
  let stray: HTMLElement | null = null;
  for (const child of Array.from(root.childNodes)) {
    if (isBlock(child)) {
      stray = null;
      out.push(child);
    } else if (child.nodeType === 3 || child.nodeType === 1) {
      if (!stray) {
        stray = document.createElement('p');
        root.insertBefore(stray, child);
        out.push(stray);
      }
      stray.appendChild(child);
    }
  }
  return out;
}

function leaves(pEl: HTMLElement): Leaf[] {
  const out: Leaf[] = [];
  const walk = (n: Node) => {
    if (n.nodeType === 3) out.push({ node: n, len: (n.nodeValue ?? '').replace(/​/g, '').length, br: false });
    else if (n.nodeType === 1) {
      const el = n as HTMLElement;
      if (el.tagName === 'BR') out.push({ node: n, len: 1, br: true });
      else if (isBlock(el) && el !== pEl) {
        el.childNodes.forEach(walk);
      } else el.childNodes.forEach(walk);
    }
  };
  pEl.childNodes.forEach(walk);
  // A trailing <br> only gives an empty line its height; it is not content.
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i].br) {
      out[i].len = 0;
      break;
    }
    if (out[i].len > 0) break;
  }
  return out;
}

function styleFor(node: Node, pEl: HTMLElement): RunStyle {
  const chain: HTMLElement[] = [];
  let n: Node | null = node.nodeType === 1 ? node : node.parentNode;
  while (n && n !== pEl && n.nodeType === 1) {
    chain.unshift(n as HTMLElement);
    n = n.parentNode;
  }
  let s: RunStyle = {};
  for (const el of chain) {
    const d = el.getAttribute('data-r');
    if (d) {
      try {
        s = { ...s, ...JSON.parse(d) };
      } catch {
        /* ignore malformed */
      }
    }
    const tag = el.tagName;
    if (tag === 'B' || tag === 'STRONG') s.bold = true;
    if (tag === 'I' || tag === 'EM') s.italic = true;
    if (tag === 'U') s.underline = true;
    if (tag === 'S' || tag === 'STRIKE') s.strike = true;
    if (tag === 'SPAN' && !d) {
      const st = el.style;
      if (st.fontWeight === 'bold' || Number(st.fontWeight) >= 600) s.bold = true;
      if (st.fontWeight === 'normal') delete s.bold;
      if (st.fontStyle === 'italic') s.italic = true;
    }
    const link = el.getAttribute('data-link');
    if (link) s.link = link;
  }
  return runStyle(s);
}

export function paragraphsFromDom(root: HTMLElement): Paragraph[] {
  const paras = paragraphNodes(root).map((pEl) => {
    let pp: Partial<Paragraph> = {};
    try {
      pp = JSON.parse(pEl.getAttribute('data-p') || '{}');
    } catch {
      pp = {};
    }
    const runs: Run[] = [];
    let lastStyle: RunStyle = {};
    for (const leaf of leaves(pEl)) {
      const style = styleFor(leaf.node, pEl);
      lastStyle = style;
      if (leaf.br) {
        if (leaf.len) runs.push({ ...style, text: SOFT_BREAK });
      } else if (leaf.len) runs.push({ ...style, text: (leaf.node.nodeValue ?? '').replace(/​/g, '') });
    }
    if (!runs.length) runs.push({ ...lastStyle, text: '' });
    return normalizeParagraph({ ...pp, runs });
  });
  return paras.length ? paras : [{ runs: [{ text: '' }] }];
}

export function domToTextPos(root: HTMLElement, node: Node, offset: number): TextPos | null {
  const ps = paragraphNodes(root);
  if (node === root) {
    const p = Math.min(offset, ps.length - 1);
    if (p < 0) return { p: 0, o: 0 };
    return offset >= ps.length ? { p, o: leaves(ps[p]).reduce((a, l) => a + l.len, 0) } : { p, o: 0 };
  }
  const pi = ps.findIndex((p) => p === node || p.contains(node));
  if (pi < 0) return null;
  const pEl = ps[pi];
  const ls = leaves(pEl);
  let pos = 0;
  if (node.nodeType === 3) {
    for (const l of ls) {
      if (l.node === node) return { p: pi, o: pos + Math.min(offset, l.len) };
      pos += l.len;
    }
    return { p: pi, o: pos };
  }
  const target = node.childNodes[offset] ?? null;
  for (const l of ls) {
    if (target && (l.node === target || target.contains(l.node))) return { p: pi, o: pos };
    pos += l.len;
  }
  if (!target) {
    // offset is past the last child of `node`: count leaves inside node
    let inside = 0;
    let before = 0;
    let seen = false;
    for (const l of ls) {
      if (node.contains(l.node)) {
        seen = true;
        inside += l.len;
      } else if (!seen) before += l.len;
    }
    return { p: pi, o: before + inside };
  }
  return { p: pi, o: pos };
}

export function textPosToDom(root: HTMLElement, pos: TextPos): { node: Node; offset: number } {
  const ps = paragraphNodes(root);
  const pEl = ps[Math.min(pos.p, ps.length - 1)];
  if (!pEl) return { node: root, offset: 0 };
  let rem = pos.o;
  const ls = leaves(pEl);
  for (const l of ls) {
    if (!l.br && rem <= l.len && l.len > 0) return { node: l.node, offset: rem };
    if (l.br && rem === 0) {
      const parent = l.node.parentNode!;
      return { node: parent, offset: Array.prototype.indexOf.call(parent.childNodes, l.node) };
    }
    rem -= l.len;
  }
  const last = ls[ls.length - 1];
  if (last && !last.br) return { node: last.node, offset: (last.node.nodeValue ?? '').length };
  if (last && last.br) {
    const parent = last.node.parentNode!;
    return { node: parent, offset: Array.prototype.indexOf.call(parent.childNodes, last.node) };
  }
  return { node: pEl, offset: pEl.childNodes.length };
}

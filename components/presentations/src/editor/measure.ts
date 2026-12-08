import type { TextBody, Theme } from '../model/types';
import { runCss, textBodyToHtml } from '../model/text';
import { cssFontFamily, escapeHtml, resolveFont } from '../model/util';

let host: HTMLDivElement | null = null;

function measurer(): HTMLDivElement {
  if (!host) {
    host = document.createElement('div');
    host.className = 'fp-slide-inner';
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'position:absolute;left:-100000px;top:0;visibility:hidden;width:auto;height:auto;transform:none;background:none;overflow:visible';
    document.body.appendChild(host);
  }
  return host;
}

/** Height (px) the text content needs at the given box width, including insets. */
export function measureTextHeight(body: TextBody, theme: Theme, boxWidth: number, scale = body.fitScale ?? 1): number {
  const h = measurer();
  const [t, r, b, l] = body.insets;
  const d = body.defaults;
  const inner = textBodyToHtml({ ...body, fitScale: scale }, { theme });
  const style = `position:relative;inset:auto;width:${Number(boxWidth)}px;padding:${[t,r,b,l].map(n => Number(n) + 'px').join(' ')};font-family:${cssFontFamily(resolveFont(d.font, theme))};${runCss({ ...d, font: undefined }, theme, scale)}`;
  h.innerHTML = `<div class="fp-text${body.wrap ? '' : ' fp-nowrap'}" style="${escapeHtml(style)}"><div class="fp-text-content">${inner}</div></div>`;
  const el = h.firstElementChild as HTMLElement;
  const height = el.getBoundingClientRect().height;
  h.innerHTML = '';
  return height;
}

/** Font scale (0.25..1) that makes the text fit the box height ('shrink' autofit). */
export function computeFitScale(body: TextBody, theme: Theme, w: number, h: number): number {
  if (measureTextHeight(body, theme, w, 1) <= h + 0.5) return 1;
  let lo = 0.25;
  let hi = 1;
  for (let i = 0; i < 7; i++) {
    const mid = (lo + hi) / 2;
    if (measureTextHeight(body, theme, w, mid) <= h + 0.5) lo = mid;
    else hi = mid;
  }
  return Math.round(lo * 1000) / 1000;
}

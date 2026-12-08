import { jsPDF } from 'jspdf';
import { safeLink } from './common';
import { pageDimensionsPt, type PageSetup } from '../../model/page';

const fontSizeLimit = 144;
const characterLimit = 160_000;
const unsupported = 'PDF download cannot reproduce some content in this document. Use File → Print and select Save as PDF.';

function font(style: CSSStyleDeclaration) {
  const family = style.fontFamily.toLowerCase();
  const face = /courier|mono|consolas/.test(family) ? 'courier' :
    /times|georgia|cambria|garamond/.test(family) || /(?:^|,)\s*serif$/.test(family) ? 'times' : 'helvetica';
  const bold = Number(style.fontWeight) >= 600 || style.fontWeight === 'bold';
  const italic = style.fontStyle === 'italic' || style.fontStyle === 'oblique';
  return { face, variant: bold && italic ? 'bolditalic' : bold ? 'bold' : italic ? 'italic' : 'normal' };
}

const rgb = (value: string) => {
  const values = value.match(/[\d.]+/g)?.map(Number);
  if (!values || values.length < 3 || (values.length === 4 && values[3] !== 1)) return undefined;
  return values.slice(0, 3) as [number, number, number];
};

/** Draws selectable text at the browser's measured line and page positions. */
export async function downloadLayout(editor: HTMLElement, page: PageSetup, title: string): Promise<Blob> {
  const stack = editor.closest('.fp-stack');
  const pages = Array.from(stack?.querySelectorAll<HTMLElement>('.fp-page') ?? []);
  if (!pages.length || pages.length > 200 || editor.textContent.length > characterLimit) throw new Error(unsupported);
  if (editor.querySelector('ul,ol,hr,pre,blockquote')) throw new Error(unsupported);
  const size = pageDimensionsPt(page);
  const orientation = size.width > size.height ? 'landscape' : 'portrait';
  const pdf = new jsPDF({ unit: 'pt', orientation, format: [size.width, size.height], compress: true });
  pdf.setProperties({ title, creator: 'FuzzyPeanut Documents' });
  const rects = pages.map(element => element.getBoundingClientRect());
  const scale = size.width / rects[0].width;
  if (!Number.isFinite(scale) || scale <= 0) throw new Error(unsupported);

  function location(rect: DOMRect) {
    const middle = rect.top + rect.height / 2;
    let first = 0, last = rects.length - 1;
    while (first <= last) {
      const index = Math.floor((first + last) / 2);
      const container = rects[index];
      if (middle < container.top) last = index - 1;
      else if (middle > container.bottom) first = index + 1;
      else return { index, x: (rect.left - container.left) * scale, y: (rect.top - container.top) * scale, w: rect.width * scale, h: rect.height * scale };
    }
    throw new Error(unsupported);
  }
  pages.forEach((element, index) => {
    if (index) pdf.addPage([size.width, size.height], orientation);
    const background = rgb(getComputedStyle(element).backgroundColor);
    if (background && background.some(component => component !== 255)) {
      pdf.setFillColor(...background);
      pdf.rect(0, 0, size.width, size.height, 'F');
    }
  });

  // Draw table cell fills and edges before text. A table row crossing a page
  // boundary must use the browser's print path until the editor can split it.
  for (const cell of editor.querySelectorAll<HTMLElement>('td,th')) {
    if (cell.parentElement?.classList.contains('fp-table-page-spacer')) continue;
    const style = getComputedStyle(cell);
    const rect = cell.getBoundingClientRect();
    const { index, x, y, w, h } = location(rect);
    if (y < -1 || y + h > size.height + 1) throw new Error(unsupported);
    pdf.setPage(index + 1);
    const background = rgb(style.backgroundColor);
    if (background) {
      pdf.setFillColor(...background);
      pdf.rect(x, y, w, h, 'F');
    }
    const border = rgb(style.borderTopColor);
    if (border && Number.parseFloat(style.borderTopWidth) > 0) {
      pdf.setDrawColor(...border);
      pdf.setLineWidth(Number.parseFloat(style.borderTopWidth) * .75);
      pdf.rect(x, y, w, h);
    }
  }

  for (const image of editor.querySelectorAll<HTMLImageElement | HTMLCanvasElement>('.fp-img')) {
    if (image instanceof HTMLImageElement) await image.decode();
    else if (!image.dataset.ready) throw new Error('An image is still loading or unavailable. Try again after all images are visible.');
    const w = image instanceof HTMLImageElement ? image.naturalWidth : image.width;
    const h = image instanceof HTMLImageElement ? image.naturalHeight : image.height;
    if (!w || !h || w * h > 16_000_000) throw new Error(unsupported);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const context = canvas.getContext('2d');
    if (!context) throw new Error(unsupported);
    context.drawImage(image, 0, 0);
    const box = location(image.getBoundingClientRect());
    if (box.y < -1 || box.y + box.h > size.height + 1) throw new Error(unsupported);
    pdf.setPage(box.index + 1);
    pdf.addImage(canvas.toDataURL('image/png'), 'PNG', box.x, box.y, box.w, box.h);
  }

  const range = document.createRange();
  for (const root of [editor, ...pages.flatMap(element => Array.from(element.querySelectorAll('.fp-hf')))]) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let current = walker.nextNode(); current; current = walker.nextNode()) {
      const text = current as Text;
      const parent = text.parentElement;
      if (!parent || parent.closest('[contenteditable=false]') && !parent.closest('.fp-hf')) continue;
      if (!text.data.trim()) continue;
      if (/[^\x09\x0a\x0d\x20-\x7e\xa0-\xff\u2013\u2014\u2018\u2019\u201c\u201d\u2022\u2026\u20ac]/u.test(text.data)) throw new Error(unsupported);
      const style = getComputedStyle(parent);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const sizePt = Number.parseFloat(style.fontSize) * .75;
      if (!Number.isFinite(sizePt) || sizePt <= 0 || sizePt > fontSizeLimit) throw new Error(unsupported);
      const { face, variant } = font(style);
      const textColor = rgb(style.color) ?? [0, 0, 0];
      const highlight = parent.closest('mark') ? rgb(getComputedStyle(parent.closest('mark')!).backgroundColor) : undefined;
      const link = parent.closest<HTMLAnchorElement>('a[href]');
      const url = link && safeLink(link.getAttribute('href') ?? '');
      const decoration: string[] = [];
      for (let el: HTMLElement | null = parent; el && el !== root; el = el.parentElement) decoration.push(getComputedStyle(el).textDecorationLine);

      function draw(start: number, end: number) {
        range.setStart(text, start);
        range.setEnd(text, end);
        const boxes = Array.from(range.getClientRects()).filter(rect => rect.width > 0.01 && rect.height > 0);
        if (boxes.length > 1 && end - start > 1) {
          const middle = Math.floor((start + end) / 2);
          draw(start, middle);
          draw(middle, end);
          return;
        }
        if (!boxes.length) return;
        const { index, x, y, w, h } = location(boxes[0]);
        if (x + w > size.width + 1 || x < -1 || y + h > size.height + 1) throw new Error(unsupported);
        pdf.setPage(index + 1);
        if (highlight) {
          pdf.setFillColor(...highlight);
          pdf.rect(x, y, w, h, 'F');
        }
        pdf.setFont(face, variant);
        pdf.setFontSize(sizePt);
        pdf.setTextColor(...textColor);
        const value = text.data.slice(start, end).replace(/\u00a0/g, ' ');
        const rendered = pdf.getTextWidth(value);
        const baseline = y + h * .8;
        if (rendered > 0) pdf.text(value, x, baseline, { horizontalScale: w / rendered });
        pdf.setDrawColor(...textColor);
        pdf.setLineWidth(.5);
        if (decoration.some(line => line.includes('underline'))) pdf.line(x, baseline + 1, x + w, baseline + 1);
        if (decoration.some(line => line.includes('line-through'))) pdf.line(x, baseline - sizePt * .3, x + w, baseline - sizePt * .3);
        if (url) pdf.link(x, y, w, h, { url });
      }
      for (const match of text.data.matchAll(/[^\t\r\n]+/g)) draw(match.index, match.index + match[0].length);
    }
  }
  return pdf.output('blob');
}

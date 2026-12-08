import { PAPER_SIZES, validateMargins, type PageSetup } from './page';

export const MAX_IMPORT_BYTES = 24 * 1024 * 1024;

export function imageSourceAllowed(source: unknown): source is string {
  return typeof source === 'string' && source.length <= 21 * 1024 * 1024 &&
    /^data:image\/(?:(?:png|jpeg|gif|webp|avif|svg\+xml);base64,[a-z0-9+/]+=*|svg\+xml;utf8,[a-z0-9%!'()*._~-]+)$/i.test(source);
}

export function colorAllowed(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 80 && /^(?:#[\da-f]{3,8}|[a-z]+|rgba?\([\d.,% /]+\)|hsla?\([\d.,% /]+\))$/i.test(value);
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid document object.');
  return value as Record<string, unknown>;
}

function fields(value: unknown, allowed: string[]) {
  const result = record(value);
  if (Object.keys(result).some(key => !allowed.includes(key))) throw new Error('Unknown document field.');
  return result;
}

export function validatePage(page: PageSetup) {
  fields(page, ['size', 'orientation', 'margins', 'color']);
  fields(page.margins, ['left', 'right', 'top', 'bottom']);
  if (!Object.hasOwn(PAPER_SIZES, page.size) || !['portrait', 'landscape'].includes(page.orientation) ||
    !colorAllowed(page.color) || validateMargins(page)) throw new Error('Invalid page setup.');
}

export function validateTree(value: unknown): void {
  let count = 0;
  let bytes = 0;
  function visit(item: unknown, depth: number, marks = false) {
    if (++count > 100_000 || depth > 48) throw new Error('Document is too complex.');
    const node = fields(item, marks ? ['type', 'attrs'] : ['type', 'attrs', 'text', 'content', 'marks']);
    if (typeof node.type !== 'string' || node.type.length > 40) throw new Error('Invalid document node.');
    if (node.text !== undefined) {
      if (typeof node.text !== 'string' || (bytes += node.text.length) > MAX_IMPORT_BYTES) throw new Error('Invalid document text.');
    }
    if (node.attrs !== undefined) {
      for (const [key, attr] of Object.entries(record(node.attrs))) {
        if (key === 'page' || key === 'headerFooter') {
          if (node.type !== 'doc') throw new Error('Unexpected page metadata.');
          fields(attr, key === 'page' ? ['size', 'orientation', 'margins', 'color'] :
            ['header','footer','firstHeader','firstFooter','differentFirstPage','startNumber','headerMargin','footerMargin']);
          if (key === 'page' && record(attr).margins !== undefined) fields(record(attr).margins, ['top','left','bottom','right']);
          if (key === 'headerFooter') {
            for (const [field, entry] of Object.entries(record(attr))) {
              if (['header','footer','firstHeader','firstFooter'].includes(field)) {
                if (Object.values(fields(entry, ['left','center','right'])).some(text => typeof text !== 'string' || text.length > 1000))
                  throw new Error('Invalid header or footer text.');
              } else if (field === 'differentFirstPage' ? typeof entry !== 'boolean' :
                typeof entry !== 'number' || !Number.isFinite(entry) || entry < 0 || entry > 100_000) {
                throw new Error('Invalid header or footer setting.');
              }
            }
          }
          continue;
        }
        if (key === 'src') {
          if (node.type !== 'image' || !imageSourceAllowed(attr) || (bytes += attr.length) > MAX_IMPORT_BYTES) throw new Error('Unsupported image source.');
          continue;
        }
        if (marks && node.type === 'reviewChange') {
          const validated = key === 'id' ? typeof attr === 'string' && /^s[a-f0-9]{16}$/.test(attr) :
            key === 'actor' ? typeof attr === 'string' && /^[a-z0-9._-]{1,64}$/i.test(attr) :
            key === 'time' ? typeof attr === 'number' && Number.isSafeInteger(attr) && attr >= 0 && attr <= 253_402_300_799_999 :
            key === 'kind' ? attr === 'insertion' || attr === 'deletion' :
            key === 'source' && (attr === null || typeof attr === 'string' && new TextEncoder().encode(attr).length <= 256);
          if (!validated) throw new Error('Invalid tracked change.');
          continue;
        }
        if (attr === null) continue;
        const valid = key === 'colwidth'
          ? Array.isArray(attr) && attr.length <= 100 && attr.every(n => Number.isFinite(n) && n > 0 && n <= 10_000)
          : typeof attr === 'number' ? Number.isFinite(attr) && Math.abs(attr) <= 10_000
          : typeof attr === 'string' ? attr.length <= 2048
          : typeof attr === 'boolean';
        if (!valid || (['color','background'].includes(key) && !colorAllowed(attr))) throw new Error('Invalid document attributes.');
      }
    }
    for (const field of ['marks','content'] as const) {
      if (node[field] === undefined) continue;
      const children = node[field];
      if (!Array.isArray(children) || children.length > 100_000) throw new Error('Invalid document structure.');
      for (const child of children) visit(child, depth + 1, field === 'marks');
    }
  }
  visit(value, 0);
}

export function inertMarkup(html: string): DocumentFragment {
  if (html.length > MAX_IMPORT_BYTES) throw new Error('Imported content is too large.');
  const template = document.createElement('template');
  template.innerHTML = html;
  for (const element of template.content.querySelectorAll('script,style,iframe,object,embed,link,base,meta,svg,math,picture,video,audio,source,form')) element.remove();
  for (const image of template.content.querySelectorAll('img')) {
    image.removeAttribute('srcset');
    if (!imageSourceAllowed(image.getAttribute('src'))) image.remove();
  }
  return template.content;
}

/** Registry of import/export formats (FormatHandler implementations). */
import type { FormatHandler } from '../adapters/interfaces';
import { deserialize, serialize } from '../model/serialize';
import { exportPptx } from './pptx/export';
import { importPptx } from './pptx/import';
import { exportOdp } from './odp/export';
import { importOdp } from './odp/import';

const fname = (title: string, ext: string) => `${(title || 'presentation').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 120)}.${ext}`;

/** Converts SVG/WebP images to PNG for formats that need it (browser only). */
async function toPng(dataUrl: string, w: number, h: number): Promise<string | null> {
  if (typeof document === 'undefined') return null;
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.min(4096, img.naturalWidth || w));
      c.height = Math.max(1, Math.min(4096, img.naturalHeight || h));
      c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
      resolve(c.toDataURL('image/png'));
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

export const FORMATS: FormatHandler[] = [
  {
    id: 'pptx',
    label: 'Microsoft PowerPoint (.pptx)',
    extensions: ['pptx'],
    mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    import: (data, name) => importPptx(data, name),
    async export(doc) {
      const { data, issues } = await exportPptx(doc, { convertImage: toPng });
      return { blob: new Blob([data as BlobPart], { type: this.mime }), filename: fname(doc.title, 'pptx'), issues };
    },
  },
  {
    id: 'odp',
    label: 'OpenDocument Presentation (.odp)',
    extensions: ['odp'],
    mime: 'application/vnd.oasis.opendocument.presentation',
    import: (data, name) => importOdp(data, name),
    async export(doc) {
      const { data, issues } = await exportOdp(doc);
      return { blob: new Blob([data as BlobPart], { type: this.mime }), filename: fname(doc.title, 'odp'), issues };
    },
  },
  {
    id: 'pdf',
    label: 'PDF document (.pdf)',
    extensions: ['pdf'],
    mime: 'application/pdf',
    async export(doc) {
      const { exportPdf } = await import('./pdf');
      const { blob, issues } = await exportPdf(doc);
      return { blob, filename: fname(doc.title, 'pdf'), issues };
    },
  },
  {
    id: 'json',
    label: 'FuzzyPeanut presentation (.fpslides.json)',
    extensions: ['json', 'fpslides'],
    mime: 'application/json',
    async import(data) {
      return { doc: deserialize(new TextDecoder().decode(data)), issues: [] };
    },
    async export(doc) {
      return { blob: new Blob([serialize(doc, true)], { type: 'application/json' }), filename: fname(doc.title, 'fpslides.json'), issues: [] };
    },
  },
];

export function formatForFile(name: string): FormatHandler | undefined {
  const lower = name.toLowerCase();
  return FORMATS.find((f) => f.extensions.some((e) => lower.endsWith('.' + e)));
}

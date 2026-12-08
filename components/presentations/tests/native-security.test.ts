import { describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import { parseXml } from '../src/io/xml';
import { openOfficeArchive } from '../src/io/archive';
import { createPresentation, textBody } from '../src/model/defaults';
import { deserialize } from '../src/model/serialize';
import { textBodyToHtml } from '../src/model/text';
import { isEmbeddedRaster } from '../src/model/util';

describe('native presentation input boundaries', () => {
  it('renders imported text and formatting as inert attributes', () => {
    const body = textBody('Heading < & "');
    body.paragraphs[0].runs[0].font = 'Open Sans';
    body.paragraphs[0].runs[0].color = 'blue" data-unexpected="1';
    const theme = createPresentation().theme;
    const markup = textBodyToHtml(body, { theme });
    expect(markup).toContain('font-family:&quot;Open Sans&quot;');
    expect(markup).toContain('Heading &lt; &amp; &quot;');
    expect(markup).not.toContain(' data-unexpected="');
  });

  it('removes external image addresses and invalid page dimensions', () => {
    const file = createPresentation();
    const imported = deserialize(JSON.stringify({
      ...file, size: { w: 'invalid', h: 0 },
      assets: { image: { id: 'image', data: 'https://example.test/example.png' } },
    }));
    expect(imported.size).toEqual(file.size);
    expect(imported.assets).toEqual({});
    expect(isEmbeddedRaster('data:image/svg+xml;base64,AAAA')).toBe(false);
  });

  it('rejects XML declarations that can expand entities and excessive nesting', () => {
    expect(() => parseXml('<!DOCTYPE slide SYSTEM "https://example.test/external"><slide/>')).toThrow('document type');
    expect(() => parseXml('<node>'.repeat(129) + '</node>'.repeat(129))).toThrow('nesting');
  });

  it('bounds the ZIP directory and rejects paths that escape their package directory', async () => {
    const archive = new JSZip();
    archive.file('ppt/slides/slide1.xml', '<slide/>');
    const valid = await archive.generateAsync({ type: 'arraybuffer' });
    expect(await (await openOfficeArchive(valid)).file('ppt/slides/slide1.xml')?.async('string')).toBe('<slide/>');
    const corrupted = valid.slice(0);
    new DataView(corrupted).setUint16(corrupted.byteLength - 12, 65535, true);
    await expect(openOfficeArchive(corrupted)).rejects.toThrow('import limits');
    archive.file('../outside.xml', '<slide/>');
    await expect(openOfficeArchive(await archive.generateAsync({ type: 'arraybuffer' }))).rejects.toThrow('import limits');
  });
});

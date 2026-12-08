import { describe, expect, it } from 'vitest';
import { DOMParser as PMDOMParser } from 'prosemirror-model';
import { schema } from '../../src/model/schema';
import { docFromJSON, docToJSON, commentIdsInDoc, commentRange } from '../../src/model/document';
import { sampleReport, longDocument } from '../../src/model/samples';
import { countText, docStats } from '../../src/model/stats';
import { documentOutline } from '../../src/model/outline';
import { pageGeometry, validateMargins, fillHeaderFooter, headerFooterFor, DEFAULT_PAGE, DEFAULT_HEADER_FOOTER } from '../../src/model/page';

describe('document model', () => {
  it('round-trips the sample report through JSON without loss', () => {
    const sample = sampleReport();
    const d = docFromJSON(sample.content);
    const again = docFromJSON(JSON.parse(JSON.stringify(docToJSON(d))));
    expect(again.eq(d)).toBe(true);
    expect(d.attrs.headerFooter.footer.right).toBe('Page {page} of {pages}');
  });

  it('contains every major node type in the sample', () => {
    const d = docFromJSON(sampleReport().content);
    const types = new Set<string>();
    d.descendants((n) => void types.add(n.type.name));
    for (const t of ['paragraph', 'bullet_list', 'ordered_list', 'list_item', 'table', 'table_cell', 'image', 'page_break', 'horizontal_rule'])
      expect(types).toContain(t);
  });

  it('fills in missing page setup and header/footer attributes', () => {
    const d = docFromJSON({ type: 'doc', attrs: { page: { size: 'a4' } }, content: [] } as never);
    expect(d.attrs.page.size).toBe('a4');
    expect(d.attrs.page.margins).toEqual(DEFAULT_PAGE.margins);
    expect(d.attrs.headerFooter.firstHeader).toEqual({ left: '', center: '', right: '' });
    expect(d.childCount).toBe(1);
  });

  it('rejects invalid content', () => {
    expect(() => docFromJSON({ type: 'nope' })).toThrow();
    expect(() => docFromJSON({ type: 'doc', content: [{ type: 'list_item', content: [] }] })).toThrow();
  });

  it('finds comment anchors', () => {
    const d = docFromJSON(sampleReport().content);
    expect(commentIdsInDoc(d)).toEqual(['c-sample-1']);
    const r = commentRange(d, 'c-sample-1')!;
    expect(d.textBetween(r.from, r.to)).toBe('open decisions');
  });

  it('parses pasted HTML: headings, styles, lists, tables, and drops script links', () => {
    const html = `<h2 style="text-align:center">Heading</h2>
      <p style="margin-left:36pt;line-height:1.5"><b style="font-weight:normal" id="docs-internal-guid-x"><span style="font-weight:700;font-size:14pt;color:#ff0000">Bold red</span> <a href="javascript:alert(1)">bad</a> <a href="https://ok.example">ok</a></b></p>
      <ul><li><p>One</p></li><li><p>Two</p></li></ul>
      <table><tr><td style="background-color:#eeeeee">A</td><td>B</td></tr></table>`;
    const dom = new window.DOMParser().parseFromString(html, 'text/html');
    const d = PMDOMParser.fromSchema(schema).parse(dom.body);
    const h = d.child(0);
    expect(h.attrs.style).toBe('h2');
    expect(h.attrs.align).toBe('center');
    const para = d.child(1);
    expect(para.attrs.indent).toBe(36);
    expect(para.attrs.lineHeight).toBe(1.5);
    const first = para.firstChild!;
    expect(first.marks.map((m) => m.type.name).sort()).toEqual(['bold', 'color', 'fontSize']);
    const links: string[] = [];
    para.descendants((n) => {
      const l = n.marks.find((m) => m.type.name === 'link');
      if (l) links.push(l.attrs.href);
    });
    expect(links).toEqual(['https://ok.example']);
    expect(d.child(2).type.name).toBe('bullet_list');
    const table = d.child(3);
    expect(table.type.name).toBe('table');
    expect(table.firstChild!.firstChild!.attrs.background).toBeTruthy();
  });
});

describe('statistics and outline', () => {
  it('counts words and characters', () => {
    expect(countText('Hello, world! It’s 2026.')).toEqual({ words: 4, characters: 24, charactersNoSpaces: 21 });
    expect(countText('')).toEqual({ words: 0, characters: 0, charactersNoSpaces: 0 });
    expect(countText('e-mail state-of-the-art')).toMatchObject({ words: 2 });
  });

  it('counts a document', () => {
    const d = docFromJSON(longDocument(10));
    expect(docStats(d).words).toBeGreaterThan(300);
  });

  it('builds an outline of title and headings', () => {
    const d = docFromJSON(sampleReport().content);
    const o = documentOutline(d);
    expect(o[0]).toMatchObject({ level: 0, text: 'Quarterly Operations Review' });
    expect(o.map((e) => e.text)).toContain('Regional breakdown');
    expect(o.find((e) => e.text === 'Regional breakdown')!.level).toBe(2);
  });
});

describe('page setup', () => {
  it('computes geometry in CSS pixels', () => {
    const g = pageGeometry(DEFAULT_PAGE);
    expect(g.width).toBeCloseTo(816);
    expect(g.height).toBeCloseTo(1056);
    expect(g.contentWidth).toBeCloseTo(624);
    const land = pageGeometry({ ...DEFAULT_PAGE, orientation: 'landscape' });
    expect(land.width).toBeCloseTo(1056);
  });

  it('validates margins', () => {
    expect(validateMargins(DEFAULT_PAGE)).toBeNull();
    expect(validateMargins({ ...DEFAULT_PAGE, margins: { ...DEFAULT_PAGE.margins, left: 300, right: 300 } })).toMatch(/left and right/i);
    expect(validateMargins({ ...DEFAULT_PAGE, margins: { ...DEFAULT_PAGE.margins, top: -1 } })).toMatch(/zero or more/);
  });

  it('fills header/footer tokens and honours a different first page', () => {
    expect(fillHeaderFooter('Page {page} of {pages} – {title}', { page: 2, pages: 5, title: 'T', date: 'D' })).toBe('Page 2 of 5 – T');
    const hf = { ...DEFAULT_HEADER_FOOTER, header: { left: 'Every', center: '', right: '' }, differentFirstPage: true, firstHeader: { left: 'First', center: '', right: '' } };
    expect(headerFooterFor(hf, 0, 'header').left).toBe('First');
    expect(headerFooterFor(hf, 1, 'header').left).toBe('Every');
  });
});

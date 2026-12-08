/**
 * Representative sample documents used for first-run content, demos and tests.
 * Images are generated SVG data URLs (simple original shapes, no external assets).
 */
import type { CommentThread, DocContentJSON } from './document';
import { DEFAULT_HEADER_FOOTER, DEFAULT_PAGE } from './page';

type J = Record<string, unknown>;

const t = (text: string, ...marks: (string | J)[]): J => ({
  type: 'text',
  text,
  ...(marks.length ? { marks: marks.map((m) => (typeof m === 'string' ? { type: m } : m)) } : {}),
});
const p = (content: (J | string)[] = [], attrs: J = {}): J => ({
  type: 'paragraph',
  attrs,
  content: content.map((c) => (typeof c === 'string' ? t(c) : c)),
});
const h = (level: 1 | 2 | 3, text: string): J => p([text], { style: `h${level}` });
const li = (...content: J[]): J => ({ type: 'list_item', content });
const ul = (...items: J[]): J => ({ type: 'bullet_list', content: items });
const ol = (...items: J[]): J => ({ type: 'ordered_list', content: items });
const cell = (text: string | J[], attrs: J = {}, header = false): J => ({
  type: header ? 'table_header' : 'table_cell',
  attrs,
  content: [typeof text === 'string' ? p(text ? [text] : []) : p(text)],
});
const row = (...cells: J[]): J => ({ type: 'table_row', content: cells });

export function chartSvg(): string {
  const bars = [42, 64, 51, 78, 90, 70];
  const w = 480;
  const hgt = 240;
  const bw = 52;
  const rects = bars
    .map((v, i) => {
      const x = 40 + i * (bw + 20);
      const bh = (v / 100) * 180;
      return `<rect x="${x}" y="${210 - bh}" width="${bw}" height="${bh}" rx="4" fill="${i === 4 ? '#2f6fde' : '#9db8ec'}"/><text x="${x + bw / 2}" y="228" font-size="12" text-anchor="middle" fill="#555" font-family="Arial">Q${(i % 4) + 1}</text>`;
    })
    .join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${hgt}" viewBox="0 0 ${w} ${hgt}"><rect width="${w}" height="${hgt}" fill="#f7f9fc"/><line x1="30" y1="210" x2="${w - 20}" y2="210" stroke="#bbb"/>${rects}</svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

export function badgeSvg(color = '#e8a33d'): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160" viewBox="0 0 160 160"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${color}"/><stop offset="1" stop-color="#c0392b"/></linearGradient></defs><circle cx="80" cy="80" r="76" fill="url(#g)"/><circle cx="80" cy="80" r="52" fill="none" stroke="#fff" stroke-width="6" opacity=".8"/><path d="M58 82l15 15 30-34" fill="none" stroke="#fff" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

const LOREM = [
  'Teams adopted the shared workspace gradually, starting with meeting notes and moving on to proposals once templates were in place. Adoption was fastest where a single owner curated the folder structure and pruned stale drafts every month.',
  'Most of the friction came from formatting rather than writing. People pasted content from older tools, which carried odd spacing, mismatched fonts and hard-coded colours. A one-click “clear formatting” and consistent paragraph styles removed most of those complaints.',
  'Review cycles shortened once comments were anchored to the exact sentence under discussion. Reviewers resolved threads instead of rewriting whole sections, and authors could see at a glance which questions were still open.',
  'Printing still matters for contracts, board packs and anything signed by hand. The page layout therefore has to be predictable: what appears on page three on screen must be on page three on paper, with the same headers, footers and page numbers.',
];

/** A multi-page report exercising most features. */
export function sampleReport(): { title: string; content: DocContentJSON; comments: CommentThread[] } {
  const now = Date.now();
  const content: J[] = [
    p(['Quarterly Operations Review'], { style: 'title' }),
    p(['Prepared for the steering group · Draft for comment'], { style: 'subtitle' }),
    h(1, 'Summary'),
    p([
      'This report reviews the last quarter of the ',
      t('Documents', 'bold'),
      ' rollout. It covers adoption, support load and the ',
      t('open decisions', 'italic', { type: 'comment', attrs: { id: 'c-sample-1' } }),
      ' that need a steering-group view. Figures are rounded; full data is available in the ',
      t('shared data room', { type: 'link', attrs: { href: 'https://example.com/data-room' } }),
      '.',
    ]),
    ul(
      li(p([t('Adoption: ', 'bold'), 'weekly active editors grew by ', t('38%', { type: 'color', attrs: { color: '#1e7d32' } }), '.'])),
      li(p([t('Support: ', 'bold'), 'tickets per 100 users fell from 4.1 to 2.6.']), ul(li(p(['Most remaining tickets concern printing and page setup.'])), li(p(['Import of legacy files is the second largest category.'])))),
      li(p([t('Cost: ', 'bold'), 'self-hosting stayed within budget; no per-seat licences were required.'])),
    ),
    h(1, 'Adoption'),
    p([LOREM[0]], { align: 'justify' }),
    p(
      [
        { type: 'image', attrs: { src: badgeSvg(), alt: 'Milestone badge', width: 96, height: 96, wrap: 'right' } },
        LOREM[1],
        ' ',
        LOREM[2],
      ],
      { align: 'justify' },
    ),
    h(2, 'Usage by quarter'),
    p([{ type: 'image', attrs: { src: chartSvg(), alt: 'Bar chart of usage by quarter', width: 480, height: 240, wrap: 'block' } }], { align: 'center' }),
    p([t('Figure 1. ', 'bold'), t('Weekly active editors, indexed to the first quarter.', 'italic')], { align: 'center', style: 'normal' }),
    h(2, 'Regional breakdown'),
    {
      type: 'table',
      content: [
        row(cell('Region', { background: '#dfe7f5' }, false), cell('Editors', { background: '#dfe7f5' }), cell('Change', { background: '#dfe7f5' }), cell('Notes', { background: '#dfe7f5' })),
        row(cell('North'), cell('1,240'), cell('+41%'), cell('Pilot region; strongest adoption.')),
        row(cell('South'), cell('980'), cell('+29%'), cell('Training completed late in the quarter.')),
        row(cell('East'), cell('1,105'), cell('+44%'), cell([t('Merged two departments.'), t(' See appendix.', 'italic')])),
        row(cell('West'), cell('760'), cell('+22%'), cell('Legacy tool retired in month three.')),
        row({ type: 'table_cell', attrs: { colspan: 2, background: '#f3f3f3' }, content: [p([t('Total', 'bold')])] }, cell([t('+35%', 'bold')], { background: '#f3f3f3' }), cell('', { background: '#f3f3f3' })),
      ],
    },
    p([]),
    h(1, 'Support and quality'),
    p([LOREM[3]]),
    ol(
      li(p(['Publish page-setup defaults for each department.'])),
      li(p(['Run two short sessions on comments and version history.']), ol(li(p(['Record both sessions.'])), li(p(['Share the recordings in the knowledge base.'])))),
      li(p(['Retire the remaining legacy templates.'])),
    ),
    p([t('Action tracker', 'bold')]),
    { type: 'bullet_list', attrs: { listStyle: 'check' }, content: [
      { type: 'list_item', attrs: { checked: true }, content: [p(['Agree retention policy for old drafts'])] },
      { type: 'list_item', attrs: { checked: false }, content: [p(['Confirm printing defaults with facilities'])] },
      { type: 'list_item', attrs: { checked: false }, content: [p(['Schedule the next review'])] },
    ] },
    ...LOREM.map((text, i) => p([text], { firstIndent: i % 2 ? 0 : 36, lineHeight: 1.5 })),
    { type: 'page_break' },
    h(1, 'Appendix A: Definitions'),
    p([t('Active editor', 'bold'), ' — a person who changed at least one document in a given week.']),
    p([t('Ticket', 'bold'), ' — a support request logged through the service desk, excluding duplicates.']),
    { type: 'horizontal_rule' },
    p([t('Note: ', 'italic'), t('Superscript', 'superscript'), ' and ', t('subscript', 'subscript'), ' text, ', t('struck-through', 'strike'), ' text, ', t('underlined', 'underline'), ' text and ', t('highlighted', { type: 'highlight', attrs: { color: '#fff3a3' } }), ' text are all supported.']),
    p([t('Monospace sample: ', 'bold'), t('const total = 1240 + 980;', { type: 'fontFamily', attrs: { family: 'Courier New' } })]),
    p([t('Large text', { type: 'fontSize', attrs: { size: 18 } }), ' and ', t('small text', { type: 'fontSize', attrs: { size: 8 } }), '.']),
  ];
  return {
    title: 'Quarterly Operations Review',
    content: {
      type: 'doc',
      attrs: {
        page: DEFAULT_PAGE,
        headerFooter: {
          ...DEFAULT_HEADER_FOOTER,
          header: { left: '{title}', center: '', right: 'Draft' },
          footer: { left: '', center: '', right: 'Page {page} of {pages}' },
          differentFirstPage: true,
          firstHeader: { left: '', center: '', right: '' },
          firstFooter: { left: 'Internal', center: '', right: '{date}' },
        },
      },
      content,
    },
    comments: [
      {
        id: 'c-sample-1',
        quote: 'open decisions',
        authorId: 'reviewer',
        authorName: 'Sam Reviewer',
        body: 'Can we list these decisions explicitly in the summary?',
        createdAt: now - 3600_000,
        resolved: false,
        replies: [{ id: 'r-sample-1', authorId: 'local-user', authorName: 'You', body: 'Yes — adding a short list before the next draft.', createdAt: now - 1800_000 }],
      },
    ],
  };
}

/** A long document for pagination tests: `paragraphs` paragraphs of text. */
export function longDocument(paragraphs = 60): DocContentJSON {
  const content: J[] = [p(['Long document'], { style: 'title' })];
  for (let i = 0; i < paragraphs; i++) {
    if (i % 10 === 0) content.push(h(1, `Section ${i / 10 + 1}`));
    content.push(p([`${i + 1}. ${LOREM[i % LOREM.length]}`]));
  }
  return { type: 'doc', attrs: { page: DEFAULT_PAGE, headerFooter: { ...DEFAULT_HEADER_FOOTER, footer: { left: '', center: '{page}', right: '' } } }, content };
}

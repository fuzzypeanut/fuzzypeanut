/** Representative example presentations (all content is original sample material). */
import type { Asset, Layout, Presentation, ShapeElement, Slide, SlideElement, TextBody } from '../model/types';
import {
  createChart, createImage, createLine, createPresentation, createShape, createTable, createTextBox, paragraph, slideFromLayout, textBody,
} from '../model/defaults';
import { THEMES } from '../model/themes';
import { uid } from '../model/util';
import { connectionSite, lineFromEnds } from '../model/geometry';

/** 2×2 PNG used when no canvas is available (tests). */
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGOQqzgBRAwQCgAjrgV5XtGN4QAAAABJRU5ErkJggg==';

const PALETTES = [
  ['#0b3d91', '#3a7bd5', '#f7b733', '#fc4a1a'],
  ['#134e5e', '#71b280', '#f4d03f', '#16a085'],
  ['#42275a', '#734b6d', '#f8b195', '#c06c84'],
  ['#1d2b64', '#f8cdda', '#ff7e5f', '#feb47b'],
  ['#0f2027', '#2c5364', '#a8e063', '#56ab2f'],
  ['#3e5151', '#decba4', '#e96443', '#904e95'],
];

/** Procedural landscape artwork rendered to PNG (browser) so exports embed real bitmaps. */
export function makeArtwork(seed: number, w = 640, h = 400): Asset {
  const id = uid('asset');
  if (typeof document === 'undefined') return { id, mime: 'image/png', data: TINY_PNG, w: 2, h: 2, name: `artwork-${seed}.png` };
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d')!;
  const p = PALETTES[seed % PALETTES.length];
  let s = seed * 9301 + 49297;
  const rnd = () => ((s = (s * 9301 + 49297) % 233280) / 233280);
  const sky = g.createLinearGradient(0, 0, 0, h);
  sky.addColorStop(0, p[0]);
  sky.addColorStop(1, p[1]);
  g.fillStyle = sky;
  g.fillRect(0, 0, w, h);
  g.fillStyle = p[2];
  g.beginPath();
  g.arc(w * (0.2 + rnd() * 0.6), h * (0.2 + rnd() * 0.2), h * 0.12, 0, Math.PI * 2);
  g.fill();
  for (let layer = 0; layer < 3; layer++) {
    g.fillStyle = layer === 2 ? p[3] : `rgba(0,0,0,${0.18 + layer * 0.12})`;
    g.beginPath();
    g.moveTo(0, h);
    const base = h * (0.55 + layer * 0.13);
    for (let x = 0; x <= w; x += w / 8) g.lineTo(x, base - rnd() * h * 0.22);
    g.lineTo(w, h);
    g.closePath();
    g.fill();
  }
  return { id, mime: 'image/png', data: c.toDataURL('image/png'), w, h, name: `artwork-${seed}.png` };
}

function text(el: ShapeElement, lines: string[] | string, list?: 'bullet' | 'number'): ShapeElement {
  const arr = Array.isArray(lines) ? lines : [lines];
  const first = el.text.paragraphs[0] ?? paragraph('');
  el.text = {
    ...el.text,
    paragraphs: arr.map((l) => {
      const level = (l.match(/^\s+/)?.[0].length ?? 0) / 2;
      return { ...first, runs: [{ text: l.trim() }], ...(list ? { list, level } : {}), ...(level ? { level } : {}) };
    }),
  };
  return el;
}

function fill(slide: Slide, kind: 'title' | 'subtitle' | 'body', value: string[] | string, nth = 0, list?: 'bullet' | 'number') {
  const el = slide.elements.filter((e) => e.placeholder === kind)[nth] as ShapeElement | undefined;
  if (el) text(el, value, kind === 'body' ? list ?? 'bullet' : undefined);
  return el;
}

function newSlide(doc: Presentation, layoutName: string): Slide {
  const layout = doc.layouts.find((l) => l.name === layoutName) ?? doc.layouts[0];
  const s = slideFromLayout(layout);
  doc.slides.push(s);
  return s;
}

function connect(a: SlideElement, sa: number, b: SlideElement, sb: number, elbow = false) {
  const p1 = connectionSite(a, sa);
  const p2 = connectionSite(b, sb);
  return createLine(p1.x, p1.y, p2.x, p2.y, {
    ...lineFromEnds(p1, p2),
    endArrow: 'triangle',
    stroke: { color: 'theme:dk2', width: 2, dash: 'solid' },
    connector: { kind: elbow ? 'elbow' : 'straight', start: { elementId: a.id, site: sa }, end: { elementId: b.id, site: sb } },
  });
}

function richBody(): TextBody {
  return textBody([
    { runs: [{ text: 'Revenue grew ' }, { text: '18%', bold: true, color: 'theme:accent3' }, { text: ' year over year.' }], list: 'bullet' },
    { runs: [{ text: 'Churn fell to ' }, { text: '2.1%', bold: true }, { text: ', our ' }, { text: 'lowest', italic: true, underline: true }, { text: ' ever.' }], list: 'bullet' },
    { runs: [{ text: 'Three new regions launched' }], list: 'bullet' },
    { runs: [{ text: 'Nordics and Benelux' }], list: 'bullet', level: 1 },
    { runs: [{ text: 'Southeast Asia (pilot)' }], list: 'bullet', level: 1 },
    { runs: [{ text: 'Read the full report at ' }, { text: 'example.org/report', link: 'https://example.org/report' }], list: 'bullet' },
  ], { defaults: { size: 20, color: 'theme:dk1', font: 'theme:body' }, autofit: 'shrink' });
}

/* ---------------------------------------------------------------- decks */

export function businessDeck(): Presentation {
  const doc = createPresentation({ title: 'Quarterly business review', theme: THEMES[0] });
  doc.slides = [];
  const s1 = newSlide(doc, 'Title slide');
  fill(s1, 'title', 'Quarterly Business Review');
  fill(s1, 'subtitle', 'Q3 results and Q4 plan · Operations team');
  s1.notes = 'Welcome everyone. This review covers Q3 results, customer metrics and the Q4 plan.\nKeep the intro under two minutes.';
  s1.transition = { type: 'fade', duration: 600 };

  const s2 = newSlide(doc, 'Title and body');
  fill(s2, 'title', 'Highlights');
  const body = s2.elements.find((e) => e.placeholder === 'body') as ShapeElement;
  body.text = { ...richBody(), insets: body.text.insets, vAlign: 'top' };
  s2.notes = 'Pause on the churn number — it is the headline for the board.';
  s2.transition = { type: 'slide', duration: 500 };
  s2.animations = body ? [{ id: uid('anim'), elementId: body.id, effect: 'fade', trigger: 'click', duration: 500, delay: 0 }] : [];

  const s3 = newSlide(doc, 'Title and two columns');
  fill(s3, 'title', 'What worked, what did not');
  fill(s3, 'body', ['Self-serve onboarding', 'Annual plans', 'Partner referrals'], 0);
  fill(s3, 'body', ['Paid social campaigns', 'Long sales cycles in enterprise', 'Support backlog in August'], 1);
  s3.notes = 'Left column: keep doing. Right column: fix in Q4.';
  s3.transition = { type: 'push', duration: 600 };

  const s4 = newSlide(doc, 'Big number');
  fill(s4, 'title', '42,800');
  fill(s4, 'body', 'active customers at the end of Q3', 0);
  (s4.elements.find((e) => e.placeholder === 'body') as ShapeElement).text.paragraphs.forEach((p) => (p.list = null));
  s4.transition = { type: 'zoom', duration: 700 };

  const s5 = newSlide(doc, 'Title only');
  fill(s5, 'title', 'Q4 plan');
  const steps = ['Discover', 'Pilot', 'Launch', 'Scale'];
  const boxes = steps.map((t, i) => {
    const b = createShape('chevron', 60 + i * 215, 220, 200, 90);
    b.fill = `theme:accent${i + 1}`;
    b.text.paragraphs = [paragraph(t, { bold: true }, { align: 'center' })];
    return b;
  });
  s5.elements.push(...boxes);
  s5.animations = boxes.map((b, i) => ({ id: uid('anim'), elementId: b.id, effect: 'flyIn', trigger: i === 0 ? 'click' : 'after', duration: 400, delay: 0, direction: 'left' }));
  s5.notes = 'Each phase is roughly three weeks. Click to reveal the phases one after another.';
  s5.transition = { type: 'wipe', duration: 600 };

  const s6 = newSlide(doc, 'Main point');
  fill(s6, 'title', 'Questions?');
  s6.notes = 'Open the floor. Backup slides follow (hidden).';
  s6.transition = { type: 'fade', duration: 800 };

  const s7 = newSlide(doc, 'Title and body');
  fill(s7, 'title', 'Backup: methodology');
  fill(s7, 'body', ['Cohorts are grouped by signup month', 'Churn excludes downgrades', 'Revenue is recognised monthly']);
  s7.hidden = true;
  s7.notes = 'Hidden backup slide; only show if asked.';
  return doc;
}

export function chartsDeck(): Presentation {
  const doc = createPresentation({ title: 'Charts and tables', theme: THEMES[3] });
  doc.slides = [];
  const s1 = newSlide(doc, 'Title slide');
  fill(s1, 'title', 'Charts and tables');
  fill(s1, 'subtitle', 'Editable data, native PPTX charts');
  const kinds = [['column', 'Revenue by quarter'], ['bar', 'Tickets by channel'], ['line', 'Weekly active users'], ['pie', 'Market share']] as const;
  for (const [kind, title] of kinds) {
    const s = newSlide(doc, 'Title only');
    fill(s, 'title', title);
    const ch = createChart(120, 120, 720, 380, kind);
    ch.title = '';
    if (kind === 'bar') {
      ch.categories = ['Email', 'Chat', 'Phone', 'Forum'];
      ch.series = [{ name: '2024', color: 'theme:accent1', values: [320, 410, 150, 90] }, { name: '2025', color: 'theme:accent2', values: [280, 520, 120, 140] }];
    }
    if (kind === 'line') {
      ch.categories = ['W1', 'W2', 'W3', 'W4', 'W5', 'W6', 'W7', 'W8'];
      ch.series = [{ name: 'Web', color: 'theme:accent1', values: [1200, 1350, 1300, 1500, 1620, 1580, 1710, 1840] }, { name: 'Mobile', color: 'theme:accent2', values: [800, 870, 990, 1010, 1150, 1240, 1300, 1420] }];
    }
    if (kind === 'pie') {
      ch.categories = ['Us', 'Competitor A', 'Competitor B', 'Others'];
      ch.series = [{ name: 'Share', color: 'theme:accent1', values: [38, 27, 21, 14] }];
      ch.dataLabels = true;
    }
    s.elements.push(ch);
    s.notes = `Chart: ${title}. Double-click the chart (or use Format options) to edit its data.`;
  }
  const t = newSlide(doc, 'Title only');
  fill(t, 'title', 'Regional summary');
  t.elements.push(createTable(80, 130, 5, 4, 800, [
    ['Region', 'Revenue', 'Growth', 'Customers'],
    ['North', '$4.2M', '+12%', '11,240'],
    ['South', '$3.1M', '+18%', '9,870'],
    ['East', '$2.7M', '+9%', '8,015'],
    ['West', '$5.0M', '+21%', '13,675'],
  ]));
  return doc;
}

export function imageDeck(): Presentation {
  const doc = createPresentation({ title: 'Image gallery', theme: THEMES[1] });
  doc.slides = [];
  const add = (seed: number, w?: number, h?: number) => {
    const a = makeArtwork(seed, w, h);
    doc.assets[a.id] = a;
    return a;
  };
  const cover = add(1, 960, 540);
  const s1 = newSlide(doc, 'Title slide');
  s1.background = { color: '#000000', image: cover.id, fit: 'cover' };
  fill(s1, 'title', 'Field notes');
  fill(s1, 'subtitle', 'An image-heavy deck');
  for (let page = 0; page < 3; page++) {
    const s = newSlide(doc, 'Title only');
    fill(s, 'title', `Gallery ${page + 1}`);
    for (let i = 0; i < 6; i++) {
      const a = add(page * 6 + i + 2, 480, 300);
      const img = createImage(a.id, 50 + (i % 3) * 290, 120 + Math.floor(i / 3) * 200, 270, 169);
      if (i === 4) img.crop = { l: 0.2, t: 0.1, r: 0.1, b: 0.15 };
      if (i === 2) img.stroke = { color: '#ffffff', width: 4, dash: 'solid' };
      s.elements.push(img);
    }
    s.transition = { type: 'fade', duration: 500 };
  }
  const s5 = newSlide(doc, 'Blank');
  const hero = add(30, 960, 540);
  const big = createImage(hero.id, 0, 0, 960, 540);
  const caption = createShape('rect', 0, 430, 960, 110);
  caption.fill = '#000000';
  caption.opacity = 0.6;
  caption.text.paragraphs = [paragraph('Full-bleed photo with a translucent caption band', { size: 24 }, { align: 'center' })];
  s5.elements.push(big, caption);
  s5.animations = [{ id: uid('anim'), elementId: caption.id, effect: 'wipe', trigger: 'click', duration: 600, delay: 0, direction: 'left' }];
  return doc;
}

export function arrangementDeck(): Presentation {
  const doc = createPresentation({ title: 'Complex arrangements', theme: THEMES[2] });
  doc.slides = [];
  const s1 = newSlide(doc, 'Title only');
  fill(s1, 'title', 'Process map');
  const a = createShape('roundRect', 60, 160, 180, 80);
  const b = createShape('diamond', 330, 140, 160, 120);
  const c = createShape('roundRect', 590, 100, 180, 80);
  const d = createShape('roundRect', 590, 260, 180, 80);
  const e = createShape('ellipse', 760, 420, 140, 80);
  [a, b, c, d, e].forEach((x, i) => {
    x.fill = `theme:accent${(i % 5) + 1}`;
    x.text.paragraphs = [paragraph(['Request', 'Approved?', 'Fulfil', 'Return', 'Done'][i], { bold: true }, { align: 'center' })];
  });
  s1.elements.push(a, b, c, d, e, connect(a, 1, b, 3), connect(b, 0, c, 3, true), connect(b, 2, d, 3, true), connect(c, 1, e, 0, true), connect(d, 1, e, 0, true));
  s1.notes = 'Connectors stay attached: drag any box and the arrows follow.';

  const s2 = newSlide(doc, 'Blank');
  let n = 0;
  for (let r = 0; r < 6; r++) {
    for (let col = 0; col < 10; col++) {
      const kinds = ['rect', 'ellipse', 'triangle', 'hexagon', 'star5', 'diamond', 'heart', 'plus'] as const;
      const sh = createShape(kinds[n % kinds.length], 30 + col * 92, 20 + r * 86, 70, 70);
      sh.fill = `theme:accent${(n % 6) + 1}`;
      sh.rotation = (n * 17) % 360;
      sh.opacity = 0.55 + ((n * 7) % 45) / 100;
      s2.elements.push(sh);
      n++;
    }
  }
  s2.notes = '60 rotated, semi-transparent shapes — a stress test for selection and snapping.';

  const s3 = newSlide(doc, 'Title only');
  fill(s3, 'title', 'Grouped logo lock-up');
  const g = uid('grp');
  const ring = createShape('ellipse', 340, 170, 160, 160);
  ring.fill = null;
  ring.stroke = { color: 'theme:accent1', width: 10, dash: 'solid' };
  const dot = createShape('ellipse', 395, 225, 50, 50);
  dot.fill = 'theme:accent2';
  const word = createTextBox(520, 210, 260, 80, 'Orbit');
  word.text.paragraphs = [paragraph('Orbit', { size: 48, bold: true, color: 'theme:dk1' })];
  [ring, dot, word].forEach((x) => (x.groupId = g));
  const arrow = createLine(120, 420, 840, 420, { endArrow: 'triangle', startArrow: 'oval', stroke: { color: 'theme:dk2', width: 3, dash: 'dash' } });
  s3.elements.push(ring, dot, word, arrow);
  s3.notes = 'The three logo parts are grouped; click once to select the whole group.';
  return doc;
}

export function mastersDeck(): Presentation {
  const doc = createPresentation({ title: 'Masters and themes', theme: THEMES[4] });
  const master = doc.masters[0];
  master.background = { color: 'theme:lt1' };
  const band = createShape('rect', 0, 0, 960, 12);
  band.fill = 'theme:accent1';
  const footer = createTextBox(40, 505, 600, 28, 'Company confidential');
  footer.text.paragraphs = [paragraph('Company confidential · FuzzyPeanut sample', { size: 11, color: 'theme:dk2' })];
  master.elements.push(band, footer);
  const custom: Layout = {
    id: uid('layout'), name: 'Quote', masterId: master.id, background: { color: 'theme:lt2' },
    elements: [],
  };
  const mark = createTextBox(60, 60, 120, 140, '“');
  mark.text.paragraphs = [paragraph('“', { size: 120, color: 'theme:accent1', font: 'theme:heading' })];
  const quote = createTextBox(140, 150, 700, 200, '');
  quote.placeholder = 'title';
  quote.text = textBody([paragraph('', {}, {})], { autofit: 'shrink', vAlign: 'middle', defaults: { size: 34, italic: true, color: 'theme:dk1', font: 'theme:heading' } });
  const by = createTextBox(140, 370, 700, 50, '');
  by.placeholder = 'subtitle';
  by.text = textBody([paragraph('', {}, { align: 'right' })], { defaults: { size: 18, color: 'theme:dk2', font: 'theme:body' } });
  custom.elements.push(mark, quote, by);
  doc.layouts.push(custom);
  doc.slides = [];
  const s1 = newSlide(doc, 'Title slide');
  fill(s1, 'title', 'Masters and layouts');
  fill(s1, 'subtitle', 'The accent band and footer come from the master');
  const s2 = newSlide(doc, 'Quote');
  fill(s2, 'title', 'Simplicity is a prerequisite for reliability.');
  fill(s2, 'subtitle', '— a computing proverb');
  const s3 = newSlide(doc, 'Title and body');
  fill(s3, 'title', 'Edit the master');
  fill(s3, 'body', ['Open View → Master to edit the master and layouts', 'Changes to decorations apply to every slide', 'Add your own layouts with placeholders', 'Switch the theme to recolour everything']);
  s3.notes = 'Try Slide → Change theme: every colour and font follows the theme.';
  return doc;
}

/** Everything in one deck: the default welcome presentation. */
export function welcomeDeck(): Presentation {
  const parts = [businessDeck(), chartsDeck(), arrangementDeck()];
  const doc = parts[0];
  doc.title = 'Welcome to FuzzyPeanut Presentations';
  const first = doc.slides[0];
  fill(first, 'title', 'FuzzyPeanut Presentations');
  fill(first, 'subtitle', 'A sample deck — edit anything, then press Present');
  for (const p of parts.slice(1)) {
    for (const s of p.slides.slice(1)) {
      s.layoutId = doc.layouts.find((l) => l.name === p.layouts.find((x) => x.id === s.layoutId)?.name)?.id ?? doc.layouts[0].id;
      doc.slides.push(s);
    }
    Object.assign(doc.assets, p.assets);
  }
  return doc;
}

/** Large deck for performance testing. */
export function largeDeck(count = 300): Presentation {
  const doc = createPresentation({ title: `Large deck (${count} slides)`, theme: THEMES[0] });
  doc.slides = [];
  const art = makeArtwork(7, 320, 200);
  doc.assets[art.id] = art;
  for (let i = 0; i < count; i++) {
    const kind = i % 4;
    if (kind === 0) {
      const s = newSlide(doc, 'Title and body');
      fill(s, 'title', `Section ${i + 1}`);
      fill(s, 'body', ['First point with some detail', 'Second point', '  Nested detail', 'Third point']);
      s.notes = `Notes for slide ${i + 1}`;
    } else if (kind === 1) {
      const s = newSlide(doc, 'Title only');
      fill(s, 'title', `Shapes ${i + 1}`);
      for (let k = 0; k < 24; k++) {
        const sh = createShape((['rect', 'ellipse', 'roundRect', 'hexagon'] as const)[k % 4], 40 + (k % 8) * 112, 120 + Math.floor(k / 8) * 130, 96, 96);
        sh.fill = `theme:accent${(k % 6) + 1}`;
        sh.rotation = (k * 13) % 45;
        sh.text.paragraphs = [paragraph(String(k + 1), { bold: true }, { align: 'center' })];
        s.elements.push(sh);
      }
    } else if (kind === 2) {
      const s = newSlide(doc, 'Title only');
      fill(s, 'title', `Data ${i + 1}`);
      s.elements.push(createChart(60, 120, 420, 300, (['column', 'line', 'bar', 'pie'] as const)[(i >> 2) % 4]));
      s.elements.push(createTable(510, 140, 4, 3, 390, [['A', 'B', 'C'], ['1', '2', '3'], ['4', '5', '6'], ['7', '8', '9']]));
    } else {
      const s = newSlide(doc, 'Title only');
      fill(s, 'title', `Images ${i + 1}`);
      for (let k = 0; k < 4; k++) s.elements.push(createImage(art.id, 60 + k * 215, 180, 200, 125));
      s.transition = { type: 'fade', duration: 300 };
    }
  }
  return doc;
}

export const SAMPLES: { id: string; label: string; make: () => Presentation }[] = [
  { id: 'welcome', label: 'Welcome tour', make: welcomeDeck },
  { id: 'business', label: 'Business presentation', make: businessDeck },
  { id: 'charts', label: 'Charts and tables', make: chartsDeck },
  { id: 'images', label: 'Image gallery', make: imageDeck },
  { id: 'arrangement', label: 'Complex arrangements', make: arrangementDeck },
  { id: 'masters', label: 'Masters and themes', make: mastersDeck },
  { id: 'large', label: 'Large deck (300 slides)', make: () => largeDeck(300) },
];

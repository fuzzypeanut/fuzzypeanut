import { describe, expect, it } from 'vitest';
import * as C from '../src/model/commands';
import { History, execute } from '../src/model/history';
import { createChart, createLine, createPresentation, createShape, createTable, createTextBox } from '../src/model/defaults';
import { applyRunStyle, commonStyle, plainText, wordRange } from '../src/model/text';
import { deserialize, serialize } from '../src/model/serialize';
import { buildSteps, hiddenAfter } from '../src/model/animation';
import type { Presentation } from '../src/model/types';
import { businessDeck, largeDeck, mastersDeck } from '../src/samples';

function run(doc: Presentation, h: History, label: string, r: C.Recipe) {
  const res = execute(doc, r);
  h.record(label, res);
  return res.doc;
}

describe('slide commands', () => {
  it('creates, duplicates, reorders and deletes slides with undo/redo', () => {
    let doc = createPresentation();
    const h = new History();
    const first = doc.slides[0].id;
    doc = run(doc, h, 'add', C.addSlide(doc.layouts[2].id, first, 's2'));
    doc = run(doc, h, 'dup', C.duplicateSlides(['s2'], ['s3']));
    expect(doc.slides.map((s) => s.id)).toEqual([first, 's2', 's3']);
    doc = run(doc, h, 'move', C.moveSlides(['s3'], 0));
    expect(doc.slides.map((s) => s.id)).toEqual(['s3', first, 's2']);
    doc = run(doc, h, 'del', C.deleteSlides([first]));
    expect(doc.slides.map((s) => s.id)).toEqual(['s3', 's2']);
    doc = h.undo(doc)!.doc;
    expect(doc.slides.map((s) => s.id)).toEqual(['s3', first, 's2']);
    doc = h.undo(doc)!.doc;
    doc = h.undo(doc)!.doc;
    doc = h.undo(doc)!.doc;
    expect(doc.slides.map((s) => s.id)).toEqual([first]);
    doc = h.redo(doc)!.doc;
    expect(doc.slides.length).toBe(2);
  });

  it('never deletes the last slide', () => {
    const doc = createPresentation();
    const next = execute(doc, C.deleteSlides([doc.slides[0].id])).doc;
    expect(next.slides.length).toBe(1);
  });

  it('duplicated slides get fresh element ids and remapped animations', () => {
    const doc = businessDeck();
    const src = doc.slides[4];
    const next = execute(doc, C.duplicateSlides([src.id], ['copy'])).doc;
    const copy = next.slides.find((s) => s.id === 'copy')!;
    expect(copy.elements.length).toBe(src.elements.length);
    expect(copy.elements.some((e) => src.elements.some((o) => o.id === e.id))).toBe(false);
    expect(copy.animations.every((a) => copy.elements.some((e) => e.id === a.elementId))).toBe(true);
  });

  it('hides slides and applies layouts keeping content', () => {
    const doc = businessDeck();
    const s = doc.slides[1];
    let next = execute(doc, C.setSlideProps([s.id], { hidden: true })).doc;
    expect(next.slides[1].hidden).toBe(true);
    const twoCol = doc.layouts.find((l) => l.name === 'Title and two columns')!;
    next = execute(next, C.applyLayout([s.id], twoCol.id)).doc;
    const title = next.slides[1].elements.find((e) => e.placeholder === 'title')!;
    expect(title.type === 'shape' && plainText(title.text)).toBe('Highlights');
    expect(next.slides[1].elements.filter((e) => e.placeholder === 'body').length).toBe(2);
  });

  it('scales content when the slide size changes', () => {
    const doc = createPresentation();
    const ref = { kind: 'slide' as const, id: doc.slides[0].id };
    let next = execute(doc, C.addElements(ref, [{ ...createShape('rect', 480, 270, 96, 54), id: 'r' }])).doc;
    next = execute(next, C.setSlideSize(960, 720)).doc;
    const r = next.slides[0].elements.find((e) => e.id === 'r')!;
    expect(r.y).toBeCloseTo(360);
    expect(r.h).toBeCloseTo(72);
    expect(r.x).toBeCloseTo(480);
  });
});

describe('element commands', () => {
  const setup = () => {
    const doc = createPresentation();
    const ref = { kind: 'slide' as const, id: doc.slides[0].id };
    const a = { ...createShape('rect', 10, 10, 100, 50), id: 'a' };
    const b = { ...createShape('ellipse', 300, 100, 80, 80), id: 'b' };
    const c = { ...createShape('rect', 600, 300, 60, 40), id: 'c' };
    return { doc: execute(doc, C.addElements(ref, [a, b, c])).doc, ref };
  };

  it('moves, aligns and distributes', () => {
    let { doc, ref } = setup();
    doc = execute(doc, C.moveElements(ref, ['a'], 5, 7)).doc;
    let els = C.containerElements(doc, ref);
    expect(els.find((e) => e.id === 'a')!.x).toBe(15);
    doc = execute(doc, C.align(ref, ['a', 'b', 'c'], 'left', false)).doc;
    els = C.containerElements(doc, ref);
    expect(new Set(els.filter((e) => !e.placeholder).map((e) => e.x))).toEqual(new Set([15]));
    doc = execute(doc, C.distribute(ref, ['a', 'b', 'c'], 'v')).doc;
    els = C.containerElements(doc, ref);
    const [A, B, Cc] = ['a', 'b', 'c'].map((id) => els.find((e) => e.id === id)!);
    const gap1 = B.y - (A.y + A.h);
    const gap2 = Cc.y - (B.y + B.h);
    expect(gap1).toBeCloseTo(gap2);
  });

  it('groups, ungroups and orders layers', () => {
    let { doc, ref } = setup();
    doc = execute(doc, C.group(ref, ['a', 'c'], 'g1')).doc;
    let els = C.containerElements(doc, ref);
    expect(els.filter((e) => e.groupId === 'g1').map((e) => e.id)).toEqual(['a', 'c']);
    expect(C.expandGroups(els, ['a'])).toEqual(['a', 'c']);
    doc = execute(doc, C.ungroup(ref, ['a', 'c'])).doc;
    els = C.containerElements(doc, ref);
    expect(els.some((e) => e.groupId)).toBe(false);
    doc = execute(doc, C.reorder(ref, ['b'], 'front')).doc;
    els = C.containerElements(doc, ref);
    expect(els[els.length - 1].id).toBe('b');
    doc = execute(doc, C.reorder(ref, ['b'], 'back')).doc;
    expect(C.containerElements(doc, ref)[0].id).toBe('b');
  });

  it('pastes copies with new ids and remapped connectors', () => {
    let { doc, ref } = setup();
    const line = { ...createLine(0, 0, 10, 10), id: 'l', connector: { kind: 'straight' as const, start: { elementId: 'a', site: 1 }, end: { elementId: 'b', site: 3 } } };
    doc = execute(doc, C.addElements(ref, [line])).doc;
    const els = C.containerElements(doc, ref).filter((e) => ['a', 'b', 'l'].includes(e.id));
    const out: string[] = [];
    doc = execute(doc, C.pasteElements(ref, els, 10, out)).doc;
    const pasted = C.containerElements(doc, ref).filter((e) => out.includes(e.id));
    const pl = pasted.find((e) => e.type === 'line')!;
    expect(pl.type === 'line' && out.includes(pl.connector!.start!.elementId)).toBe(true);
  });

  it('keeps connectors attached when shapes move', () => {
    let { doc, ref } = setup();
    const line = { ...createLine(0, 0, 10, 10), id: 'l', connector: { kind: 'straight' as const, start: { elementId: 'a', site: 1 }, end: { elementId: 'b', site: 3 } } };
    doc = execute(doc, C.addElements(ref, [line])).doc;
    let l = C.containerElements(doc, ref).find((e) => e.id === 'l')!;
    expect(l.x).toBeCloseTo(110); // right side of a
    doc = execute(doc, C.moveElements(ref, ['b'], 100, 0)).doc;
    l = C.containerElements(doc, ref).find((e) => e.id === 'l')!;
    expect(l.x + l.w).toBeCloseTo(400); // left side of moved b
  });

  it('edits tables', () => {
    const doc0 = createPresentation();
    const ref = { kind: 'slide' as const, id: doc0.slides[0].id };
    let doc = execute(doc0, C.addElements(ref, [{ ...createTable(0, 0, 3, 3), id: 't' }])).doc;
    doc = execute(doc, C.insertTableRow(ref, 't', 1)).doc;
    doc = execute(doc, C.insertTableColumn(ref, 't', 3)).doc;
    doc = execute(doc, C.deleteTableRow(ref, 't', 0)).doc;
    const t = C.findElement(doc, ref, 't')!;
    expect(t.type === 'table' && [t.rows.length, t.colWidths.length, t.rows[0].cells.length]).toEqual([3, 4, 4]);
  });

  it('undoes text edits and geometry together with coalescing', () => {
    const doc0 = createPresentation();
    const ref = { kind: 'slide' as const, id: doc0.slides[0].id };
    const h = new History();
    let doc = run(doc0, h, 'add', C.addElements(ref, [{ ...createTextBox(0, 0, 100, 40, 'Hi'), id: 'x' }]));
    for (const t of ['Hi t', 'Hi th', 'Hi there']) {
      const el = C.findElement(doc, ref, 'x')!;
      if (el.type !== 'shape') throw new Error();
      const r = execute(doc, C.setText(ref, 'x', { ...el.text, paragraphs: [{ runs: [{ text: t }] }] }));
      h.record('Edit text', r, 'text:x');
      doc = r.doc;
    }
    expect(h.undoStack.length).toBe(2);
    doc = h.undo(doc)!.doc;
    const el = C.findElement(doc, ref, 'x')!;
    expect(el.type === 'shape' && plainText(el.text)).toBe('Hi');
  });
});

describe('rich text', () => {
  it('applies styles to ranges and reports common style', () => {
    const tb = createTextBox(0, 0, 100, 50, 'Hello world');
    const body = applyRunStyle(tb.text, { start: { p: 0, o: 6 }, end: { p: 0, o: 11 } }, { bold: true, color: '#ff0000' });
    expect(body.paragraphs[0].runs.map((r) => r.text)).toEqual(['Hello ', 'world']);
    expect(body.paragraphs[0].runs[1].bold).toBe(true);
    expect(commonStyle(body, { start: { p: 0, o: 7 }, end: { p: 0, o: 9 } }).bold).toBe(true);
    expect(commonStyle(body, null).bold).toBeUndefined();
    const cleared = applyRunStyle(body, null, { bold: null, color: null });
    expect(cleared.paragraphs[0].runs.length).toBe(1);
    expect(wordRange(body, { p: 0, o: 8 })).toEqual({ start: { p: 0, o: 6 }, end: { p: 0, o: 11 } });
  });
});

describe('animations', () => {
  it('builds click steps with with/after timing', () => {
    const s = businessDeck().slides[4];
    const { steps, auto } = buildSteps(s);
    expect(auto).toBe(false);
    expect(steps.length).toBe(1);
    expect(steps[0].items.map((i) => i.start)).toEqual([0, 400, 800, 1200]);
    expect(hiddenAfter(s, 0).size).toBe(4);
    expect(hiddenAfter(s, 1).size).toBe(0);
  });
});

describe('serialization', () => {
  it('round-trips the native format losslessly', () => {
    for (const doc of [businessDeck(), mastersDeck()]) {
      const back = deserialize(serialize(doc));
      expect(back).toEqual(JSON.parse(JSON.stringify(doc)));
    }
  });

  it('fills defaults for partial files', () => {
    const d = deserialize(JSON.stringify({ slides: [{ id: 's', elements: [{ id: 'e', type: 'shape' }] }] }));
    expect(d.slides[0].elements[0].type).toBe('shape');
    expect(d.layouts.length).toBeGreaterThan(0);
  });

  it('rejects non-presentations', () => {
    expect(() => deserialize('{"hello":1}')).toThrow();
    expect(() => deserialize('nope')).toThrow();
  });

  it('handles hundreds of slides quickly', () => {
    const t0 = performance.now();
    const doc = largeDeck(400);
    const ref = { kind: 'slide' as const, id: doc.slides[200].id };
    const h = new History();
    let d = doc;
    for (let i = 0; i < 100; i++) {
      const res = execute(d, C.moveElements(ref, [C.containerElements(d, ref)[0].id], 1, 0));
      h.record('m', res);
      d = res.doc;
    }
    // structural sharing: untouched slides keep identity
    expect(d.slides[10]).toBe(doc.slides[10]);
    const json = serialize(d);
    expect(deserialize(json).slides.length).toBe(400);
    expect(performance.now() - t0).toBeLessThan(5000);
  });
});

void createChart;

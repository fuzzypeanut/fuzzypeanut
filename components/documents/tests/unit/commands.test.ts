import { describe, expect, it } from 'vitest';
import { NodeSelection, TextSelection } from 'prosemirror-state';
import { undo, redo } from 'prosemirror-history';
import { addRowAfter, deleteColumn, mergeCells, CellSelection } from 'prosemirror-tables';
import * as C from '../../src/engine/commands';
import { S, p, doc, stateOf, run, posOf } from './helpers';

describe('text formatting', () => {
  it('toggles bold on a selection and reports it active', () => {
    let st = stateOf(doc(p('Hello world')), 1, 6);
    st = run(st, C.toggleBold);
    expect(C.markActive(st, S.marks.bold)).toBe(true);
    expect(st.doc.firstChild!.firstChild!.marks[0].type.name).toBe('bold');
    st = run(st, C.toggleBold);
    expect(C.markActive(st, S.marks.bold)).toBe(false);
  });

  it('sets font family, size and colour; reports mixed values as undefined', () => {
    let st = stateOf(doc(p('Hello world')), 1, 6);
    st = run(st, C.setFontSize(18));
    st = run(st, C.setFontFamily('Georgia'));
    st = run(st, C.setTextColor('#ff0000'));
    expect(C.currentFontSize(st)).toBe(18);
    expect(C.markAttr(st, S.marks.fontFamily, 'family')).toBe('Georgia');
    st = st.apply(st.tr.setSelection(TextSelection.create(st.doc, 1, 10)));
    expect(C.currentFontSize(st)).toBeUndefined();
  });

  it('steps font sizes through the standard list', () => {
    let st = stateOf(doc(p('Hello')), 1, 6);
    st = run(st, C.stepFontSize(1));
    expect(C.currentFontSize(st)).toBe(12);
    st = run(st, C.stepFontSize(1));
    expect(C.currentFontSize(st)).toBe(14);
    st = run(st, C.stepFontSize(-1));
    st = run(st, C.stepFontSize(-1));
    st = run(st, C.stepFontSize(-1));
    expect(C.currentFontSize(st)).toBe(10);
  });

  it('stores marks at a collapsed cursor', () => {
    let st = stateOf(doc(p('Hello')), 3);
    st = run(st, C.setHighlight('#ffff00'));
    expect(C.markAttr(st, S.marks.highlight, 'color')).toBe('#ffff00');
    st = st.apply(st.tr.insertText('X'));
    expect(st.doc.textContent).toBe('HeXllo');
  });

  it('clears formatting but keeps links and comments', () => {
    let st = stateOf(doc(p('Hello world')), 1, 12);
    st = run(st, C.toggleBold);
    st = run(st, C.setLink('example.com'));
    st = st.apply(st.tr.setSelection(TextSelection.create(st.doc, 1, 12)));
    st = run(st, C.addCommentMark('c1'));
    st = run(st, C.setAlign('center'));
    st = run(st, C.clearFormatting);
    const names = st.doc.firstChild!.firstChild!.marks.map((m) => m.type.name).sort();
    expect(names).toEqual(['comment', 'link']);
    expect(st.doc.firstChild!.attrs.align).toBeNull();
  });

  it('changes case', () => {
    let st = stateOf(doc(p('hello big world')), 1, 16);
    st = run(st, C.changeCase('title'));
    expect(st.doc.textContent).toBe('Hello Big World');
    st = run(st, C.changeCase('upper'));
    expect(st.doc.textContent).toBe('HELLO BIG WORLD');
  });
});

describe('paragraphs and lists', () => {
  it('applies paragraph styles, alignment, spacing and indentation', () => {
    let st = stateOf(doc(p('One'), p('Two')), 1, 7);
    st = run(st, C.setParagraphStyle('h2'));
    st = run(st, C.setAlign('justify'));
    st = run(st, C.setLineHeight(2));
    st = run(st, C.indent(1));
    st = run(st, C.indent(1));
    for (const n of [st.doc.child(0), st.doc.child(1)]) {
      expect(n.attrs).toMatchObject({ style: 'h2', align: 'justify', lineHeight: 2, indent: 72 });
    }
    st = run(st, C.indent(-1));
    expect(st.doc.child(0).attrs.indent).toBe(36);
    expect(C.paragraphAttr(st, 'style')).toBe('h2');
  });

  it('toggles, converts and removes lists', () => {
    let st = stateOf(doc(p('One'), p('Two')), 1, 7);
    st = run(st, C.toggleList('bullet'));
    expect(st.doc.firstChild!.type.name).toBe('bullet_list');
    expect(C.activeListKind(st)).toBe('bullet');
    st = run(st, C.toggleList('ordered'));
    expect(st.doc.firstChild!.type.name).toBe('ordered_list');
    st = run(st, C.toggleList('check'));
    expect(st.doc.firstChild!.attrs.listStyle).toBe('check');
    st = run(st, C.toggleList('check'));
    expect(st.doc.firstChild!.type.name).toBe('paragraph');
    expect(st.doc.childCount).toBe(2);
  });

  it('nests list items with indent', () => {
    let st = stateOf(doc(p('One'), p('Two')), 1, 7);
    st = run(st, C.toggleList('bullet'));
    const second = posOf(st.doc, 'Two');
    st = st.apply(st.tr.setSelection(TextSelection.create(st.doc, second)));
    st = run(st, C.indent(1));
    const item = st.doc.firstChild!.firstChild!;
    expect(item.childCount).toBe(2);
    expect(item.child(1).type.name).toBe('bullet_list');
  });

  it('toggles checklist items', () => {
    let st = stateOf(doc(p('Task')), 1);
    st = run(st, C.toggleList('check'));
    st = run(st, C.toggleChecked(1));
    expect(st.doc.firstChild!.firstChild!.attrs.checked).toBe(true);
  });
});

describe('inserts', () => {
  it('inserts a page break mid-paragraph and keeps a paragraph after it', () => {
    let st = stateOf(doc(p('Before after')), 7);
    st = run(st, C.insertPageBreak);
    expect(st.doc.childCount).toBe(3);
    expect(st.doc.child(1).type.name).toBe('page_break');
    expect(st.selection.$from.parent.textContent).toBe(' after');
  });

  it('inserts a table with the cursor in its first cell and edits rows/columns', () => {
    let st = stateOf(doc(p('')), 1);
    st = run(st, C.insertTable(2, 3));
    const table = st.doc.firstChild!;
    expect(table.type.name).toBe('table');
    expect(table.childCount).toBe(2);
    expect(table.firstChild!.childCount).toBe(3);
    expect(st.doc.lastChild!.type.name).toBe('paragraph');
    expect(st.selection.$from.node(-1).type.name).toBe('table_cell');
    st = run(st, addRowAfter);
    expect(st.doc.firstChild!.childCount).toBe(3);
    st = run(st, deleteColumn);
    expect(st.doc.firstChild!.firstChild!.childCount).toBe(2);
  });

  it('merges table cells', () => {
    let st = stateOf(doc(p('')), 1);
    st = run(st, C.insertTable(2, 2));
    const t = st.doc.firstChild!;
    const firstCell = 2;
    const secondCell = firstCell + t.firstChild!.firstChild!.nodeSize;
    st = st.apply(st.tr.setSelection(CellSelection.create(st.doc, firstCell, secondCell)));
    st = run(st, mergeCells);
    expect(st.doc.firstChild!.firstChild!.childCount).toBe(1);
    expect(st.doc.firstChild!.firstChild!.firstChild!.attrs.colspan).toBe(2);
  });

  it('inserts and modifies images', () => {
    let st = stateOf(doc(p('Pic ')), 5);
    st = run(st, C.insertImage({ src: 'data:image/png;base64,AAAA', width: 100, height: 50 }));
    let pos = -1;
    st.doc.descendants((n, ps) => void (n.type.name === 'image' && (pos = ps)));
    st = st.apply(st.tr.setSelection(NodeSelection.create(st.doc, pos)));
    st = run(st, C.setImageAttrs({ wrap: 'left', width: 200, height: 100 }));
    expect(C.selectedImage(st)!.node.attrs).toMatchObject({ wrap: 'left', width: 200, height: 100 });
  });
});

describe('links', () => {
  it('normalises URLs and rejects script URLs', () => {
    expect(C.normalizeUrl('example.com')).toBe('https://example.com');
    expect(C.normalizeUrl('a@b.co')).toBe('mailto:a@b.co');
    expect(C.normalizeUrl('javascript:alert(1)')).toBeNull();
    expect(C.normalizeUrl('  ')).toBeNull();
  });

  it('adds, edits and removes a link', () => {
    let st = stateOf(doc(p('Visit our site today')), 11, 15);
    st = run(st, C.setLink('example.com'));
    const r = C.linkRangeAt(st, 12)!;
    expect(r.href).toBe('https://example.com');
    expect(st.doc.textBetween(r.from, r.to)).toBe('site');
    st = st.apply(st.tr.setSelection(TextSelection.create(st.doc, 12)));
    st = run(st, C.setLink('https://other.example', 'website'));
    expect(st.doc.textContent).toBe('Visit our website today');
    expect(C.linkRangeAt(st, 13)!.href).toBe('https://other.example');
    st = st.apply(st.tr.setSelection(TextSelection.create(st.doc, 13)));
    st = run(st, C.removeLink);
    expect(C.linkRangeAt(st, 13)).toBeNull();
  });

  it('inserts a new link at a collapsed cursor', () => {
    let st = stateOf(doc(p('Go: ')), 5);
    st = run(st, C.setLink('https://x.test', 'here'));
    expect(st.doc.textContent).toBe('Go: here');
    expect(C.linkRangeAt(st, 6)!.href).toBe('https://x.test');
  });
});

describe('undo and redo', () => {
  it('undoes and redoes formatting, typing and structure', () => {
    let st = stateOf(doc(p('Hello')), 1, 6);
    const original = st.doc;
    st = run(st, C.toggleBold);
    const bolded = st.doc;
    st = run(st, C.toggleList('ordered'));
    st = run(st, C.setPageSetup({ ...st.doc.attrs.page, orientation: 'landscape' }));
    expect(st.doc.attrs.page.orientation).toBe('landscape');
    st = run(st, undo);
    expect(st.doc.attrs.page.orientation).toBe('portrait');
    st = run(st, undo);
    expect(st.doc.eq(bolded)).toBe(true);
    st = run(st, undo);
    expect(st.doc.eq(original)).toBe(true);
    st = run(st, redo);
    expect(st.doc.eq(bolded)).toBe(true);
  });

  it('keeps comment anchors out of the undo history', () => {
    let st = stateOf(doc(p('Hello')), 1, 6);
    st = run(st, C.toggleItalic);
    st = st.apply(st.tr.addMark(1, 6, S.marks.comment.create({ id: 'c' })).setMeta('addToHistory', false));
    st = run(st, undo);
    expect(C.markActive(st, S.marks.italic)).toBe(false);
    expect(st.doc.firstChild!.firstChild!.marks.some((m) => m.type.name === 'comment')).toBe(true);
  });

  it('replaces the whole document (version restore) as one undoable step', () => {
    let st = stateOf(doc(p('Current')), 1);
    const restored = doc(p('Old version'));
    st = run(st, C.replaceDocument(restored));
    expect(st.doc.textContent).toBe('Old version');
    st = run(st, undo);
    expect(st.doc.textContent).toBe('Current');
  });
});

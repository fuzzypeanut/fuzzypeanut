import { describe, expect, it } from 'vitest';
import { undo } from 'prosemirror-history';
import { findMatches, findState, gotoMatch, replaceAll, replaceCurrent, setFindQuery } from '../../src/engine/find';
import { S, p, doc, stateOf, run } from './helpers';

const q = (text: string, o: Partial<{ matchCase: boolean; wholeWord: boolean; regex: boolean }> = {}) => ({ text, matchCase: false, wholeWord: false, regex: false, ...o });

describe('find and replace', () => {
  const d = doc(p('The cat sat. Cats scatter.'), p('CAT and ', S.text('cat', [S.marks.bold.create()])));

  it('finds case-insensitive matches across formatting', () => {
    expect(findMatches(d, q('cat')).matches).toHaveLength(5);
    expect(findMatches(d, q('cat', { matchCase: true })).matches).toHaveLength(3);
    expect(findMatches(d, q('cat', { wholeWord: true })).matches).toHaveLength(3);
    expect(findMatches(d, q('c.t', { regex: true })).matches).toHaveLength(5);
    expect(findMatches(d, q('(', { regex: true })).error).toBeTruthy();
  });

  it('navigates and replaces one match at a time', () => {
    let st = stateOf(d, 1);
    st = run(st, setFindQuery(q('cat', { wholeWord: true })));
    expect(findState(st)!.matches).toHaveLength(3);
    st = run(st, gotoMatch(1));
    st = run(st, replaceCurrent('dog'));
    expect(findState(st)!.matches).toHaveLength(2);
    expect(st.doc.textContent.match(/dog/g)).toHaveLength(1);
  });

  it('replaces all as a single undo step and keeps formatting', () => {
    let st = stateOf(d, 1);
    st = run(st, setFindQuery(q('cat', { wholeWord: true })));
    st = run(st, replaceAll('dog'));
    expect(st.doc.textContent).toBe('The dog sat. Cats scatter.dog and dog');
    const last = st.doc.lastChild!.lastChild!;
    expect(last.text).toBe('dog');
    expect(last.marks[0].type.name).toBe('bold');
    st = run(st, undo);
    expect(st.doc.eq(d)).toBe(true);
  });

  it('supports regex capture groups in replacements', () => {
    let st = stateOf(doc(p('2026-12-07')), 1);
    st = run(st, setFindQuery(q('(\\d+)-(\\d+)-(\\d+)', { regex: true })));
    st = run(st, replaceAll('$3/$2/$1'));
    expect(st.doc.textContent).toBe('07/12/2026');
  });
});

/**
 * Find & replace: a plugin holding the query and matches, drawing highlights as decorations.
 */
import { Plugin, PluginKey, TextSelection, type Command, type EditorState } from 'prosemirror-state';
import { Decoration, DecorationSet } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';

export interface FindQuery {
  text: string;
  matchCase: boolean;
  wholeWord: boolean;
  regex: boolean;
}

export interface Match {
  from: number;
  to: number;
}

export interface FindState {
  query: FindQuery;
  matches: Match[];
  current: number;
  error: string | null;
}

export const findKey = new PluginKey<FindState>('find');

const EMPTY_QUERY: FindQuery = { text: '', matchCase: false, wholeWord: false, regex: false };

function escapeRegExp(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildRegExp(q: FindQuery): RegExp | null {
  if (!q.text) return null;
  let source = q.regex ? q.text : escapeRegExp(q.text);
  if (q.wholeWord) source = `(?<![\\p{L}\\p{N}_])(?:${source})(?![\\p{L}\\p{N}_])`;
  return new RegExp(source, `gu${q.matchCase ? '' : 'i'}`);
}

/** Finds all matches in text blocks. Inline non-text nodes count as one object character. */
export function findMatches(doc: PMNode, q: FindQuery): { matches: Match[]; error: string | null } {
  let re: RegExp | null;
  try {
    re = buildRegExp(q);
  } catch (e) {
    return { matches: [], error: (e as Error).message };
  }
  if (!re) return { matches: [], error: null };
  const matches: Match[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    let text = '';
    const offsets: number[] = []; // text index -> doc pos
    node.forEach((child, offset) => {
      const start = pos + 1 + offset;
      if (child.isText) {
        for (let i = 0; i < child.text!.length; i++) offsets.push(start + i);
        text += child.text;
      } else {
        offsets.push(start);
        text += '￼';
      }
    });
    offsets.push(pos + 1 + node.content.size);
    re!.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re!.exec(text))) {
      if (m[0].length === 0) {
        re!.lastIndex++;
        continue;
      }
      matches.push({ from: offsets[m.index], to: offsets[m.index + m[0].length - 1] + 1 });
      if (matches.length > 10000) return false;
    }
    return false;
  });
  return { matches, error: null };
}

function nearestMatch(matches: Match[], pos: number): number {
  if (!matches.length) return -1;
  const i = matches.findIndex((m) => m.to >= pos);
  return i < 0 ? 0 : i;
}

export function findPlugin() {
  return new Plugin<FindState>({
    key: findKey,
    state: {
      init: () => ({ query: EMPTY_QUERY, matches: [], current: -1, error: null }),
      apply(tr, value, _old, newState) {
        const meta = tr.getMeta(findKey) as Partial<FindState> | { query: FindQuery } | undefined;
        if (meta && 'query' in meta && meta.query) {
          const { matches, error } = findMatches(newState.doc, meta.query);
          const current = (meta as Partial<FindState>).current ?? nearestMatch(matches, newState.selection.from);
          return { query: meta.query, matches, current: Math.min(current, matches.length - 1), error };
        }
        if (meta && 'current' in meta && meta.current !== undefined) return { ...value, current: meta.current };
        if (tr.docChanged && value.query.text) {
          const { matches, error } = findMatches(newState.doc, value.query);
          return { ...value, matches, error, current: Math.min(Math.max(value.current, 0), matches.length - 1) };
        }
        return value;
      },
    },
    props: {
      decorations(state) {
        const fs = findKey.getState(state);
        if (!fs || !fs.matches.length) return null;
        return DecorationSet.create(
          state.doc,
          fs.matches.map((m, i) => Decoration.inline(m.from, m.to, { class: i === fs.current ? 'fp-find-match fp-find-current' : 'fp-find-match' })),
        );
      },
    },
  });
}

export function setFindQuery(query: FindQuery): Command {
  return (state, dispatch) => {
    if (dispatch) dispatch(state.tr.setMeta(findKey, { query }).setMeta('addToHistory', false));
    return true;
  };
}

export const clearFind: Command = (state, dispatch) => setFindQuery(EMPTY_QUERY)(state, dispatch);

/** Moves to the next/previous match and selects it. */
export function gotoMatch(direction: 1 | -1): Command {
  return (state, dispatch) => {
    const fs = findKey.getState(state);
    if (!fs || !fs.matches.length) return false;
    const n = fs.matches.length;
    const current = fs.current < 0 ? 0 : (fs.current + direction + n) % n;
    const m = fs.matches[current];
    if (dispatch) dispatch(state.tr.setMeta(findKey, { current }).setSelection(TextSelection.create(state.doc, m.from, m.to)).scrollIntoView());
    return true;
  };
}

function expandReplacement(state: EditorState, m: Match, replacement: string, q: FindQuery): string {
  if (!q.regex) return replacement;
  const re = buildRegExp({ ...q, wholeWord: false });
  if (!re) return replacement;
  const text = state.doc.textBetween(m.from, m.to, '', '￼');
  re.lastIndex = 0;
  return text.replace(re, replacement);
}

export function replaceCurrent(replacement: string): Command {
  return (state, dispatch) => {
    const fs = findKey.getState(state);
    if (!fs || fs.current < 0 || !fs.matches[fs.current]) return false;
    const m = fs.matches[fs.current];
    if (dispatch) {
      const text = expandReplacement(state, m, replacement, fs.query);
      const marks = state.doc.resolve(m.from + 1).marks();
      const tr = state.tr;
      if (text) tr.replaceWith(m.from, m.to, state.schema.text(text, marks));
      else tr.delete(m.from, m.to);
      const after = m.from + text.length;
      const { matches } = findMatches(tr.doc, fs.query);
      const next = nearestMatch(matches, after);
      tr.setMeta(findKey, { query: fs.query, current: next });
      if (next >= 0) tr.setSelection(TextSelection.create(tr.doc, matches[next].from, matches[next].to));
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

/** Replaces every match as one undoable step. Returns false when there was nothing to replace. */
export function replaceAll(replacement: string): Command {
  return (state, dispatch) => {
    const fs = findKey.getState(state);
    if (!fs || !fs.matches.length) return false;
    if (dispatch) {
      const tr = state.tr;
      for (let i = fs.matches.length - 1; i >= 0; i--) {
        const m = fs.matches[i];
        const text = expandReplacement(state, m, replacement, fs.query);
        const marks = state.doc.resolve(m.from + 1).marks();
        if (text) tr.replaceWith(m.from, m.to, state.schema.text(text, marks));
        else tr.delete(m.from, m.to);
      }
      tr.setMeta(findKey, { query: fs.query });
      dispatch(tr);
    }
    return true;
  };
}

export function findState(state: EditorState): FindState | undefined {
  return findKey.getState(state);
}

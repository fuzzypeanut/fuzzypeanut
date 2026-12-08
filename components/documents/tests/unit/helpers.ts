import { EditorState, TextSelection, type Command } from 'prosemirror-state';
import { history } from 'prosemirror-history';
import type { Node as PMNode } from 'prosemirror-model';
import { schema } from '../../src/model/schema';
import { findPlugin } from '../../src/engine/find';
import { emptyDoc } from '../../src/model/document';

export const S = schema;
export const p = (...content: (string | PMNode)[]) => S.node('paragraph', null, content.filter((c) => c !== '').map((c) => (typeof c === 'string' ? S.text(c) : c)));
export const doc = (...blocks: PMNode[]) => S.node('doc', emptyDoc().attrs, blocks);

export function stateOf(d: PMNode, from?: number, to?: number) {
  let st = EditorState.create({ doc: d, plugins: [history(), findPlugin()] });
  if (from !== undefined) st = st.apply(st.tr.setSelection(TextSelection.create(st.doc, from, to ?? from)));
  return st;
}

/** Applies a command, returning the new state (throws if it didn't apply). */
export function run(st: EditorState, cmd: Command): EditorState {
  let next = st;
  const ok = cmd(st, (tr) => (next = st.apply(tr)));
  if (!ok) throw new Error('command did not apply');
  return next;
}

/** Finds the position of the first occurrence of text. */
export function posOf(d: PMNode, text: string): number {
  let found = -1;
  d.descendants((n, pos) => {
    if (found >= 0) return false;
    if (n.isText && n.text!.includes(text)) found = pos + n.text!.indexOf(text);
    return true;
  });
  if (found < 0) throw new Error(`text not found: ${text}`);
  return found;
}

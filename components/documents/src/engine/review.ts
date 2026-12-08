import { Fragment, Slice, type Mark, type Node as PMNode } from 'prosemirror-model';
import { TextSelection, type EditorState, type Transaction } from 'prosemirror-state';
import { ReplaceStep } from 'prosemirror-transform';
import { newId } from '../model/document';
import { schema } from '../model/schema';

export type ChangeKind = 'insertion' | 'deletion';
export type Change = { id: string; actor: string; time: number; kind: ChangeKind; source?: string | null };
type Range = { from: number; to: number; mark: Mark };

export function pendingChanges(doc: PMNode) {
  const changes = new Map<string, { change: Change; ranges: Range[] }>();
  doc.descendants((node, pos) => {
    if (!node.isText) return;
    const mark = node.marks.find(item => item.type === schema.marks.reviewChange);
    if (!mark) return;
    const change = mark.attrs as Change;
    const entry = changes.get(change.id) ?? { change, ranges: [] };
    entry.ranges.push({ from: pos, to: pos + node.nodeSize, mark });
    changes.set(change.id, entry);
  });
  return [...changes.values()];
}

const tracked = (node: PMNode) => node.marks.find(mark => mark.type === schema.marks.reviewChange);
const reviewMeta = 'documents-review';
export const allowReviewDecision = (tr: Transaction) => tr.setMeta(reviewMeta, true);
export const unsupportedSuggestion = 'Suggesting supports text edits within one paragraph. Switch to Editing for other changes.';

export function reviewTransaction(state: EditorState, transaction: Transaction, mode: 'editing' | 'viewing' | 'suggesting', actor: string) {
  if (!transaction.docChanged || transaction.getMeta(reviewMeta) || transaction.getMeta('collab$') ||
      transaction.getMeta('history$') || transaction.getMeta('rebased') !== undefined) return transaction;

  const step = transaction.steps[0];
  if (mode !== 'suggesting') {
    for (let index = 0; index < transaction.steps.length; index++) {
      const current = transaction.steps[index];
      let blocked = false;
      if (current instanceof ReplaceStep) current.slice.content.descendants(node => {
        if (tracked(node)) blocked = true;
      });
      current.getMap().forEach((from, to) => {
        if (from === to) return;
        transaction.docs[index].nodesBetween(from, to, node => {
          if (tracked(node)) blocked = true;
        });
      });
      if (blocked) return null;
    }
    return transaction;
  }
  if (transaction.steps.length !== 1 || !(step instanceof ReplaceStep) || step.slice.openStart || step.slice.openEnd) return null;
  const from = state.doc.resolve(step.from);
  const to = state.doc.resolve(step.to);
  if (!from.sameParent(to) || from.parent.type !== schema.nodes.paragraph) return null;

  const removed = state.doc.slice(step.from, step.to).content;
  const inserted: PMNode[] = [];
  let supported = true;
  removed.forEach(node => {
    // A colleague's already-pending suggestion needs an explicit review decision.
    const mark = tracked(node);
    if (!node.isText || (mark && (mark.attrs.kind !== 'insertion' || mark.attrs.actor !== actor))) supported = false;
  });
  step.slice.content.forEach(node => {
    if (!node.isText || tracked(node)) supported = false;
    inserted.push(node);
  });
  if (!supported) return null;

  const tr = state.tr;
  const time = Date.now();
  // Use one identity for each contiguous operation. Existing proposed insertions
  // by the same actor can be shortened without proposing deletion of unaccepted text.
  const deletion = schema.marks.reviewChange.create({ id: newId('s'), actor, time, kind: 'deletion' });
  const retained: PMNode[] = [];
  removed.forEach(node => {
    if (!tracked(node)) retained.push(node.mark(deletion.addToSet(node.marks)));
  });
  const earlier = from.nodeBefore && tracked(from.nodeBefore);
  const insertion = step.from === step.to && earlier && earlier.attrs.kind === 'insertion' &&
    earlier.attrs.actor === actor && time - earlier.attrs.time < 2_000 ? earlier :
    schema.marks.reviewChange.create({ id: newId('s'), actor, time, kind: 'insertion' });
  const replacement = Fragment.fromArray([...retained, ...inserted.map(node => node.mark(insertion.addToSet(node.marks)))]);
  tr.replace(step.from, step.to, new Slice(replacement, 0, 0));
  const caret = inserted.length || state.selection.empty && state.selection.from === step.from
    ? step.from + replacement.size : step.from;
  tr.setSelection(TextSelection.create(tr.doc, caret));
  if (transaction.getMeta('composition') !== undefined) tr.setMeta('composition', transaction.getMeta('composition'));
  tr.setMeta(reviewMeta, true);
  return tr.scrollIntoView();
}

export function decideChanges(state: EditorState, accept: boolean, id?: string) {
  const ranges = pendingChanges(state.doc).filter(entry => !id || entry.change.id === id)
    .flatMap(entry => entry.ranges.map(range => ({ ...range, kind: entry.change.kind })))
    .sort((a, b) => b.from - a.from);
  if (!ranges.length) return null;
  const tr = state.tr;
  for (const range of ranges) {
    if (accept === (range.kind === 'deletion')) tr.delete(range.from, range.to);
    else tr.removeMark(range.from, range.to, range.mark);
  }
  return tr.setMeta(reviewMeta, true);
}

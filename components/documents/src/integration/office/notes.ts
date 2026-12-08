import { Transform } from 'prosemirror-transform';
import type { Node as PMNode } from 'prosemirror-model';
import { docFromJSON, docToJSON, newId, type CommentThread } from '../../model/document';
import { schema } from '../../model/schema';
import { notSupported } from './common';

const tag = 'office-comment:';
type Edge = 'start' | 'end';
export const commentMarker = (edge: Edge, id: string) =>
  schema.text('\u200b', [schema.mark('comment', { id: tag + edge + ':' + id })]);

export function marker(node: PMNode) {
  if (!node.isText || node.text !== '\u200b') return undefined;
  const match = node.marks.map(mark => /^office-comment:(start|end):([\w.-]+)$/.exec(mark.attrs.id ?? '')).find(Boolean);
  return match ? { edge: match[1] as Edge, id: match[2] } : undefined;
}

export type OfficeNote = { body: string; author: string; date: string };

export function readNotes(doc: PMNode, notes: Map<string, OfficeNote>) {
  const ranges = new Map<string, { start?: number; end?: number }>();
  const transform = new Transform(doc);
  const removals: number[] = [];
  doc.descendants((node, position) => {
    const point = marker(node);
    if (!point) return;
    const range = ranges.get(point.id) ?? {};
    if (range[point.edge] !== undefined) notSupported('duplicate Office comment anchors');
    range[point.edge] = position;
    ranges.set(point.id, range);
    removals.push(position);
  });
  if (notes.size !== ranges.size || notes.size > 100) return notSupported('missing or excessive Office comment anchors');
  for (const position of removals.reverse()) transform.delete(position, position + 1);
  const comments: CommentThread[] = [];
  for (const [id, note] of notes) {
    const range = ranges.get(id);
    if (!range || range.start === undefined || range.end === undefined) return notSupported('unanchored Office comments');
    const from = transform.mapping.map(range.start);
    const to = transform.mapping.map(range.end);
    const quote = transform.doc.textBetween(from, to, ' ').trim();
    const label = [note.author, note.date].filter(Boolean).join(' · ');
    const body = label ? '[' + label + ']\n' + note.body : note.body;
    if (!quote || !note.body.trim() || from >= to ||
      new TextEncoder().encode(body).length > 8000 || new TextEncoder().encode(quote).length > 800) {
      return notSupported('an empty or oversized Office comment or anchor');
    }
    comments.push({ id: newId('c'), quote, anchor: { from, to }, authorId: '', authorName: '',
      body, createdAt: 0, resolved: false, replies: [] });
  }
  const content = docToJSON(transform.doc);
  docFromJSON(content);
  return { content, comments };
}

export function markNotes(doc: PMNode, comments: CommentThread[]) {
  if (comments.length > 100 || comments.some(comment => comment.resolved || comment.replies.length)) {
    return notSupported('resolved comments or threaded replies that cannot be represented safely');
  }
  const points: { position: number; edge: Edge; id: string }[] = [];
  for (const [index, comment] of comments.entries()) {
    if (!comment.anchor) return notSupported('an unanchored comment');
    const { from, to } = comment.anchor;
    if (from < 1 || to > doc.content.size || from >= to ||
      !doc.resolve(from).parent.inlineContent || !doc.resolve(to).parent.inlineContent ||
      !doc.textBetween(from, to, ' ').trim()) return notSupported('an invalid comment anchor');
    points.push({ position: from, edge: 'start', id: String(index) }, { position: to, edge: 'end', id: String(index) });
  }
  const transform = new Transform(doc);
  for (const point of points.sort((a, b) => b.position - a.position || (a.edge === 'end' ? 1 : -1))) {
    transform.insert(point.position, commentMarker(point.edge, point.id));
  }
  return transform.doc;
}

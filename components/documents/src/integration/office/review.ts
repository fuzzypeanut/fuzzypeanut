import type { Mark, Node as PMNode } from 'prosemirror-model';
import { Transform } from 'prosemirror-transform';
import { docFromJSON, docToJSON, newId, type DocContentJSON } from '../../model/document';
import { schema } from '../../model/schema';
import type { ChangeKind } from '../../engine/review';
import { notSupported } from './common';

const importedActor = '00000000-0000-0000-0000-000000000000';

export function sourceChange(kind: ChangeKind, author = '', date = '') {
  const parsed = date ? Date.parse(date) : 0;
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 253_402_300_799_999) return notSupported('an invalid tracked-change date');
  const source = author.trim();
  if (new TextEncoder().encode(source).length > 256 || /[\u0000-\u001f\u007f]/.test(source))
    return notSupported('an invalid tracked-change author');
  return schema.marks.reviewChange.create({ id: newId('s'), actor: importedActor, kind, time: parsed, source: source || null });
}

export function attributeImportedReview(content: DocContentJSON, actor: string) {
  const doc = docFromJSON(content);
  const transform = new Transform(doc);
  const ids = new Map<string,string>();
  doc.descendants((node, position) => {
    const mark = node.marks.find(mark => mark.type === schema.marks.reviewChange);
    if (!mark || !node.isText) return;
    let id = ids.get(mark.attrs.id);
    if (!id) { id = newId('s'); ids.set(mark.attrs.id, id); }
    transform.removeMark(position, position + node.nodeSize, mark);
    transform.addMark(position, position + node.nodeSize, mark.type.create({
      ...mark.attrs, id, actor,
      source: mark.attrs.source ?? (mark.attrs.actor === importedActor ? 'Imported reviewer' : mark.attrs.actor === actor ? null : mark.attrs.actor),
    }));
  });
  return transform.docChanged ? docToJSON(transform.doc) : content;
}

export function authorOf(mark: Mark) {
  return mark.attrs.source || mark.attrs.actor;
}

export function dateOf(mark: Mark) {
  return mark.attrs.time ? new Date(mark.attrs.time).toISOString() : '';
}

/** Each exported change must remain one decision in an independent Office editor. */
export function checkReviewExport(doc: PMNode) {
  const seen = new Set<string>();
  doc.descendants(node => {
    const mark = node.marks.find(mark => mark.type === schema.marks.reviewChange);
    if (!mark) return;
    if (!node.isText || seen.has(mark.attrs.id)) notSupported('a tracked change spanning multiple formatting runs or paragraphs');
    seen.add(mark.attrs.id);
  });
}

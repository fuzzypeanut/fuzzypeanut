import type { Node as PMNode } from 'prosemirror-model';
import { styleDef } from './styles';

export interface OutlineEntry {
  pos: number;
  level: number;
  text: string;
}

/** Title and headings in document order (headings inside tables and lists are skipped, as in most editors). */
export function documentOutline(doc: PMNode): OutlineEntry[] {
  const out: OutlineEntry[] = [];
  doc.forEach((node, offset) => {
    if (node.type.name !== 'paragraph') return;
    const level = styleDef(node.attrs.style).outlineLevel;
    if (level === undefined) return;
    const text = node.textContent.trim();
    if (text) out.push({ pos: offset, level, text });
  });
  return out;
}

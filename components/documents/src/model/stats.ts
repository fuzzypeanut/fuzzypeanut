import type { Node as PMNode } from 'prosemirror-model';

export interface TextStats {
  words: number;
  characters: number;
  charactersNoSpaces: number;
}

/** Plain text of a slice of the document; blocks are separated by newlines. */
export function plainText(doc: PMNode, from = 0, to = doc.content.size): string {
  return doc.textBetween(from, to, '\n', (leaf) => (leaf.type.name === 'hard_break' ? '\n' : ''));
}

const WORD_RE = /[\p{L}\p{N}]+(?:['’\-.][\p{L}\p{N}]+)*/gu;

export function countText(text: string): TextStats {
  const words = text.match(WORD_RE)?.length ?? 0;
  const chars = [...text.replace(/\n/g, '')];
  return {
    words,
    characters: chars.length,
    charactersNoSpaces: chars.filter((c) => !/\s/.test(c)).length,
  };
}

export function docStats(doc: PMNode, from?: number, to?: number): TextStats {
  return countText(plainText(doc, from, to));
}

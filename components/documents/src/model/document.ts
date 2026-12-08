/**
 * The persisted document format and helpers to convert between it and ProseMirror nodes.
 */
import { Node as PMNode } from 'prosemirror-model';
import { validatePage, validateTree } from './input';
import { schema } from './schema';
import { DEFAULT_HEADER_FOOTER, DEFAULT_PAGE, type HeaderFooterSetup, type PageSetup } from './page';

export const FORMAT_VERSION = 1;

/** ProseMirror JSON of the document node. */
export type DocContentJSON = { type: 'doc'; attrs?: Record<string, unknown>; content?: unknown[] };

export interface CommentReply {
  id: string;
  authorId: string;
  authorName: string;
  body: string;
  createdAt: number;
  editedAt?: number;
}

export interface CommentThread {
  id: string;
  /** The text the comment was anchored to when created. */
  quote: string;
  anchor?: { from: number; to: number };
  authorId: string;
  authorName: string;
  body: string;
  createdAt: number;
  editedAt?: number;
  resolved: boolean;
  resolvedAt?: number;
  replies: CommentReply[];
}

/** Everything needed to restore a document. */
export interface StoredDocument {
  formatVersion: number;
  id: string;
  title: string;
  content: DocContentJSON;
  createdAt: number;
  updatedAt: number;
  collaborationVersion?: number;
  accessRole?: 'owner' | 'editor' | 'commenter' | 'viewer';
}

export interface DocumentSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
}

/** A portable bundle (used by the native .fpdoc download/import format). */
export interface DocumentBundle {
  format: 'fuzzypeanut-document';
  formatVersion: number;
  title: string;
  content: DocContentJSON;
  comments: CommentThread[];
}

export function newId(prefix = ''): string {
  const rand = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36);
  return prefix + rand.replace(/-/g, '').slice(0, 16);
}

export function emptyDoc(page: PageSetup = DEFAULT_PAGE, headerFooter: HeaderFooterSetup = DEFAULT_HEADER_FOOTER): PMNode {
  return schema.node('doc', { page, headerFooter }, [schema.node('paragraph')]);
}

/** Parses stored JSON, repairing missing attributes. Throws on structurally invalid content. */
export function docFromJSON(json: DocContentJSON | unknown): PMNode {
  validateTree(json);
  const j = json as DocContentJSON;
  if (!j || j.type !== 'doc') throw new Error('Not a document');
  const attrs = { ...(j.attrs ?? {}) } as Record<string, unknown>;
  attrs.page = { ...DEFAULT_PAGE, ...(attrs.page as object), margins: { ...DEFAULT_PAGE.margins, ...((attrs.page as PageSetup)?.margins ?? {}) } };
  validatePage(attrs.page as PageSetup);
  const hf = (attrs.headerFooter ?? {}) as Partial<HeaderFooterSetup>;
  attrs.headerFooter = {
    ...DEFAULT_HEADER_FOOTER,
    ...hf,
    header: { ...DEFAULT_HEADER_FOOTER.header, ...(hf.header ?? {}) },
    footer: { ...DEFAULT_HEADER_FOOTER.footer, ...(hf.footer ?? {}) },
    firstHeader: { ...DEFAULT_HEADER_FOOTER.firstHeader, ...(hf.firstHeader ?? {}) },
    firstFooter: { ...DEFAULT_HEADER_FOOTER.firstFooter, ...(hf.firstFooter ?? {}) },
  };
  const content = j.content && j.content.length ? j.content : [{ type: 'paragraph' }];
  const node = schema.nodeFromJSON({ type: 'doc', attrs, content });
  node.check();
  return node;
}

export function docToJSON(doc: PMNode): DocContentJSON {
  return doc.toJSON() as DocContentJSON;
}

export function pageSetupOf(doc: PMNode): PageSetup {
  return doc.attrs.page as PageSetup;
}

export function headerFooterOf(doc: PMNode): HeaderFooterSetup {
  return doc.attrs.headerFooter as HeaderFooterSetup;
}

export function createStoredDocument(title = 'Untitled document', content?: DocContentJSON): StoredDocument {
  const now = Date.now();
  return {
    formatVersion: FORMAT_VERSION,
    id: newId('d'),
    title,
    content: content ?? docToJSON(emptyDoc()),
    createdAt: now,
    updatedAt: now,
  };
}

/** Collects the ids of all comment marks in the document, in document order. */
export function commentIdsInDoc(doc: PMNode): string[] {
  const ids: string[] = [];
  doc.descendants((node) => {
    for (const m of node.marks) if (m.type.name === 'comment' && !ids.includes(m.attrs.id)) ids.push(m.attrs.id);
  });
  return ids;
}

/** Finds the document range covered by a comment mark. */
export function commentRange(doc: PMNode, id: string): { from: number; to: number } | null {
  let from = -1;
  let to = -1;
  doc.descendants((node, pos) => {
    if (node.marks.some((m) => m.type.name === 'comment' && m.attrs.id === id)) {
      if (from < 0) from = pos;
      to = pos + node.nodeSize;
    }
  });
  return from < 0 ? null : { from, to };
}


/** Keep the original range if it still matches. Reattach only an unambiguous quote. */
export function anchoredRange(doc: PMNode, thread: Pick<CommentThread,'anchor'|'quote'>) {
  const {anchor,quote} = thread;
  if (!anchor || !quote) return null;
  if (anchor.from >= 0 && anchor.from < anchor.to && anchor.to <= doc.content.size &&
      doc.textBetween(anchor.from,anchor.to,' ').startsWith(quote)) return anchor;
  let range: {from:number; to:number} | null = null;
  let ambiguous = false;
  doc.descendants((node,pos) => {
    if (!node.isText) return !ambiguous;
    const text = node.text ?? '';
    const at = text.indexOf(quote);
    if (at < 0) return false;
    if (range || text.indexOf(quote,at+1) >= 0) ambiguous = true;
    else range = {from:pos+at,to:pos+at+quote.length};
    return false;
  });
  return ambiguous ? null : range;
}

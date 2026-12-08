/**
 * Editing commands. Each is a ProseMirror command `(state, dispatch?) => boolean`, so they can be
 * tested with a bare EditorState and no DOM.
 */
import { type Command, EditorState, NodeSelection, Selection, TextSelection, type Transaction } from 'prosemirror-state';
import type { Attrs, MarkType, Node as PMNode, NodeType, ResolvedPos } from 'prosemirror-model';
import { Fragment } from 'prosemirror-model';
import { toggleMark, lift, setBlockType } from 'prosemirror-commands';
import { liftListItem, sinkListItem, wrapInList } from 'prosemirror-schema-list';
import { schema, type Align, type ParagraphAttrs } from '../model/schema';
import { FONT_SIZES, INDENT_STEP, MAX_FONT_SIZE, MIN_FONT_SIZE, styleDef, type ParagraphStyleId } from '../model/styles';
import type { HeaderFooterSetup, PageSetup } from '../model/page';

const S = schema;
void setBlockType;

/* ------------------------------------------------------------------ marks */

export const toggleBold = toggleMark(S.marks.bold);
export const toggleItalic = toggleMark(S.marks.italic);
export const toggleUnderline = toggleMark(S.marks.underline);
export const toggleStrike = toggleMark(S.marks.strike);
export const toggleSuperscript = toggleMark(S.marks.superscript);
export const toggleSubscript = toggleMark(S.marks.subscript);

/** True when the mark is active over the whole selection (or stored at the cursor). */
export function markActive(state: EditorState, type: MarkType): boolean {
  const { from, $from, to, empty } = state.selection;
  if (empty) return !!type.isInSet(state.storedMarks || $from.marks());
  let all = true;
  let any = false;
  state.doc.nodesBetween(from, to, (node) => {
    if (node.isText) {
      any = true;
      if (!type.isInSet(node.marks)) all = false;
    }
  });
  return any && all;
}

/**
 * The value of a mark attribute across the selection: the shared value, `null` when the mark is absent
 * everywhere, or `undefined` when the selection is mixed.
 */
export function markAttr(state: EditorState, type: MarkType, attr: string): unknown {
  const { from, $from, to, empty } = state.selection;
  if (empty) {
    const m = type.isInSet(state.storedMarks || $from.marks());
    return m ? m.attrs[attr] : null;
  }
  let value: unknown = 'unset';
  let mixed = false;
  state.doc.nodesBetween(from, to, (node) => {
    if (!node.isText || mixed) return;
    const m = type.isInSet(node.marks);
    const v = m ? m.attrs[attr] : null;
    if (value === 'unset') value = v;
    else if (value !== v) mixed = true;
  });
  if (mixed) return undefined;
  return value === 'unset' ? null : value;
}

/** Applies a mark with attributes over the selection (or as a stored mark at the cursor). `null` removes it. */
export function setMark(type: MarkType, attrs: Attrs | null): Command {
  return (state, dispatch) => {
    if (dispatch) {
      const tr = state.tr;
      const { empty, ranges } = state.selection;
      if (empty) {
        if (attrs) tr.addStoredMark(type.create(attrs));
        else tr.removeStoredMark(type);
      } else {
        for (const r of ranges) {
          const from = r.$from.pos;
          const to = r.$to.pos;
          tr.removeMark(from, to, type);
          if (attrs) tr.addMark(from, to, type.create(attrs));
        }
      }
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

export const setFontFamily = (family: string | null) => setMark(S.marks.fontFamily, family ? { family } : null);
export const setFontSize = (size: number | null) =>
  setMark(S.marks.fontSize, size ? { size: Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, Math.round(size * 2) / 2)) } : null);
export const setTextColor = (color: string | null) => setMark(S.marks.color, color ? { color } : null);
export const setHighlight = (color: string | null) => setMark(S.marks.highlight, color ? { color } : null);

/** Effective font size (pt) at the selection: the mark value or the paragraph style's size; undefined if mixed. */
export function currentFontSize(state: EditorState): number | undefined {
  const v = markAttr(state, S.marks.fontSize, 'size');
  if (v === undefined) return undefined;
  if (typeof v === 'number') return v;
  const para = state.selection.$from.parent;
  return styleDef(para.attrs.style).fontSize;
}

/** Steps the font size through the standard sizes, by one point outside that range. */
export function stepFontSize(direction: 1 | -1): Command {
  return (state, dispatch) => {
    const current = currentFontSize(state) ?? 11;
    let next: number;
    if (direction > 0) next = FONT_SIZES.find((s) => s > current) ?? current + 1;
    else next = [...FONT_SIZES].reverse().find((s) => s < current) ?? current - 1;
    return setFontSize(Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, next)))(state, dispatch);
  };
}

const KEEP_ON_CLEAR = new Set(['link', 'comment']);

/** Removes text formatting and paragraph overrides (alignment, indents, spacing). Keeps links and comments. */
export const clearFormatting: Command = (state, dispatch) => {
  if (dispatch) {
    const tr = state.tr;
    const { from, to, empty } = state.selection;
    if (empty) tr.setStoredMarks([]);
    else
      for (const name of Object.keys(S.marks)) if (!KEEP_ON_CLEAR.has(name)) tr.removeMark(from, to, S.marks[name]);
    forEachParagraph(state, (node, pos) => {
      tr.setNodeMarkup(pos, undefined, {
        ...node.attrs,
        align: null,
        indent: 0,
        firstIndent: 0,
        rightIndent: 0,
        lineHeight: null,
        spaceBefore: null,
        spaceAfter: null,
      });
    });
    dispatch(tr);
  }
  return true;
};

export type CaseChange = 'lower' | 'upper' | 'title';

export function changeCase(kind: CaseChange): Command {
  return (state, dispatch) => {
    const { from, to, empty } = state.selection;
    if (empty) return false;
    if (dispatch) {
      const tr = state.tr;
      state.doc.nodesBetween(from, to, (node, pos) => {
        if (!node.isText) return;
        const start = Math.max(from, pos);
        const end = Math.min(to, pos + node.nodeSize);
        const text = node.text!.slice(start - pos, end - pos);
        let out = text;
        if (kind === 'lower') out = text.toLowerCase();
        else if (kind === 'upper') out = text.toUpperCase();
        else out = text.toLowerCase().replace(/(^|[\s\-("'“])(\p{L})/gu, (_, a, b) => a + b.toUpperCase());
        if (out !== text) tr.replaceWith(tr.mapping.map(start), tr.mapping.map(end), S.text(out, node.marks));
      });
      dispatch(tr.setSelection(TextSelection.create(tr.doc, from, to)));
    }
    return true;
  };
}

/* ------------------------------------------------------------- paragraphs */

/** Calls fn for every paragraph touched by the selection. */
export function forEachParagraph(state: EditorState, fn: (node: PMNode, pos: number) => void) {
  const { from, to } = state.selection;
  state.doc.nodesBetween(from, to, (node, pos) => {
    if (node.type === S.nodes.paragraph) {
      fn(node, pos);
      return false;
    }
    return true;
  });
}

export function setParagraphAttrs(patch: Partial<ParagraphAttrs> | ((attrs: ParagraphAttrs) => Partial<ParagraphAttrs>)): Command {
  return (state, dispatch) => {
    let found = false;
    const tr = state.tr;
    forEachParagraph(state, (node, pos) => {
      found = true;
      const p = typeof patch === 'function' ? patch(node.attrs as ParagraphAttrs) : patch;
      tr.setNodeMarkup(pos, undefined, { ...node.attrs, ...p });
    });
    if (!found) return false;
    if (dispatch) dispatch(tr.scrollIntoView());
    return true;
  };
}

/** Shared value of a paragraph attribute in the selection, or undefined if mixed. */
export function paragraphAttr<K extends keyof ParagraphAttrs>(state: EditorState, key: K): ParagraphAttrs[K] | undefined {
  let value: ParagraphAttrs[K] | undefined;
  let first = true;
  let mixed = false;
  forEachParagraph(state, (node) => {
    if (first) {
      value = node.attrs[key];
      first = false;
    } else if (node.attrs[key] !== value) mixed = true;
  });
  if (first) return state.selection.$from.parent.attrs[key];
  return mixed ? undefined : value;
}

export const setParagraphStyle = (style: ParagraphStyleId) =>
  setParagraphAttrs((a) => (a.style === style ? {} : { style, spaceBefore: null, spaceAfter: null }));

export const setAlign = (align: Align) => setParagraphAttrs({ align: align === 'left' ? null : align });
export const setLineHeight = (lineHeight: number | null) => setParagraphAttrs({ lineHeight });

/** Toggles extra space before/after paragraphs (Docs-style "Add space before/after"). */
export function toggleParagraphSpace(which: 'before' | 'after', amount = 10): Command {
  return setParagraphAttrs((a) => {
    const key = which === 'before' ? 'spaceBefore' : 'spaceAfter';
    const def = which === 'before' ? styleDef(a.style).spaceBefore : styleDef(a.style).spaceAfter;
    const current = a[key] ?? def;
    return { [key]: current > 0 ? 0 : amount } as Partial<ParagraphAttrs>;
  });
}

function findListItemDepth($pos: ResolvedPos): number {
  for (let d = $pos.depth; d > 0; d--) if ($pos.node(d).type === S.nodes.list_item) return d;
  return -1;
}

export function isInList(state: EditorState): boolean {
  return findListItemDepth(state.selection.$from) >= 0;
}

/** Increase/decrease indent: nests list items, or changes the paragraph's left indent by 0.5". */
export function indent(direction: 1 | -1): Command {
  return (state, dispatch) => {
    if (isInList(state)) {
      if (direction > 0) return sinkListItem(S.nodes.list_item)(state, dispatch) || true;
      return liftListItem(S.nodes.list_item)(state, dispatch);
    }
    return setParagraphAttrs((a) => ({ indent: Math.max(0, Math.min(468, (a.indent || 0) + direction * INDENT_STEP)) }))(state, dispatch);
  };
}

/* ------------------------------------------------------------------ lists */

export type ListKind = 'bullet' | 'ordered' | 'check';

/** The innermost list around the selection, with its position. */
export function currentList(state: EditorState): { node: PMNode; pos: number } | null {
  const $from = state.selection.$from;
  for (let d = $from.depth; d > 0; d--) {
    const n = $from.node(d);
    if (n.type === S.nodes.bullet_list || n.type === S.nodes.ordered_list) return { node: n, pos: $from.before(d) };
  }
  return null;
}

export function listKindOf(node: PMNode): ListKind {
  if (node.type === S.nodes.ordered_list) return 'ordered';
  return node.attrs.listStyle === 'check' ? 'check' : 'bullet';
}

export function activeListKind(state: EditorState): ListKind | null {
  const l = currentList(state);
  return l ? listKindOf(l.node) : null;
}

/**
 * Toggles a list: removes it when the selection is already in a list of this kind, converts a list
 * of another kind, or wraps the selected paragraphs.
 */
export function toggleList(kind: ListKind, listStyle?: string): Command {
  return (state, dispatch) => {
    const type = kind === 'ordered' ? S.nodes.ordered_list : S.nodes.bullet_list;
    const style = listStyle ?? (kind === 'check' ? 'check' : kind === 'ordered' ? 'decimal' : 'disc');
    const existing = currentList(state);
    if (existing) {
      const sameKind = listKindOf(existing.node) === kind;
      if (sameKind && (!listStyle || existing.node.attrs.listStyle === listStyle)) {
        // Remove the list formatting from the selected items.
        let cmdState = state;
        let changed = false;
        const tr0 = state.tr;
        // Lift repeatedly until the selection is out of all lists.
        for (let i = 0; i < 10 && findListItemDepth(cmdState.selection.$from) >= 0; i++) {
          let next: Transaction | null = null;
          liftListItem(S.nodes.list_item)(cmdState, (tr) => (next = tr));
          if (!next) break;
          for (const step of (next as Transaction).steps) tr0.step(step);
          cmdState = cmdState.apply(next);
          changed = true;
        }
        if (!changed) return false;
        if (dispatch) dispatch(tr0.setSelection(state.selection.map(tr0.doc, tr0.mapping)));
        return true;
      }
      if (dispatch) {
        const tr = state.tr.setNodeMarkup(existing.pos, type, { ...(type === S.nodes.ordered_list ? { order: 1 } : {}), listStyle: style });
        dispatch(tr);
      }
      return true;
    }
    return wrapInList(type, { listStyle: style })(state, dispatch);
  };
}

export function setListStyle(listStyle: string): Command {
  return (state, dispatch) => {
    const l = currentList(state);
    if (!l) return false;
    if (dispatch) dispatch(state.tr.setNodeMarkup(l.pos, undefined, { ...l.node.attrs, listStyle }));
    return true;
  };
}

/** Toggles the checkbox of the list item at `pos` (a position inside the item). */
export function toggleChecked(itemPos: number): Command {
  return (state, dispatch) => {
    const node = state.doc.nodeAt(itemPos);
    if (!node || node.type !== S.nodes.list_item) return false;
    if (dispatch) dispatch(state.tr.setNodeMarkup(itemPos, undefined, { ...node.attrs, checked: !node.attrs.checked }));
    return true;
  };
}

export const liftOut: Command = lift;

/* ----------------------------------------------------------------- inserts */

function insertBlock(node: PMNode): Command {
  return (state, dispatch) => {
    if (dispatch) {
      const tr = state.tr.replaceSelectionWith(node, false);
      // Locate the inserted block, then make sure there's somewhere to keep typing after it.
      const start = tr.mapping.map(state.selection.from, -1);
      let insertedPos = -1;
      tr.doc.nodesBetween(Math.max(0, start - 2), Math.min(tr.doc.content.size, start + node.nodeSize + 2), (n, pos) => {
        if (insertedPos < 0 && n.type === node.type && pos >= start - 2) insertedPos = pos;
        return insertedPos < 0;
      });
      if (insertedPos >= 0) {
        const after = insertedPos + tr.doc.nodeAt(insertedPos)!.nodeSize;
        const next = tr.doc.resolve(after).nodeAfter;
        if (!next) {
          tr.insert(after, S.nodes.paragraph.create());
          tr.setSelection(TextSelection.create(tr.doc, after + 1));
        } else tr.setSelection(Selection.near(tr.doc.resolve(after + (next.isTextblock ? 1 : 0)), 1));
      }
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

export const insertPageBreak: Command = (state, dispatch) => insertBlock(S.nodes.page_break.create())(state, dispatch);
export const insertHorizontalRule: Command = (state, dispatch) => insertBlock(S.nodes.horizontal_rule.create())(state, dispatch);

export function createTable(rows: number, cols: number): PMNode {
  const cell = () => S.nodes.table_cell.createAndFill()!;
  const row = () => S.nodes.table_row.create(null, Fragment.from(Array.from({ length: cols }, cell)));
  return S.nodes.table.create(null, Fragment.from(Array.from({ length: rows }, row)));
}

export function insertTable(rows: number, cols: number): Command {
  return (state, dispatch) => {
    if (rows < 1 || cols < 1) return false;
    if (dispatch) {
      const table = createTable(Math.min(rows, 50), Math.min(cols, 20));
      const tr = state.tr.replaceSelectionWith(table, false);
      // Find the inserted table and place the cursor in its first cell.
      const mapped = tr.mapping.map(state.selection.from, -1);
      let tablePos = -1;
      tr.doc.nodesBetween(Math.max(0, mapped - 2), Math.min(tr.doc.content.size, mapped + table.nodeSize + 2), (n, p) => {
        if (tablePos < 0 && n.type === S.nodes.table) tablePos = p;
        return tablePos < 0;
      });
      if (tablePos >= 0) {
        const tableNode = tr.doc.nodeAt(tablePos)!;
        const end = tablePos + tableNode.nodeSize;
        if (!tr.doc.resolve(end).nodeAfter) tr.insert(end, S.nodes.paragraph.create());
        tr.setSelection(TextSelection.create(tr.doc, tablePos + 4));
      }
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

export interface ImageAttrs {
  src: string;
  alt?: string;
  width?: number | null;
  height?: number | null;
  wrap?: 'inline' | 'left' | 'right' | 'block';
}

export function insertImage(attrs: ImageAttrs): Command {
  return (state, dispatch) => {
    if (dispatch) {
      const node = S.nodes.image.create({ alt: '', wrap: 'inline', ...attrs });
      dispatch(state.tr.replaceSelectionWith(node).scrollIntoView());
    }
    return true;
  };
}

export function setImageAttrs(attrs: Partial<ImageAttrs>): Command {
  return (state, dispatch) => {
    const sel = state.selection;
    if (!(sel instanceof NodeSelection) || sel.node.type !== S.nodes.image) return false;
    if (dispatch) {
      const tr = state.tr.setNodeMarkup(sel.from, undefined, { ...sel.node.attrs, ...attrs });
      tr.setSelection(NodeSelection.create(tr.doc, sel.from));
      dispatch(tr);
    }
    return true;
  };
}

export function selectedImage(state: EditorState): { node: PMNode; pos: number } | null {
  const sel = state.selection;
  if (sel instanceof NodeSelection && sel.node.type === S.nodes.image) return { node: sel.node, pos: sel.from };
  return null;
}

export function insertText(text: string): Command {
  return (state, dispatch) => {
    if (dispatch) dispatch(state.tr.insertText(text).scrollIntoView());
    return true;
  };
}

/* ------------------------------------------------------------------ links */

/** The extent of the link mark around `pos`, if any. */
export function linkRangeAt(state: EditorState, pos: number): { from: number; to: number; href: string } | null {
  const $pos = state.doc.resolve(pos);
  const parent = $pos.parent;
  const start = $pos.start();
  const index = $pos.index();
  const candidates = [index, index - 1];
  for (const i of candidates) {
    if (i < 0 || i >= parent.childCount) continue;
    const child = parent.child(i);
    const mark = S.marks.link.isInSet(child.marks);
    if (!mark) continue;
    let from = start;
    for (let j = 0; j < i; j++) from += parent.child(j).nodeSize;
    let to = from + child.nodeSize;
    for (let j = i - 1; j >= 0 && mark.isInSet(parent.child(j).marks); j--) from -= parent.child(j).nodeSize;
    for (let j = i + 1; j < parent.childCount && mark.isInSet(parent.child(j).marks); j++) to += parent.child(j).nodeSize;
    if (pos < from || pos > to) continue;
    return { from, to, href: mark.attrs.href };
  }
  return null;
}

/** Normalises user input to a safe URL (adds https:// when missing; rejects script URLs). */
export function normalizeUrl(input: string): string | null {
  const v = input.trim();
  if (!v) return null;
  if (/^(javascript|vbscript|data):/i.test(v)) return null;
  if (/^(https?:|mailto:|tel:|ftp:|#|\/)/i.test(v)) return v;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return `mailto:${v}`;
  return `https://${v}`;
}

/** Sets a link on the selection, the link under the cursor, or inserts `text` as a new link. */
export function setLink(href: string, text?: string): Command {
  return (state, dispatch) => {
    const url = normalizeUrl(href);
    if (!url) return false;
    if (dispatch) {
      const tr = state.tr;
      let { from, to, empty } = state.selection;
      const existing = empty ? linkRangeAt(state, from) : null;
      if (existing) ({ from, to } = existing);
      const mark = S.marks.link.create({ href: url });
      if (text != null && text !== state.doc.textBetween(from, to)) {
        const label = text || url;
        const marks = (empty && !existing ? state.storedMarks || state.selection.$from.marks() : state.doc.resolve(from + 1).marks()).filter(
          (m) => m.type !== S.marks.link,
        );
        tr.replaceWith(from, to, S.text(label, [...marks, mark]));
        to = from + label.length;
      } else if (from === to) {
        tr.insertText(url, from);
        to = from + url.length;
        tr.addMark(from, to, mark);
      } else {
        tr.removeMark(from, to, S.marks.link).addMark(from, to, mark);
      }
      tr.setSelection(TextSelection.create(tr.doc, to));
      tr.removeStoredMark(S.marks.link);
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

export const removeLink: Command = (state, dispatch) => {
  let { from, to, empty } = state.selection;
  if (empty) {
    const r = linkRangeAt(state, from);
    if (!r) return false;
    ({ from, to } = r);
  }
  if (dispatch) dispatch(state.tr.removeMark(from, to, S.marks.link));
  return true;
};

/* ---------------------------------------------------------------- comments */

export function addCommentMark(id: string): Command {
  return (state, dispatch) => {
    const { from, to, empty } = state.selection;
    if (empty) return false;
    if (dispatch) dispatch(state.tr.addMark(from, to, S.marks.comment.create({ id })));
    return true;
  };
}

export function removeCommentMark(id: string): Command {
  return (state, dispatch) => {
    const tr = state.tr;
    let found = false;
    state.doc.descendants((node, pos) => {
      const m = node.marks.find((mk) => mk.type === S.marks.comment && mk.attrs.id === id);
      if (m) {
        found = true;
        tr.removeMark(pos, pos + node.nodeSize, m);
      }
    });
    if (!found) return false;
    if (dispatch) dispatch(tr.setMeta('addToHistory', false));
    return true;
  };
}

/** Comment ids at the cursor/selection start. */
export function commentIdsAt(state: EditorState): string[] {
  const { $from, empty, from, to } = state.selection;
  const marks = empty ? [...$from.marks(), ...($from.nodeAfter?.marks ?? [])] : [];
  if (!empty) state.doc.nodesBetween(from, to, (n) => void marks.push(...n.marks));
  return [...new Set(marks.filter((m) => m.type === S.marks.comment).map((m) => m.attrs.id as string))];
}

/* ------------------------------------------------------------- page setup */

export function setPageSetup(page: PageSetup): Command {
  return (state, dispatch) => {
    if (dispatch) dispatch(state.tr.setDocAttribute('page', page));
    return true;
  };
}

export function setHeaderFooter(hf: HeaderFooterSetup): Command {
  return (state, dispatch) => {
    if (dispatch) dispatch(state.tr.setDocAttribute('headerFooter', hf));
    return true;
  };
}

/** Replaces the whole document (e.g. restoring a version); undoable. */
export function replaceDocument(doc: PMNode): Command {
  return (state, dispatch) => {
    if (dispatch) {
      const tr = state.tr.replaceWith(0, state.doc.content.size, doc.content);
      tr.setDocAttribute('page', doc.attrs.page).setDocAttribute('headerFooter', doc.attrs.headerFooter);
      tr.setSelection(TextSelection.atStart(tr.doc));
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

export const nodeTypeIs = (node: PMNode | null | undefined, type: NodeType) => !!node && node.type === type;

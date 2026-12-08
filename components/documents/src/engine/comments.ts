/**
 * Draws highlights for open comment threads. The comment marks live in the document; which threads are
 * open (and which is active) comes from the comments service via plugin metadata.
 */
import { Plugin, PluginKey, type Command } from 'prosemirror-state';
import { Decoration, DecorationSet } from 'prosemirror-view';
import { anchoredRange, type CommentThread } from '../model/document';
import type { Node as PMNode } from 'prosemirror-model';

export interface CommentHighlightState {
  open: Set<string>;
  active: string | null;
  decorations: DecorationSet;
  anchored: Pick<CommentThread,'id'|'anchor'|'quote'>[];
}

export const commentsKey = new PluginKey<CommentHighlightState>('comments');

function build(doc: PMNode, open: Set<string>, active: string | null, anchored: CommentHighlightState['anchored']): DecorationSet {
  if (!open.size) return DecorationSet.empty;
  const decos: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (!node.isInline) return true;
    for (const m of node.marks) {
      if (m.type.name !== 'comment' || !open.has(m.attrs.id)) continue;
      const cls = m.attrs.id === active ? 'fp-comment fp-comment-active' : 'fp-comment';
      decos.push(Decoration.inline(pos, pos + node.nodeSize, { class: cls, 'data-thread': m.attrs.id }));
    }
    return false;
  });
  for (const thread of anchored) {
    const range = anchoredRange(doc,thread);
    if (!range || !open.has(thread.id)) continue;
    const cls = thread.id === active ? 'fp-comment fp-comment-active' : 'fp-comment';
    decos.push(Decoration.inline(range.from,range.to,{class:cls,'data-thread':thread.id}));
  }
  return DecorationSet.create(doc, decos);
}

export function commentsPlugin() {
  return new Plugin<CommentHighlightState>({
    key: commentsKey,
    state: {
      init: () => ({ open: new Set(), active: null, anchored: [], decorations: DecorationSet.empty }),
      apply(tr, value, _old, state) {
        const meta = tr.getMeta(commentsKey) as { open?: Set<string>; active?: string | null; anchored?: CommentHighlightState['anchored'] } | undefined;
        if (meta) {
          const open = meta.open ?? value.open;
          const active = meta.active !== undefined ? meta.active : value.active;
          const anchored = meta.anchored ?? value.anchored;
          return { open, active, anchored, decorations: build(state.doc, open, active, anchored) };
        }
        if (tr.docChanged) return { ...value, decorations: build(state.doc, value.open, value.active, value.anchored) };
        return value;
      },
    },
    props: {
      decorations: (state) => commentsKey.getState(state)!.decorations,
    },
  });
}

export function setCommentHighlights(open: Set<string>, active: string | null, anchored: CommentHighlightState['anchored'] = []): Command {
  return (state, dispatch) => {
    if (dispatch) dispatch(state.tr.setMeta(commentsKey, { open, active, anchored }).setMeta('addToHistory', false));
    return true;
  };
}

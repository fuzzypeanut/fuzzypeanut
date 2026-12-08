/**
 * Structural key bindings (Enter, Backspace, Tab…). Formatting shortcuts come from the command registry.
 */
import { keymap } from 'prosemirror-keymap';
import { baseKeymap, chainCommands, splitBlockAs, newlineInCode, createParagraphNear, liftEmptyBlock, exitCode } from 'prosemirror-commands';
import { liftListItem, sinkListItem, splitListItem } from 'prosemirror-schema-list';
import { goToNextCell } from 'prosemirror-tables';
import type { Command } from 'prosemirror-state';
import { schema } from '../model/schema';
import { styleDef } from '../model/styles';
import { indent, isInList } from './commands';

const S = schema;

/** Enter at the end of a heading starts normal text; alignment and indents carry over. */
const splitParagraph = splitBlockAs((node, atEnd) => {
  if (node.type !== S.nodes.paragraph) return null;
  const isHeading = styleDef(node.attrs.style).id !== 'normal';
  if (atEnd && isHeading) return { type: S.nodes.paragraph, attrs: { ...node.attrs, style: 'normal', spaceBefore: null, spaceAfter: null } };
  return { type: S.nodes.paragraph, attrs: node.attrs };
});

const hardBreak: Command = chainCommands(exitCode, (state, dispatch) => {
  if (dispatch) dispatch(state.tr.replaceSelectionWith(S.nodes.hard_break.create()).scrollIntoView());
  return true;
});

function atParagraphStart(state: Parameters<Command>[0]) {
  const { $from, empty } = state.selection;
  return empty && $from.parent.type === S.nodes.paragraph && $from.parentOffset === 0;
}

/** Backspace at the start of a list item removes the bullet; at the start of an indented paragraph it outdents. */
const backspaceStructure: Command = (state, dispatch) => {
  if (!atParagraphStart(state)) return false;
  const { $from } = state.selection;
  if ($from.depth >= 2 && $from.node(-1).type === S.nodes.list_item && $from.index(-1) === 0) {
    return liftListItem(S.nodes.list_item)(state, dispatch);
  }
  if ($from.parent.attrs.indent > 0 || $from.parent.attrs.firstIndent > 0) {
    if (dispatch) {
      const a = $from.parent.attrs;
      const next = a.firstIndent > 0 ? { firstIndent: 0 } : { indent: Math.max(0, a.indent - 36) };
      dispatch(state.tr.setNodeMarkup($from.before(), undefined, { ...a, ...next }));
    }
    return true;
  }
  return false;
};

const tab: Command = (state, dispatch) => {
  if (goToNextCell(1)(state, dispatch)) return true;
  if (isInList(state)) {
    sinkListItem(S.nodes.list_item)(state, dispatch);
    return true;
  }
  if (dispatch) dispatch(state.tr.insertText('\t').scrollIntoView());
  return true;
};

const shiftTab: Command = (state, dispatch) => {
  if (goToNextCell(-1)(state, dispatch)) return true;
  if (isInList(state)) {
    liftListItem(S.nodes.list_item)(state, dispatch);
    return true;
  }
  indent(-1)(state, dispatch);
  return true;
};

export function structuralKeymap() {
  return keymap({
    Enter: chainCommands(splitListItem(S.nodes.list_item, { checked: false }), newlineInCode, createParagraphNear, liftEmptyBlock, splitParagraph),
    'Shift-Enter': hardBreak,
    'Mod-Enter': () => false, // handled by the command registry (page break)
    Backspace: backspaceStructure,
    Tab: tab,
    'Shift-Tab': shiftTab,
  });
}

export function baseKeys() {
  return keymap(baseKeymap);
}

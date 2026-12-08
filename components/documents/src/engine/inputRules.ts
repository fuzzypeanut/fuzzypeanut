/** Autoformat while typing: lists, quotes, dashes and ellipses. */
import { inputRules, wrappingInputRule, InputRule, smartQuotes, ellipsis, emDash } from 'prosemirror-inputrules';
import { schema } from '../model/schema';

const S = schema;

export function autoformat() {
  return inputRules({
    rules: [
      ...smartQuotes,
      ellipsis,
      emDash,
      new InputRule(/(^|[^-])->$/, (state, match, start, end) => state.tr.insertText(match[1] + '→', start, end)),
      new InputRule(/\(c\)$/i, (state, _m, start, end) => state.tr.insertText('©', start, end)),
      wrappingInputRule(/^\s*([-*])\s$/, S.nodes.bullet_list, { listStyle: 'disc' }),
      wrappingInputRule(/^\s*\[\s?\]\s$/, S.nodes.bullet_list, { listStyle: 'check' }),
      wrappingInputRule(
        /^(\d+)[.)]\s$/,
        S.nodes.ordered_list,
        (match) => ({ order: +match[1], listStyle: 'decimal' }),
        (match, node) => node.childCount + node.attrs.order === +match[1],
      ),
    ],
  });
}

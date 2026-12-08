import { inertMarkup } from '../model/input';
/**
 * EditorController: owns the ProseMirror view and exposes a small, framework-neutral API.
 * The Svelte UI talks to the editor only through this class and the commands in ./commands.
 */
import { EditorState, type Command, type Plugin, type Transaction } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { history, undo, redo, undoDepth, redoDepth, closeHistory } from 'prosemirror-history';
import { dropCursor } from 'prosemirror-dropcursor';
import { gapCursor } from 'prosemirror-gapcursor';
import { columnResizing, tableEditing, fixTables } from 'prosemirror-tables';
import type { Node as PMNode } from 'prosemirror-model';
import { schema } from '../model/schema';
import { autoformat } from './inputRules';
import { baseKeys, structuralKeymap } from './keymap';
import { findPlugin } from './find';
import { commentsPlugin } from './comments';
import { createPagination, paginationKey, type PaginationState } from './pagination';
import { ImageView } from './imageView';
import { toggleChecked } from './commands';

export interface EditorOptions {
  doc: PMNode;
  /** Extra plugins placed before the built-in ones (e.g. the app's shortcut keymap). */
  plugins?: Plugin[];
  editable?: () => boolean;
  spellcheck?: boolean;
  nativeImages?: boolean;
  reviewTransaction?: (state: EditorState, tr: Transaction) => Transaction | null;
  onTransaction?: (tr: Transaction, state: EditorState) => void;
  onLayout?: (layout: PaginationState) => void;
  /** Called for image files pasted or dropped; resolve with nothing to ignore. */
  onImageFiles?: (files: File[], pos: number | null) => void;
  onContextMenu?: (event: MouseEvent) => void;
  /** Gap between pages in px. */
  pageGap?: number;
}

export function createEditorState(doc: PMNode, plugins: Plugin[]): EditorState {
  let state = EditorState.create({ doc, plugins });
  const fix = fixTables(state);
  if (fix) state = state.apply(fix.setMeta('addToHistory', false));
  return state;
}

export class EditorController {
  readonly view: EditorView;
  readonly pagination;
  private plugins: Plugin[];

  constructor(mount: HTMLElement, private opts: EditorOptions) {
    this.pagination = createPagination({ gap: opts.pageGap ?? 16, onLayout: opts.onLayout });
    this.plugins = [
      ...(opts.plugins ?? []),
      history({ depth: 500, newGroupDelay: 600 }),
      autoformat(),
      structuralKeymap(),
      baseKeys(),
      dropCursor({ color: 'var(--fp-accent)', width: 2 }),
      gapCursor(),
      columnResizing({ cellMinWidth: 32 }),
      tableEditing(),
      findPlugin(),
      commentsPlugin(),
      this.pagination.plugin,
    ];
    this.view = new EditorView(mount, {
      state: createEditorState(opts.doc, this.plugins),
      editable: () => (opts.editable ? opts.editable() : true),
      attributes: { spellcheck: String(opts.spellcheck ?? true), class: 'fp-editor', 'aria-label': 'Document text', role: 'textbox', 'aria-multiline': 'true' },
      nodeViews: {
        image: (node, view, getPos) => new ImageView(node, view, getPos, opts.nativeImages),
      },
      dispatchTransaction: (transaction) => {
        const tr = opts.reviewTransaction ? opts.reviewTransaction(this.view.state, transaction) : transaction;
        if (!tr) return;
        const state = this.view.state.apply(tr);
        this.view.updateState(state);
        opts.onTransaction?.(tr, state);
      },
      transformPastedHTML: html => {
        const template = document.createElement('template');
        try { template.content.append(inertMarkup(html)); } catch { return ''; }
        return template.innerHTML;
      },
      handlePaste: (view, event) => {
        const files = Array.from(event.clipboardData?.files ?? []).filter((f) => f.type.startsWith('image/'));
        if (files.length && opts.onImageFiles) {
          opts.onImageFiles(files, null);
          return true;
        }
        return false;
      },
      handleDrop: (view, event) => {
        const files = Array.from((event as DragEvent).dataTransfer?.files ?? []).filter((f) => f.type.startsWith('image/'));
        if (files.length && opts.onImageFiles) {
          const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos ?? null;
          opts.onImageFiles(files, pos);
          return true;
        }
        return false;
      },
      handleDOMEvents: {
        mousedown: (view, event) => {
          const target = event.target as HTMLElement;
          // Clicking a checklist box toggles it.
          if (target.tagName === 'LI' && target.parentElement?.dataset.style === 'check') {
            const rect = target.getBoundingClientRect();
            const first = target.firstElementChild as HTMLElement | null;
            const textLeft = first ? first.getBoundingClientRect().left : rect.left + 24;
            if (event.clientX < textLeft) {
              event.preventDefault();
              if (!view.editable) return true;
              const pos = view.posAtDOM(target, 0) - 1;
              toggleChecked(pos)(view.state, view.dispatch);
              return true;
            }
          }
          return false;
        },
        contextmenu: (_view, event) => {
          if (opts.onContextMenu) {
            event.preventDefault();
            opts.onContextMenu(event);
            return true;
          }
          return false;
        },
      },
    });
  }

  get state(): EditorState {
    return this.view.state;
  }

  /**
   * Runs a command against the current state. Returns whether it applied. Each command run this way is
   * its own undo step (typing is still grouped by the history plugin).
   */
  run(cmd: Command, focus = true): boolean {
    const ok = cmd(this.view.state, (tr) => this.view.dispatch(tr.docChanged ? closeHistory(tr) : tr), this.view);
    if (focus && !this.view.hasFocus()) this.view.focus();
    return ok;
  }

  can(cmd: Command): boolean {
    return cmd(this.view.state, undefined, this.view);
  }

  undo = () => this.run(undo);
  redo = () => this.run(redo);
  canUndo = () => undoDepth(this.view.state) > 0;
  canRedo = () => redoDepth(this.view.state) > 0;

  /** Replaces the document and clears the undo history (used when opening a different document). */
  setDocument(doc: PMNode, plugins: Plugin[] = []) {
    this.view.updateState(createEditorState(doc, [...plugins, ...this.plugins]));
    this.opts.onTransaction?.(this.view.state.tr, this.view.state);
  }

  setSpellcheck(on: boolean) {
    this.view.dom.setAttribute('spellcheck', String(on));
  }

  /** Re-evaluates `editable` and redraws. */
  refresh() {
    this.view.setProps({});
  }

  get layout(): PaginationState {
    return paginationKey.getState(this.view.state)!;
  }

  focus() {
    this.view.focus();
  }

  destroy() {
    this.view.destroy();
  }
}

export { undo, redo, schema };

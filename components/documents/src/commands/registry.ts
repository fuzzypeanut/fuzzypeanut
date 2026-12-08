import { bitmap } from '../model/raster';
import { imageSourceAllowed } from '../model/input';
/**
 * The command registry: one list of user-facing actions used by menus, the toolbar, context menus,
 * keyboard shortcuts, the shortcut help and "Search the menus". Adding a feature = adding a command.
 */
import { keymap } from 'prosemirror-keymap';
import { keydownHandler } from 'prosemirror-keymap';
import type { Plugin } from 'prosemirror-state';
import { deleteSelection, selectAll } from 'prosemirror-commands';
import { undo, redo, undoDepth, redoDepth } from 'prosemirror-history';
import {
  addColumnAfter,
  addColumnBefore,
  addRowAfter,
  addRowBefore,
  deleteColumn,
  deleteRow,
  deleteTable,
  isInTable,
  mergeCells,
  setCellAttr,
  splitCell,
  toggleHeaderRow,
} from 'prosemirror-tables';
import * as C from '../engine/commands';
import { PARAGRAPH_STYLES, LINE_SPACINGS, styleDef } from '../model/styles';
import type { AppState } from '../state/app.svelte';
import { isMac } from '../state/app.svelte';
import { emptyHeaderFooter, type HeaderFooterSetup } from '../model/page';

export interface CommandDef {
  id: string;
  label: string;
  /** ProseMirror key notation, e.g. "Mod-b". The first is shown in menus. */
  keys?: string[];
  /** Shortcut only shown (handled natively by the browser/editor). */
  displayKeys?: string;
  /** Global: works even when focus is outside the document (file commands, dialogs). */
  global?: boolean;
  group: string;
  run: (app: AppState) => void;
  enabled?: (app: AppState) => boolean;
  checked?: (app: AppState) => boolean;
  /** Hidden from "Search the menus". */
  hidden?: boolean;
}

const commands = new Map<string, CommandDef>();

function def(c: CommandDef) {
  commands.set(c.id, c);
  return c;
}

const editable = (app: AppState) => !!app.ed && !app.readOnly;
const inTable = (app: AppState) => editable(app) && !!app.ed && isInTable(app.ed);
const imageSelected = (app: AppState) => editable(app) && !!app.ed && !!C.selectedImage(app.ed);
const hasSelection = (app: AppState) => !!app.ed && !app.ed.selection.empty;
const ed = (c: import('prosemirror-state').Command) => (app: AppState) => void app.run(c);

function focusTitle() {
  const el = document.getElementById('fp-title-input') as HTMLInputElement | null;
  el?.focus();
  el?.select();
}

function setPageNumbers(app: AppState, where: 'header' | 'footer', slot: 'left' | 'center' | 'right', skipFirst: boolean, withTotal = false) {
  if (!app.ed) return;
  const hf = app.ed.doc.attrs.headerFooter as HeaderFooterSetup;
  const strip = (s: string) => s.replace(/\s*(Page\s*)?\{page\}(\s*of\s*\{pages\})?\s*/gi, '').trim();
  const clean = (c: HeaderFooterSetup['header']) => ({ left: strip(c.left), center: strip(c.center), right: strip(c.right) });
  const header = clean(hf.header);
  const footer = clean(hf.footer);
  const target = where === 'header' ? header : footer;
  target[slot] = withTotal ? 'Page {page} of {pages}' : '{page}';
  // "Skip first page" = a separate first-page header/footer without the number.
  const firstHeader = skipFirst ? clean(hf.firstHeader) : hf.firstHeader;
  const firstFooter = skipFirst ? clean(hf.firstFooter) : hf.firstFooter;
  app.run(C.setHeaderFooter({ ...hf, header, footer, firstHeader, firstFooter, differentFirstPage: skipFirst || hf.differentFirstPage }));
}

/* ------------------------------------------------------------------ File */
def({ id: 'file.new', label: 'New document', group: 'File', global: true, run: (app) => void app.newDocument() });
def({ id: 'file.open', label: 'Open…', keys: ['Mod-o'], group: 'File', global: true, run: (app) => (app.dialog = { kind: 'open' }) });
def({ id: 'file.copy', label: 'Make a copy', group: 'File', global: true, run: (app) => void app.makeCopy() });
def({ id: 'file.rename', label: 'Rename', group: 'File', global: true, run: () => focusTitle(), enabled: (app) => app.role !== 'viewer' });
def({
  id: 'file.import',
  label: 'Import file…',
  group: 'File',
  global: true,
  run: () => (document.getElementById('fp-import-input') as HTMLInputElement | null)?.click(),
});
def({ id: 'file.save', label: 'Save now', keys: ['Mod-s'], group: 'File', global: true, run: (app) => void app.save().then((ok) => ok && app.toast('All changes saved.')) });
def({
  id: 'file.nameVersion',
  enabled: (app) => !!app.services.revisions.create,
  label: 'Name current version…',
  group: 'File',
  global: true,
  run: (app) =>
    (app.dialog = {
      kind: 'prompt',
      data: { title: 'Name current version', label: 'Version name', value: new Date().toLocaleString(), confirm: 'Save', onSubmit: (v: string) => app.nameCurrentVersion(v || 'Untitled version') },
    }),
});
def({ id: 'file.history', label: 'See version history', keys: ['Mod-Alt-Shift-h'], group: 'File', global: true, enabled: (app) => app.canSeeHistory, run: (app) => (app.rightPanel = app.rightPanel === 'history' ? null : 'history') });
def({
  id: 'file.delete',
  label: 'Delete document…',
  group: 'File',
  global: true,
  enabled: (app) => app.role === 'owner',
  run: (app) =>
    (app.dialog = {
      kind: 'confirm',
      data: { title: 'Delete this document?', message: `“${app.title}” will be removed from your document list.`, confirm: 'Delete', danger: true, onConfirm: () => app.deleteDocument() },
    }),
});
def({ id: 'file.pageSetup', label: 'Page setup…', group: 'File', global: true, run: (app) => (app.dialog = { kind: 'pageSetup' }), enabled: editable });
def({ id: 'file.printPreview', label: 'Print preview', group: 'File', global: true, run: (app) => (app.printPreview = true) });
def({ id: 'file.print', label: 'Print', keys: ['Mod-p'], group: 'File', global: true, run: (app) => app.print() });

/* ------------------------------------------------------------------ Edit */
def({ id: 'edit.undo', label: 'Undo', keys: ['Mod-z'], group: 'Edit', run: ed(undo), enabled: (app) => editable(app) && undoDepth(app.ed!) > 0 });
def({ id: 'edit.redo', label: 'Redo', keys: ['Mod-y', 'Shift-Mod-z'], group: 'Edit', run: ed(redo), enabled: (app) => editable(app) && redoDepth(app.ed!) > 0 });
def({ id: 'edit.cut', label: 'Cut', displayKeys: 'Mod-x', group: 'Edit', run: (app) => app.clipboard('cut'), enabled: (app) => editable(app) && hasSelection(app) });
def({ id: 'edit.copy', label: 'Copy', displayKeys: 'Mod-c', group: 'Edit', run: (app) => app.clipboard('copy'), enabled: hasSelection });
def({ id: 'edit.paste', label: 'Paste', displayKeys: 'Mod-v', group: 'Edit', run: (app) => void app.paste(false), enabled: editable });
def({ id: 'edit.pastePlain', label: 'Paste without formatting', displayKeys: 'Mod-Shift-v', group: 'Edit', run: (app) => void app.paste(true), enabled: editable });
def({ id: 'edit.selectAll', label: 'Select all', displayKeys: 'Mod-a', group: 'Edit', run: (app) => app.editor?.run(selectAll) });
def({ id: 'edit.delete', label: 'Delete', group: 'Edit', run: ed(deleteSelection), enabled: (app) => editable(app) && hasSelection(app) });
def({
  id: 'edit.find',
  label: 'Find',
  keys: ['Mod-f'],
  group: 'Edit',
  global: true,
  run: (app) => {
    app.findOpen = true;
    app.findReplace = false;
    requestAnimationFrame(() => (document.getElementById('fp-find-input') as HTMLInputElement | null)?.select());
  },
});
def({
  id: 'edit.replace',
  label: 'Find and replace',
  keys: ['Mod-h'],
  group: 'Edit',
  global: true,
  run: (app) => {
    app.findOpen = true;
    app.findReplace = !app.readOnly;
    requestAnimationFrame(() => (document.getElementById('fp-find-input') as HTMLInputElement | null)?.select());
  },
});

/* ------------------------------------------------------------------ View */
def({ id: 'view.editing', label: 'Editing', group: 'View', global: true, run: (app) => app.setMode('editing'), checked: (app) => app.mode === 'editing' });
def({ id: 'view.suggesting', label: 'Suggesting', group: 'View', global: true, enabled: (app) => app.canReview,
  run: (app) => app.setMode('suggesting'), checked: (app) => app.mode === 'suggesting' });
def({ id: 'view.review', label: 'Review changes', group: 'View', global: true,
  run: (app) => (app.rightPanel = app.rightPanel === 'review' ? null : 'review'), checked: (app) => app.rightPanel === 'review' });
def({ id: 'view.viewing', label: 'Viewing', group: 'View', global: true, run: (app) => app.setMode('viewing'), checked: (app) => app.mode === 'viewing' });
def({ id: 'view.ruler', label: 'Show ruler', group: 'View', global: true, run: (app) => ((app.showRuler = !app.showRuler), app.savePrefs()), checked: (app) => app.showRuler });
def({ id: 'view.outline', label: 'Show outline', keys: ['Mod-Alt-Shift-a'], group: 'View', global: true, run: (app) => ((app.showOutline = !app.showOutline), app.savePrefs()), checked: (app) => app.showOutline });
def({ id: 'view.comments', enabled: (app) => !!app.services.comments, label: 'Show all comments', keys: ['Mod-Alt-Shift-c'], group: 'View', global: true, run: (app) => (app.rightPanel = app.rightPanel === 'comments' ? null : 'comments'), checked: (app) => app.rightPanel === 'comments' });
def({ id: 'view.compact', label: 'Hide menus', keys: ['Mod-Shift-f'], group: 'View', global: true, run: (app) => (app.compact = !app.compact), checked: (app) => app.compact });
def({
  id: 'view.fullscreen',
  label: 'Full screen',
  group: 'View',
  global: true,
  run: () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.())?.catch?.(() => {}),
  checked: () => !!document.fullscreenElement,
});
for (const t of ['system', 'light', 'dark'] as const)
  def({
    id: `view.theme.${t}`,
    label: t === 'system' ? 'Match system' : t === 'light' ? 'Light' : 'Dark',
    group: 'View',
    global: true,
    run: (app) => ((app.theme = t), app.savePrefs()),
    checked: (app) => app.theme === t,
  });
def({ id: 'view.zoom.fit', label: 'Fit', group: 'View', global: true, run: (app) => app.setZoom('fit'), checked: (app) => app.zoom === 'fit' });
for (const z of [0.5, 0.75, 0.9, 1, 1.25, 1.5, 2])
  def({ id: `view.zoom.${z * 100}`, label: `${z * 100}%`, group: 'View', global: true, run: (app) => app.setZoom(z), checked: (app) => app.zoom === z });
def({
  id: 'view.zoomIn',
  label: 'Zoom in',
  keys: ['Mod-Alt-='],
  group: 'View',
  global: true,
  run: (app) => app.setZoom([0.5, 0.75, 0.9, 1, 1.25, 1.5, 2].find((z) => z > app.effectiveZoom + 0.01) ?? 2),
});
def({
  id: 'view.zoomOut',
  label: 'Zoom out',
  keys: ['Mod-Alt--'],
  group: 'View',
  global: true,
  run: (app) => app.setZoom([...[0.5, 0.75, 0.9, 1, 1.25, 1.5, 2]].reverse().find((z) => z < app.effectiveZoom - 0.01) ?? 0.5),
});

/* ---------------------------------------------------------------- Insert */
def({ id: 'insert.imageUpload', label: 'Upload from computer…', group: 'Insert', run: () => (document.getElementById('fp-image-input') as HTMLInputElement | null)?.click(), enabled: editable });
def({ id: 'insert.hr', label: 'Horizontal line', group: 'Insert', run: ed(C.insertHorizontalRule), enabled: editable });
def({ id: 'insert.link', label: 'Link…', keys: ['Mod-k'], group: 'Insert', run: (app) => (app.dialog = { kind: 'link' }), enabled: editable });
def({ id: 'insert.comment', label: 'Comment', keys: ['Mod-Alt-m'], group: 'Insert', global: true, run: (app) => app.startComment(), enabled: (app) => !!app.ed && app.canComment });
def({ id: 'insert.pageBreak', label: 'Page break', keys: ['Mod-Enter'], group: 'Insert', run: ed(C.insertPageBreak), enabled: editable });
def({ id: 'insert.header', label: 'Header', group: 'Insert', run: (app) => (app.headerFooterEdit = { page: 0, region: 'header' }), enabled: editable });
def({ id: 'insert.footer', label: 'Footer', group: 'Insert', run: (app) => (app.headerFooterEdit = { page: 0, region: 'footer' }), enabled: editable });
def({ id: 'insert.pageNumbers.headerRight', label: 'Top right', group: 'Insert', run: (app) => setPageNumbers(app, 'header', 'right', false), enabled: editable });
def({ id: 'insert.pageNumbers.headerRightSkip', label: 'Top right, skip first page', group: 'Insert', run: (app) => setPageNumbers(app, 'header', 'right', true), enabled: editable });
def({ id: 'insert.pageNumbers.footerRight', label: 'Bottom right', group: 'Insert', run: (app) => setPageNumbers(app, 'footer', 'right', false), enabled: editable });
def({ id: 'insert.pageNumbers.footerCenter', label: 'Bottom center, “Page X of Y”', group: 'Insert', run: (app) => setPageNumbers(app, 'footer', 'center', false, true), enabled: editable });
def({ id: 'insert.pageNumbers.options', label: 'Page number options…', group: 'Insert', run: (app) => (app.dialog = { kind: 'pageNumbers' }), enabled: editable });
def({
  id: 'insert.pageNumbers.remove',
  label: 'Remove page numbers',
  group: 'Insert',
  enabled: editable,
  run: (app) => {
    const hf = app.ed!.doc.attrs.headerFooter as HeaderFooterSetup;
    const strip = (c: HeaderFooterSetup['header']) =>
      Object.fromEntries(Object.entries(c).map(([k, v]) => [k, v.replace(/\s*(Page\s*)?\{page\}(\s*of\s*\{pages\})?\s*/gi, '').trim()])) as HeaderFooterSetup['header'];
    app.run(C.setHeaderFooter({ ...hf, header: strip(hf.header), footer: strip(hf.footer), firstHeader: strip(hf.firstHeader), firstFooter: strip(hf.firstFooter) }));
  },
});
def({
  id: 'insert.removeHeaderFooter',
  label: 'Remove header and footer',
  group: 'Insert',
  enabled: editable,
  run: (app) => {
    const hf = app.ed!.doc.attrs.headerFooter as HeaderFooterSetup;
    app.run(C.setHeaderFooter({ ...hf, header: emptyHeaderFooter(), footer: emptyHeaderFooter(), firstHeader: emptyHeaderFooter(), firstFooter: emptyHeaderFooter() }));
  },
});
def({ id: 'insert.date', label: 'Date', group: 'Insert', run: (app) => app.run(C.insertText(new Date().toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }))), enabled: editable });
def({ id: 'insert.specialChars', label: 'Special characters…', group: 'Insert', run: (app) => (app.dialog = { kind: 'specialChars' }), enabled: editable });

/* ---------------------------------------------------------------- Format */
def({ id: 'format.bold', label: 'Bold', keys: ['Mod-b'], group: 'Text formatting', run: ed(C.toggleBold), checked: (app) => !!app.ed && C.markActive(app.ed, app.ed.schema.marks.bold), enabled: editable });
def({ id: 'format.italic', label: 'Italic', keys: ['Mod-i'], group: 'Text formatting', run: ed(C.toggleItalic), checked: (app) => !!app.ed && C.markActive(app.ed, app.ed.schema.marks.italic), enabled: editable });
def({ id: 'format.underline', label: 'Underline', keys: ['Mod-u'], group: 'Text formatting', run: ed(C.toggleUnderline), checked: (app) => !!app.ed && C.markActive(app.ed, app.ed.schema.marks.underline), enabled: editable });
def({ id: 'format.strike', label: 'Strikethrough', keys: ['Mod-Shift-x', 'Alt-Shift-5'], group: 'Text formatting', run: ed(C.toggleStrike), checked: (app) => !!app.ed && C.markActive(app.ed, app.ed.schema.marks.strike), enabled: editable });
def({ id: 'format.superscript', label: 'Superscript', keys: ['Mod-.'], group: 'Text formatting', run: ed(C.toggleSuperscript), checked: (app) => !!app.ed && C.markActive(app.ed, app.ed.schema.marks.superscript), enabled: editable });
def({ id: 'format.subscript', label: 'Subscript', keys: ['Mod-,'], group: 'Text formatting', run: ed(C.toggleSubscript), checked: (app) => !!app.ed && C.markActive(app.ed, app.ed.schema.marks.subscript), enabled: editable });
def({ id: 'format.sizeUp', label: 'Increase font size', keys: ['Mod-Shift-.'], group: 'Text formatting', run: ed(C.stepFontSize(1)), enabled: editable });
def({ id: 'format.sizeDown', label: 'Decrease font size', keys: ['Mod-Shift-,'], group: 'Text formatting', run: ed(C.stepFontSize(-1)), enabled: editable });
def({ id: 'format.case.lower', label: 'lowercase', group: 'Text formatting', run: ed(C.changeCase('lower')), enabled: (a) => editable(a) && hasSelection(a) });
def({ id: 'format.case.upper', label: 'UPPERCASE', group: 'Text formatting', run: ed(C.changeCase('upper')), enabled: (a) => editable(a) && hasSelection(a) });
def({ id: 'format.case.title', label: 'Title Case', group: 'Text formatting', run: ed(C.changeCase('title')), enabled: (a) => editable(a) && hasSelection(a) });
def({ id: 'format.clear', label: 'Clear formatting', keys: ['Mod-\\'], group: 'Text formatting', run: ed(C.clearFormatting), enabled: editable });
def({ id: 'format.paint', label: 'Paint format', group: 'Text formatting', run: (app) => app.capturePaintFormat(), checked: (app) => !!app.paintFormat, enabled: editable });

for (const s of PARAGRAPH_STYLES)
  def({
    id: `format.style.${s.id}`,
    label: s.label,
    keys: s.shortcut ? [s.shortcut] : undefined,
    group: 'Paragraph formatting',
    run: ed(C.setParagraphStyle(s.id)),
    checked: (app) => !!app.ed && C.paragraphAttr(app.ed, 'style') === s.id,
    enabled: editable,
  });

const ALIGN_KEYS = { left: 'Mod-Shift-l', center: 'Mod-Shift-e', right: 'Mod-Shift-r', justify: 'Mod-Shift-j' } as const;
for (const a of ['left', 'center', 'right', 'justify'] as const)
  def({
    id: `format.align.${a}`,
    label: a === 'justify' ? 'Justified' : a[0].toUpperCase() + a.slice(1),
    keys: [ALIGN_KEYS[a]],
    group: 'Paragraph formatting',
    run: ed(C.setAlign(a)),
    checked: (app) => !!app.ed && (C.paragraphAttr(app.ed, 'align') ?? 'left') === a && C.paragraphAttr(app.ed, 'align') !== undefined,
    enabled: editable,
  });
def({ id: 'format.indent', label: 'Increase indent', keys: ['Mod-]'], group: 'Paragraph formatting', run: ed(C.indent(1)), enabled: editable });
def({ id: 'format.outdent', label: 'Decrease indent', keys: ['Mod-['], group: 'Paragraph formatting', run: ed(C.indent(-1)), enabled: editable });
for (const ls of LINE_SPACINGS)
  def({
    id: `format.lineHeight.${ls.value}`,
    label: ls.label,
    group: 'Paragraph formatting',
    run: ed(C.setLineHeight(ls.value === 1.15 ? null : ls.value)),
    checked: (app) => !!app.ed && (C.paragraphAttr(app.ed, 'lineHeight') ?? 1.15) === ls.value,
    enabled: editable,
  });
def({
  id: 'format.spaceBefore',
  label: 'Add space before paragraph',
  group: 'Paragraph formatting',
  run: ed(C.toggleParagraphSpace('before')),
  enabled: editable,
});
def({ id: 'format.spaceAfter', label: 'Add space after paragraph', group: 'Paragraph formatting', run: ed(C.toggleParagraphSpace('after')), enabled: editable });
def({ id: 'format.list.bullet', label: 'Bulleted list', keys: ['Mod-Shift-8'], group: 'Paragraph formatting', run: ed(C.toggleList('bullet')), checked: (app) => !!app.ed && C.activeListKind(app.ed) === 'bullet', enabled: editable });
def({ id: 'format.list.ordered', label: 'Numbered list', keys: ['Mod-Shift-7'], group: 'Paragraph formatting', run: ed(C.toggleList('ordered')), checked: (app) => !!app.ed && C.activeListKind(app.ed) === 'ordered', enabled: editable });
def({ id: 'format.list.check', label: 'Checklist', keys: ['Mod-Shift-9'], group: 'Paragraph formatting', run: ed(C.toggleList('check')), checked: (app) => !!app.ed && C.activeListKind(app.ed) === 'check', enabled: editable });

/* ----------------------------------------------------------------- Table */
def({ id: 'table.rowAbove', label: 'Insert row above', group: 'Tables', run: ed(addRowBefore), enabled: inTable });
def({ id: 'table.rowBelow', label: 'Insert row below', group: 'Tables', run: ed(addRowAfter), enabled: inTable });
def({ id: 'table.colLeft', label: 'Insert column left', group: 'Tables', run: ed(addColumnBefore), enabled: inTable });
def({ id: 'table.colRight', label: 'Insert column right', group: 'Tables', run: ed(addColumnAfter), enabled: inTable });
def({ id: 'table.deleteRow', label: 'Delete row', group: 'Tables', run: ed(deleteRow), enabled: inTable });
def({ id: 'table.deleteCol', label: 'Delete column', group: 'Tables', run: ed(deleteColumn), enabled: inTable });
def({ id: 'table.delete', label: 'Delete table', group: 'Tables', run: ed(deleteTable), enabled: inTable });
def({ id: 'table.merge', label: 'Merge cells', group: 'Tables', run: ed(mergeCells), enabled: (app) => inTable(app) && mergeCells(app.ed!) });
def({ id: 'table.split', label: 'Unmerge cells', group: 'Tables', run: ed(splitCell), enabled: (app) => inTable(app) && splitCell(app.ed!) });
def({ id: 'table.headerRow', label: 'Toggle header row', group: 'Tables', run: ed(toggleHeaderRow), enabled: inTable });
export const CELL_COLORS: { label: string; value: string | null }[] = [
  { label: 'None', value: null },
  { label: 'Light gray', value: '#f1f3f4' },
  { label: 'Light blue', value: '#dfe7f5' },
  { label: 'Light green', value: '#e3f1e4' },
  { label: 'Light yellow', value: '#fdf5d3' },
  { label: 'Light red', value: '#f9e0dd' },
  { label: 'Light purple', value: '#ece3f5' },
];
for (const c of CELL_COLORS)
  def({ id: `table.cellColor.${c.value ?? 'none'}`, label: c.label, group: 'Tables', run: ed(setCellAttr('background', c.value)), enabled: inTable, hidden: true });

/* ----------------------------------------------------------------- Image */
const WRAP_LABELS = { inline: 'In line with text', left: 'Wrap text (image on left)', right: 'Wrap text (image on right)', block: 'Break text' } as const;
for (const w of ['inline', 'left', 'right', 'block'] as const)
  def({
    id: `image.wrap.${w}`,
    label: WRAP_LABELS[w],
    group: 'Images',
    run: ed(C.setImageAttrs({ wrap: w })),
    enabled: imageSelected,
    checked: (app) => !!app.ed && C.selectedImage(app.ed)?.node.attrs.wrap === w,
  });
def({
  id: 'image.resetSize',
  label: 'Reset size',
  group: 'Images',
  enabled: imageSelected,
  run: (app) => {
    const sel = C.selectedImage(app.ed!);
    if (!sel || !imageSourceAllowed(sel.node.attrs.src)) return;
    if (app.services.native) {
      void bitmap(sel.node.attrs.src).then(image => {
        if (!image || !app.editor) { image?.close(); return; }
        try {
          if (C.selectedImage(app.ed!)?.node !== sel.node) return;
          const width = Math.min(image.width, app.editor.view.dom.clientWidth);
          app.run(C.setImageAttrs({ width: Math.round(width), height: Math.round(image.height * width / image.width) }));
        } finally { image.close(); }
      });
      return;
    }
    const img = new Image();
    img.onload = () => {
      const max = (app.editor!.view.dom as HTMLElement).clientWidth;
      const w = Math.min(img.naturalWidth, max);
      app.run(C.setImageAttrs({ width: Math.round(w), height: Math.round((img.naturalHeight * w) / img.naturalWidth) }));
    };
    img.src = sel.node.attrs.src;
  },
});
def({
  id: 'image.alt',
  label: 'Alt text…',
  group: 'Images',
  enabled: imageSelected,
  run: (app) => {
    const sel = C.selectedImage(app.ed!);
    if (!sel) return;
    app.dialog = {
      kind: 'prompt',
      data: { title: 'Alt text', label: 'Describe the image for people using screen readers', value: sel.node.attrs.alt, confirm: 'OK', onSubmit: (v: string) => app.run(C.setImageAttrs({ alt: v })) },
    };
  },
});

/* ----------------------------------------------------------------- Tools */
def({ id: 'tools.wordCount', label: 'Word count', keys: ['Mod-Shift-c'], group: 'Tools', global: true, run: (app) => (app.dialog = { kind: 'wordCount' }) });
def({ id: 'tools.showWordCount', label: 'Display word count while typing', group: 'Tools', global: true, run: (app) => ((app.showWordCount = !app.showWordCount), app.savePrefs()), checked: (app) => app.showWordCount });
def({
  id: 'tools.spellcheck',
  label: 'Underline spelling mistakes',
  group: 'Tools',
  global: true,
  run: (app) => {
    app.spellcheck = !app.spellcheck;
    app.editor?.setSpellcheck(app.spellcheck);
    app.savePrefs();
  },
  checked: (app) => app.spellcheck,
});
def({ id: 'tools.palette', label: 'Search the menus', keys: ['Alt-/'], group: 'Tools', global: true, run: (app) => (app.dialog = { kind: 'palette' }) });
def({ id: 'help.shortcuts', label: 'Keyboard shortcuts', keys: ['Mod-/'], group: 'Help', global: true, run: (app) => (app.dialog = { kind: 'shortcuts' }) });
def({ id: 'help.about', label: 'About Documents', group: 'Help', global: true, run: (app) => (app.dialog = { kind: 'about' }) });
def({ id: 'share', enabled: (app) => !!app.services.sharing, label: 'Share…', group: 'File', global: true, run: (app) => (app.dialog = { kind: 'share' }) });

/* ---------------------------------------------------------------- access */

export function getCommand(id: string): CommandDef {
  const c = commands.get(id);
  if (!c) throw new Error(`Unknown command ${id}`);
  return c;
}

export function allCommands(): CommandDef[] {
  return [...commands.values()];
}

export function isEnabled(app: AppState, id: string): boolean {
  const c = getCommand(id);
  return c.enabled ? c.enabled(app) : true;
}

export function execute(app: AppState, id: string) {
  const c = getCommand(id);
  if (c.enabled && !c.enabled(app)) return false;
  c.run(app);
  return true;
}

/** Formats "Mod-Shift-x" for display. */
export function formatKeys(keys: string | undefined): string {
  if (!keys) return '';
  const mac = isMac();
  const parts = keys.split('-').filter(Boolean);
  if (keys.endsWith('--')) parts.push('-');
  const map: Record<string, string> = mac
    ? { Mod: '⌘', Shift: '⇧', Alt: '⌥', Ctrl: '⌃', Enter: '↩' }
    : { Mod: 'Ctrl', Shift: 'Shift', Alt: 'Alt', Ctrl: 'Ctrl', Enter: 'Enter' };
  const out = parts.map((p) => map[p] ?? (p.length === 1 ? p.toUpperCase() : p));
  return mac ? out.join('') : out.join('+');
}

export function shortcutOf(c: CommandDef): string {
  return formatKeys(c.keys?.[0] ?? c.displayKeys);
}

function bindings(app: AppState, global: boolean) {
  const out: Record<string, import('prosemirror-state').Command> = {};
  for (const c of commands.values()) {
    if (!c.keys || !!c.global !== global) continue;
    for (const k of c.keys)
      out[k] = () => {
        if (c.enabled && !c.enabled(app)) return true; // swallow (e.g. Ctrl+B in view mode)
        c.run(app);
        return true;
      };
  }
  return out;
}

/** Editor-scoped shortcuts as a ProseMirror keymap plugin. */
export function editorKeymap(app: AppState): Plugin {
  return keymap(bindings(app, false));
}

/** Window-level shortcuts (work anywhere). Returns a keydown listener. */
export function globalKeyHandler(app: AppState) {
  const handler = keydownHandler(bindings(app, true));
  const editorOnly = keydownHandler(bindings(app, false));
  // keydownHandler reads view.state/dispatch before calling bindings; our bindings ignore them.
  const fakeView = { state: null, dispatch: () => {} } as never;
  return (e: KeyboardEvent) => {
    if (handler(fakeView, e)) {
      e.preventDefault();
      return;
    }
    // Editor shortcuts pressed while focus is on toolbar/page chrome (not in a text field) still apply.
    const t = e.target as HTMLElement | null;
    const inField = t && (t.closest('input, textarea, select, [contenteditable="true"]') || t.isContentEditable);
    if (!inField && editorOnly(fakeView, e)) e.preventDefault();
  };
}

export { styleDef };

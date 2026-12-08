/** Menu bar and context-menu structure. Items reference commands in the registry. */
import type { AppState } from '../state/app.svelte';
import { isInTable } from 'prosemirror-tables';
import { selectedImage, linkRangeAt } from '../engine/commands';
import { CELL_COLORS } from './registry';

export type MenuItem =
  | { cmd: string; label?: string }
  | { label: string; submenu: MenuItem[] | ((app: AppState) => MenuItem[]); enabled?: (app: AppState) => boolean }
  | { label: string; action: (app: AppState) => void; enabled?: (app: AppState) => boolean; hint?: string }
  | { special: 'tableGrid' }
  | '-';

export interface TopMenu {
  label: string;
  items: MenuItem[];
}

const zoomItems: MenuItem[] = [{ cmd: 'view.zoom.fit' }, '-', ...[50, 75, 90, 100, 125, 150, 200].map((z) => ({ cmd: `view.zoom.${z}` })), '-', { cmd: 'view.zoomIn' }, { cmd: 'view.zoomOut' }];

export const MENUS: TopMenu[] = [
  {
    label: 'File',
    items: [
      { cmd: 'file.new' },
      { cmd: 'file.open' },
      { cmd: 'file.copy' },
      '-',
      { cmd: 'share' },
      '-',
      {
        label: 'Download',
        submenu: (app) => [
          ...app.services.formats.filter((f) => f.export).map((f) => ({ label: f.label, action: (a: AppState) => void a.exportAs(f) })),
          { label: 'PDF document (.pdf)', action: (a: AppState) => void a.exportPdf() },
        ],
      },
      { cmd: 'file.import' },
      '-',
      { cmd: 'file.rename' },
      { cmd: 'file.save' },
      { label: 'Version history', submenu: [{ cmd: 'file.nameVersion' }, { cmd: 'file.history' }] },
      { cmd: 'file.delete' },
      '-',
      { cmd: 'file.pageSetup' },
      { cmd: 'file.printPreview' },
      { cmd: 'file.print' },
    ],
  },
  {
    label: 'Edit',
    items: [
      { cmd: 'edit.undo' },
      { cmd: 'edit.redo' },
      '-',
      { cmd: 'edit.cut' },
      { cmd: 'edit.copy' },
      { cmd: 'edit.paste' },
      { cmd: 'edit.pastePlain' },
      '-',
      { cmd: 'edit.selectAll' },
      { cmd: 'edit.delete' },
      '-',
      { cmd: 'edit.find' },
      { cmd: 'edit.replace' },
    ],
  },
  {
    label: 'View',
    items: [
      { label: 'Mode', submenu: [{ cmd: 'view.editing' }, { cmd: 'view.suggesting' }, { cmd: 'view.viewing' }] },
      '-',
      { cmd: 'view.ruler' },
      { cmd: 'view.outline' },
      { cmd: 'view.review' },
      { cmd: 'view.comments' },
      { cmd: 'tools.showWordCount' },
      '-',
      { label: 'Zoom', submenu: zoomItems },
      { label: 'Theme', submenu: [{ cmd: 'view.theme.system' }, { cmd: 'view.theme.light' }, { cmd: 'view.theme.dark' }] },
      '-',
      { cmd: 'view.compact' },
      { cmd: 'view.fullscreen' },
    ],
  },
  {
    label: 'Insert',
    items: [
      { label: 'Image', submenu: [{ cmd: 'insert.imageUpload' }] },
      { label: 'Table', submenu: [{ special: 'tableGrid' }], enabled: (app) => !app.readOnly },
      '-',
      { cmd: 'insert.link' },
      { cmd: 'insert.comment' },
      { cmd: 'insert.specialChars' },
      { cmd: 'insert.date' },
      { cmd: 'insert.hr' },
      '-',
      { label: 'Break', submenu: [{ cmd: 'insert.pageBreak' }] },
      {
        label: 'Headers & footers',
        submenu: [{ cmd: 'insert.header' }, { cmd: 'insert.footer' }, '-', { cmd: 'insert.removeHeaderFooter' }],
      },
      {
        label: 'Page numbers',
        submenu: [
          { cmd: 'insert.pageNumbers.headerRight' },
          { cmd: 'insert.pageNumbers.headerRightSkip' },
          { cmd: 'insert.pageNumbers.footerRight' },
          { cmd: 'insert.pageNumbers.footerCenter' },
          '-',
          { cmd: 'insert.pageNumbers.options' },
          { cmd: 'insert.pageNumbers.remove' },
        ],
      },
    ],
  },
  {
    label: 'Format',
    items: [
      {
        label: 'Text',
        submenu: [
          { cmd: 'format.bold' },
          { cmd: 'format.italic' },
          { cmd: 'format.underline' },
          { cmd: 'format.strike' },
          { cmd: 'format.superscript' },
          { cmd: 'format.subscript' },
          '-',
          { label: 'Size', submenu: [{ cmd: 'format.sizeUp' }, { cmd: 'format.sizeDown' }] },
          { label: 'Capitalization', submenu: [{ cmd: 'format.case.lower' }, { cmd: 'format.case.upper' }, { cmd: 'format.case.title' }] },
        ],
      },
      {
        label: 'Paragraph styles',
        submenu: ['normal', 'title', 'subtitle', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'].map((s) => ({ cmd: `format.style.${s}` })),
      },
      {
        label: 'Align & indent',
        submenu: [
          { cmd: 'format.align.left' },
          { cmd: 'format.align.center' },
          { cmd: 'format.align.right' },
          { cmd: 'format.align.justify' },
          '-',
          { cmd: 'format.indent' },
          { cmd: 'format.outdent' },
        ],
      },
      {
        label: 'Line & paragraph spacing',
        submenu: [
          { cmd: 'format.lineHeight.1' },
          { cmd: 'format.lineHeight.1.15' },
          { cmd: 'format.lineHeight.1.5' },
          { cmd: 'format.lineHeight.2' },
          '-',
          { cmd: 'format.spaceBefore' },
          { cmd: 'format.spaceAfter' },
        ],
      },
      {
        label: 'Bullets & numbering',
        submenu: [{ cmd: 'format.list.bullet' }, { cmd: 'format.list.ordered' }, { cmd: 'format.list.check' }],
      },
      '-',
      {
        label: 'Table',
        enabled: (app) => !!app.ed && isInTable(app.ed),
        submenu: tableItems(),
      },
      {
        label: 'Image',
        enabled: (app) => !!app.ed && !!selectedImage(app.ed),
        submenu: [{ cmd: 'image.wrap.inline' }, { cmd: 'image.wrap.left' }, { cmd: 'image.wrap.right' }, { cmd: 'image.wrap.block' }, '-', { cmd: 'image.resetSize' }, { cmd: 'image.alt' }],
      },
      '-',
      { cmd: 'format.clear' },
    ],
  },
  {
    label: 'Tools',
    items: [{ cmd: 'tools.wordCount' }, { cmd: 'tools.spellcheck' }, '-', { cmd: 'tools.palette' }],
  },
  {
    label: 'Help',
    items: [{ cmd: 'tools.palette' }, { cmd: 'help.shortcuts' }, '-', { cmd: 'help.about' }],
  },
];

function tableItems(): MenuItem[] {
  return [
    { cmd: 'table.rowAbove' },
    { cmd: 'table.rowBelow' },
    { cmd: 'table.colLeft' },
    { cmd: 'table.colRight' },
    '-',
    { cmd: 'table.deleteRow' },
    { cmd: 'table.deleteCol' },
    { cmd: 'table.delete' },
    '-',
    { cmd: 'table.merge' },
    { cmd: 'table.split' },
    { cmd: 'table.headerRow' },
    { label: 'Cell background', submenu: CELL_COLORS.map((c) => ({ cmd: `table.cellColor.${c.value ?? 'none'}` })) },
  ];
}

/** Context menu for the document, depending on what's under the cursor. */
export function contextMenuItems(app: AppState): MenuItem[] {
  const items: MenuItem[] = [{ cmd: 'edit.cut' }, { cmd: 'edit.copy' }, { cmd: 'edit.paste' }, { cmd: 'edit.pastePlain' }, { cmd: 'edit.delete' }, '-'];
  const st = app.ed;
  if (st && selectedImage(st)) {
    items.push({ cmd: 'image.wrap.inline' }, { cmd: 'image.wrap.left' }, { cmd: 'image.wrap.right' }, { cmd: 'image.wrap.block' }, { cmd: 'image.resetSize' }, { cmd: 'image.alt' }, '-');
  }
  if (st && isInTable(st)) items.push(...tableItems(), '-');
  items.push({ cmd: 'insert.comment' });
  if (st && st.selection.empty && linkRangeAt(st, st.selection.from)) items.push({ label: 'Edit link…', action: (a) => (a.dialog = { kind: 'link' }) });
  else items.push({ cmd: 'insert.link' });
  items.push('-', { cmd: 'format.clear' }, { cmd: 'edit.selectAll' });
  return items;
}

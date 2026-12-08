// Menu definitions for the menu bar and context menus. Every item calls a real action.
import type { App, MenuItem } from './state.svelte';
import { FORMAT_PRESETS } from '../engine/format';
import { colToName } from '../engine/types';

const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
export const MOD = mac ? '⌘' : 'Ctrl+';
const ALT = mac ? '⌥' : 'Alt+';
const SHIFT = mac ? '⇧' : 'Shift+';

const sep: MenuItem = { separator: true };

export function numberFormatItems(app: App): MenuItem[] {
  const { row, col } = app.sel.active;
  const cur = app.wb.formatOf(app.sheetId, row, col) ?? 'General';
  return [
    ...FORMAT_PRESETS.map((p) => ({ label: p.label + (p.sample ? `   ${p.sample}` : ''), checked: cur === p.fmt, action: () => app.setFormat(p.fmt) })),
    sep,
    {
      label: 'Custom number format…',
      action: () =>
        (app.dialog = {
          kind: 'prompt', title: 'Custom number format', label: 'Format (for example #,##0.00 or yyyy-mm-dd)', value: cur,
          ok: (v) => {
            if (!v.trim()) return 'Enter a format.';
            app.setFormat(v.trim());
          },
        }),
    },
  ];
}

export function buildMenus(app: App): { label: string; items: () => MenuItem[] }[] {
  const ro = app.readOnly;
  const s = () => app.sheet;
  const r = () => app.primary;
  const rows = () => r().r2 - r().r1 + 1;
  const cols = () => r().c2 - r().c1 + 1;
  return [
    {
      label: 'File',
      items: () => [
        { label: 'New spreadsheet', action: () => app.newDocument() },
        { label: 'Open…', shortcut: `${MOD}O`, action: () => app.services.native ? app.returnToLibrary() : (app.dialog = { kind: 'open' }) },
        { label: 'Open example', submenu: exampleItems(app) },
        { label: 'Import…', action: () => pickFile(app) },
        sep,
        { label: 'Make a copy', action: () => app.newDocument({ ...app.wb.toJSON(), title: `Copy of ${app.wb.title}` }) },
        {
          label: 'Download',
          submenu: [
            { label: 'Microsoft Excel (.xlsx)', action: () => app.exportAs('xlsx') },
            { label: 'Comma-separated values (.csv, current sheet)', action: () => app.exportAs('csv') },
            { label: 'Tab-separated values (.tsv, current sheet)', action: () => app.exportAs('tsv') },
            { label: 'FuzzyPeanut workbook (.json)', action: () => app.exportAs('json') },
          ],
        },
        sep,
        { label: 'Rename', disabled: ro, action: () => (app.dialog = { kind: 'prompt', title: 'Rename spreadsheet', label: 'Name', value: app.wb.title, ok: (v) => app.rename(v) }) },
        { label: 'Version history', action: () => (app.panel = 'history') },
      ],
    },
    {
      label: 'Edit',
      items: () => [
        { label: 'Undo', shortcut: `${MOD}Z`, disabled: ro || !app.wb.undoStack.length, action: () => app.undo() },
        { label: 'Redo', shortcut: `${MOD}Y`, disabled: ro || !app.wb.redoStack.length, action: () => app.redo() },
        sep,
        { label: 'Cut', shortcut: `${MOD}X`, disabled: ro, action: () => app.copyToSystem(true) },
        { label: 'Copy', shortcut: `${MOD}C`, action: () => app.copyToSystem(false) },
        { label: 'Paste', shortcut: `${MOD}V`, disabled: ro, action: () => app.pasteFromSystem('all') },
        {
          label: 'Paste special', disabled: ro,
          submenu: [
            { label: 'Values only', shortcut: `${MOD}${SHIFT}V`, action: () => app.pasteFromSystem('values') },
            { label: 'Format only', action: () => app.pasteFromSystem('formats') },
            { label: 'Formula only', action: () => app.pasteFromSystem('formulas') },
          ],
        },
        sep,
        { label: 'Select all', shortcut: `${MOD}A`, action: () => app.selectAll() },
        {
          label: 'Delete', disabled: ro,
          submenu: [
            { label: 'Values', shortcut: 'Delete', action: () => app.clear('values') },
            { label: `Row${rows() > 1 ? 's' : ''} ${r().r1 + 1}${rows() > 1 ? ` - ${r().r2 + 1}` : ''}`, action: () => app.remove('row') },
            { label: `Column${cols() > 1 ? 's' : ''} ${colToName(r().c1)}${cols() > 1 ? ` - ${colToName(r().c2)}` : ''}`, action: () => app.remove('col') },
            { label: 'Notes', action: () => app.clear('notes') },
          ],
        },
        sep,
        { label: 'Find', shortcut: `${MOD}F`, action: () => (app.dialog = { kind: 'find', replace: false }) },
        { label: 'Find and replace', shortcut: `${MOD}H`, disabled: ro, action: () => (app.dialog = { kind: 'find', replace: true }) },
      ],
    },
    {
      label: 'View',
      items: () => [
        {
          label: 'Freeze',
          disabled: ro,
          submenu: [
            { label: 'No rows', checked: s().meta.frozen.rows === 0, action: () => app.freeze(0, null) },
            { label: '1 row', checked: s().meta.frozen.rows === 1, action: () => app.freeze(1, null) },
            { label: '2 rows', checked: s().meta.frozen.rows === 2, action: () => app.freeze(2, null) },
            { label: `Up to row ${app.sel.active.row + 1}`, action: () => app.freeze(app.sel.active.row + 1, null) },
            sep,
            { label: 'No columns', checked: s().meta.frozen.cols === 0, action: () => app.freeze(null, 0) },
            { label: '1 column', checked: s().meta.frozen.cols === 1, action: () => app.freeze(null, 1) },
            { label: '2 columns', checked: s().meta.frozen.cols === 2, action: () => app.freeze(null, 2) },
            { label: `Up to column ${colToName(app.sel.active.col)}`, action: () => app.freeze(null, app.sel.active.col + 1) },
          ],
        },
        sep,
        { label: 'Show gridlines', checked: s().meta.gridlines, disabled: ro, action: () => app.apply([{ t: 'meta', s: app.sheetId, key: 'gridlines', value: !s().meta.gridlines }], 'Gridlines') },
        { label: 'Show formula bar', checked: app.showFormulaBar, action: () => (app.showFormulaBar = !app.showFormulaBar) },
        { label: 'Show formulas', shortcut: `${MOD}\``, checked: app.showFormulas, action: () => (app.showFormulas = !app.showFormulas) },
        sep,
        { label: 'Zoom', submenu: [50, 75, 90, 100, 125, 150, 200].map((z) => ({ label: `${z}%`, checked: Math.round(app.zoom * 100) === z, action: () => app.setZoom(z / 100) })) },
        ...(!app.services.native ? [{ label: 'Theme', submenu: [
          { label: 'Light', checked: app.theme === 'light', action: () => app.setTheme('light') },
          { label: 'Dark', checked: app.theme === 'dark', action: () => app.setTheme('dark') },
        ] }] : []),
      ],
    },
    {
      label: 'Insert',
      items: () => [
        { label: `${rows()} row${rows() > 1 ? 's' : ''} above`, disabled: ro, action: () => app.insert('row', 'before') },
        { label: `${rows()} row${rows() > 1 ? 's' : ''} below`, disabled: ro, action: () => app.insert('row', 'after') },
        { label: `${cols()} column${cols() > 1 ? 's' : ''} left`, disabled: ro, action: () => app.insert('col', 'before') },
        { label: `${cols()} column${cols() > 1 ? 's' : ''} right`, disabled: ro, action: () => app.insert('col', 'after') },
        sep,
        { label: 'Sheet', shortcut: `${SHIFT}F11`, disabled: ro, action: () => app.addSheet() },
        sep,
        { label: 'Chart', disabled: ro, action: () => app.insertChart() },
        sep,
        { label: 'Function', submenu: ['SUM', 'AVERAGE', 'COUNT', 'MAX', 'MIN', 'IF', 'VLOOKUP', 'XLOOKUP', 'SUMIF', 'COUNTIF'].map((f) => ({ label: f, disabled: ro, action: () => insertFunction(app, f) })) },
        sep,
        { label: 'Checkbox', disabled: ro, action: () => app.insertControl('checkbox') },
        { label: 'Dropdown', disabled: ro, action: () => app.insertControl('dropdown') },
        sep,
        { label: 'Comment', shortcut: `${MOD}${ALT}M`, disabled: app.access === 'viewer', action: () => app.addComment() },
        { label: 'Note', shortcut: `${SHIFT}F2`, disabled: ro, action: () => app.editNote() },
      ],
    },
    {
      label: 'Format',
      items: () => [
        { label: 'Number', disabled: ro, submenu: numberFormatItems(app) },
        {
          label: 'Text', disabled: ro,
          submenu: [
            { label: 'Bold', shortcut: `${MOD}B`, action: () => app.toggleStyle('bold') },
            { label: 'Italic', shortcut: `${MOD}I`, action: () => app.toggleStyle('italic') },
            { label: 'Underline', shortcut: `${MOD}U`, action: () => app.toggleStyle('underline') },
            { label: 'Strikethrough', shortcut: `${ALT}${SHIFT}5`, action: () => app.toggleStyle('strike') },
          ],
        },
        {
          label: 'Alignment', disabled: ro,
          submenu: [
            { label: 'Left', action: () => app.setStyle({ halign: 'left' }) },
            { label: 'Center', action: () => app.setStyle({ halign: 'center' }) },
            { label: 'Right', action: () => app.setStyle({ halign: 'right' }) },
            sep,
            { label: 'Top', action: () => app.setStyle({ valign: 'top' }) },
            { label: 'Middle', action: () => app.setStyle({ valign: 'middle' }) },
            { label: 'Bottom', action: () => app.setStyle({ valign: 'bottom' }) },
          ],
        },
        {
          label: 'Wrapping', disabled: ro,
          submenu: [
            { label: 'Overflow', action: () => app.setWrap(false) },
            { label: 'Wrap', action: () => app.setWrap(true) },
          ],
        },
        {
          label: 'Merge cells', disabled: ro,
          submenu: [
            { label: 'Merge all', action: () => app.merge('all') },
            { label: 'Merge horizontally', action: () => app.merge('horizontal') },
            { label: 'Merge vertically', action: () => app.merge('vertical') },
            { label: 'Unmerge', action: () => app.merge('unmerge') },
          ],
        },
        sep,
        { label: 'Conditional formatting', disabled: ro, action: () => (app.panel = 'cf') },
        sep,
        { label: 'Clear formatting', shortcut: `${MOD}\\`, disabled: ro, action: () => app.clear('formats') },
      ],
    },
    {
      label: 'Data',
      items: () => [
        { label: `Sort sheet by column ${colToName(app.sel.active.col)} (A to Z)`, disabled: ro, action: () => app.sortSheet(true) },
        { label: `Sort sheet by column ${colToName(app.sel.active.col)} (Z to A)`, disabled: ro, action: () => app.sortSheet(false) },
        { label: 'Sort range…', disabled: ro, action: () => (app.dialog = { kind: 'sort' }) },
        sep,
        { label: s().meta.filter ? 'Remove filter' : 'Create a filter', disabled: ro, action: () => app.toggleFilter() },
        sep,
        { label: 'Named ranges', action: () => (app.panel = 'names') },
        { label: 'Data validation', disabled: ro, action: () => (app.panel = 'validation') },
        sep,
        {
          label: 'Remove duplicates', disabled: ro,
          action: () => (app.dialog = { kind: 'confirm', title: 'Remove duplicates', message: 'Remove duplicate rows from the selected data region? The first row is treated as a header.', okLabel: 'Remove duplicates', ok: () => app.removeDuplicates(true) }),
        },
      ],
    },
    {
      label: 'Help',
      items: () => [
        { label: 'Keyboard shortcuts', shortcut: `${MOD}/`, action: () => (app.dialog = { kind: 'shortcuts' }) },
        { label: 'Function list', action: () => (app.dialog = { kind: 'functions' }) },
        { label: 'Supported features and limits', action: () => (app.dialog = { kind: 'about' }) },
      ],
    },
  ];
}

function exampleItems(app: App): MenuItem[] {
  return [
    { label: 'Financial calculations', action: () => app.openExample('financial') },
    { label: 'Inventory management', action: () => app.openExample('inventory') },
    { label: 'Sales dashboard (charts)', action: () => app.openExample('sales') },
    { label: 'Cross-sheet budget', action: () => app.openExample('budget') },
    { label: 'Large dataset (50,000 rows)', action: () => app.openExample('large') },
  ];
}

export function pickFile(app: App) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.xlsx,.csv,.tsv,.txt,.json';
  input.onchange = () => {
    const f = input.files?.[0];
    if (f) app.dialog = { kind: 'import', file: f };
  };
  input.click();
}

/** Insert a function over the selection (or start typing it). */
export function insertFunction(app: App, name: string) {
  const r = app.primary;
  const multi = r.r1 !== r.r2 || r.c1 !== r.c2;
  if (multi && ['SUM', 'AVERAGE', 'COUNT', 'MAX', 'MIN'].includes(name)) {
    const used = app.wb.engine.usedBounds(app.sheetId);
    const r2 = Math.min(r.r2, Math.max(r.r1, used.rows - 1));
    const target = { row: r2 + 1, col: r.c1 };
    const ops = [];
    for (let c = r.c1; c <= r.c2; c++) {
      const ref = `${colToName(c)}${r.r1 + 1}:${colToName(c)}${r2 + 1}`;
      ops.push({ t: 'cell' as const, s: app.sheetId, r: target.row, c, cell: { f: `${name}(${ref})` } });
    }
    app.apply(ops, `Insert ${name}`);
    app.selectCell(target.row, target.col);
    return;
  }
  app.startEdit(`=${name}(`);
}

export function cellMenu(app: App): MenuItem[] {
  const ro = app.readOnly;
  const r = app.primary;
  const rows = r.r2 - r.r1 + 1;
  const cols = r.c2 - r.c1 + 1;
  return [
    { label: 'Cut', shortcut: `${MOD}X`, disabled: ro, action: () => app.copyToSystem(true) },
    { label: 'Copy', shortcut: `${MOD}C`, action: () => app.copyToSystem(false) },
    { label: 'Paste', shortcut: `${MOD}V`, disabled: ro, action: () => app.pasteFromSystem('all') },
    { label: 'Paste special', disabled: ro, submenu: [
      { label: 'Values only', action: () => app.pasteFromSystem('values') },
      { label: 'Format only', action: () => app.pasteFromSystem('formats') },
    ] },
    sep,
    { label: `Insert ${rows} row${rows > 1 ? 's' : ''} above`, disabled: ro, action: () => app.insert('row', 'before') },
    { label: `Insert ${cols} column${cols > 1 ? 's' : ''} left`, disabled: ro, action: () => app.insert('col', 'before') },
    { label: `Delete row${rows > 1 ? 's' : ''}`, disabled: ro, action: () => app.remove('row') },
    { label: `Delete column${cols > 1 ? 's' : ''}`, disabled: ro, action: () => app.remove('col') },
    { label: 'Clear contents', shortcut: 'Delete', disabled: ro, action: () => app.clear('values') },
    sep,
    { label: 'Sort range…', disabled: ro, action: () => (app.dialog = { kind: 'sort' }) },
    { label: 'Define named range…', disabled: ro, action: () => (app.panel = 'names') },
    { label: 'Conditional formatting', disabled: ro, action: () => (app.panel = 'cf') },
    { label: 'Data validation', disabled: ro, action: () => (app.panel = 'validation') },
    sep,
    { label: 'Comment', disabled: app.access === 'viewer', action: () => app.addComment() },
    { label: 'Insert note', disabled: ro, action: () => app.editNote() },
    { label: 'Insert chart', disabled: ro, action: () => app.insertChart() },
  ];
}

export function headerMenu(app: App, axis: 'row' | 'col', index: number): MenuItem[] {
  const ro = app.readOnly;
  const r = app.primary;
  const n = axis === 'row' ? r.r2 - r.r1 + 1 : r.c2 - r.c1 + 1;
  const what = axis === 'row' ? (n > 1 ? `${n} rows` : '1 row') : n > 1 ? `${n} columns` : '1 column';
  const label = axis === 'row' ? (n > 1 ? `rows ${r.r1 + 1} - ${r.r2 + 1}` : `row ${r.r1 + 1}`) : n > 1 ? `columns ${colToName(r.c1)} - ${colToName(r.c2)}` : `column ${colToName(r.c1)}`;
  const indices = app.selectedIndices(axis, index);
  const cur = axis === 'row' ? app.sheet.rows.size(index) : app.sheet.cols.size(index);
  return [
    { label: 'Cut', disabled: ro, action: () => app.copyToSystem(true) },
    { label: 'Copy', action: () => app.copyToSystem(false) },
    { label: 'Paste', disabled: ro, action: () => app.pasteFromSystem('all') },
    sep,
    { label: axis === 'row' ? `Insert ${what} above` : `Insert ${what} left`, disabled: ro, action: () => app.insert(axis, 'before') },
    { label: axis === 'row' ? `Insert ${what} below` : `Insert ${what} right`, disabled: ro, action: () => app.insert(axis, 'after') },
    { label: `Delete ${label}`, disabled: ro, action: () => app.remove(axis) },
    { label: `Clear ${label}`, disabled: ro, action: () => app.clear('values') },
    { label: `Hide ${label}`, disabled: ro, action: () => app.setHidden(axis, true) },
    { label: axis === 'row' ? 'Unhide rows' : 'Unhide columns', disabled: ro, action: () => app.setHidden(axis, false) },
    {
      label: `Resize ${label}…`, disabled: ro,
      action: () =>
        (app.dialog = {
          kind: 'prompt', title: `Resize ${label}`, label: `${axis === 'row' ? 'Height' : 'Width'} in pixels (blank = default)`, value: String(cur),
          ok: (v) => {
            if (v.trim() === '') return app.resize(axis, indices, null);
            const px = Number(v);
            if (!Number.isFinite(px) || px < 2 || px > 2000) return 'Enter a size between 2 and 2000.';
            app.resize(axis, indices, px);
          },
        }),
    },
    { label: 'Fit to data', disabled: ro, action: () => app.autoFit(axis, indices) },
    ...(axis === 'col'
      ? [sep, { label: 'Sort sheet A to Z', disabled: ro, action: () => app.sortSheet(true) }, { label: 'Sort sheet Z to A', disabled: ro, action: () => app.sortSheet(false) }]
      : []),
  ];
}

export function tabMenu(app: App, id: string): MenuItem[] {
  const ro = app.readOnly;
  const idx = app.wb.sheets.findIndex((s) => s.id === id);
  const colors = ['#d93025', '#e8710a', '#f9ab00', '#188038', '#1a73e8', '#9334e6', '#5f6368'];
  return [
    { label: 'Delete', disabled: ro || app.wb.sheets.length < 2, action: () => app.deleteSheet(id) },
    { label: 'Duplicate', disabled: ro, action: () => app.duplicateSheet(id) },
    { label: 'Rename', disabled: ro, action: () => app.promptRenameSheet(id) },
    {
      label: 'Change color', disabled: ro,
      submenu: [{ label: 'Reset', action: () => app.setTabColor(id, null) }, ...colors.map((c) => ({ label: `■ ${c}`, action: () => app.setTabColor(id, c) }))],
    },
    sep,
    { label: 'Move right', disabled: ro || idx >= app.wb.sheets.length - 1, action: () => app.moveSheet(id, idx + 1) },
    { label: 'Move left', disabled: ro || idx <= 0, action: () => app.moveSheet(id, idx - 1) },
  ];
}

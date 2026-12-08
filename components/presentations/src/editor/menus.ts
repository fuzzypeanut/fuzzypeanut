/** Menu definitions for the menu bar and context menus. Every item performs its action. */
import { ed, type MenuItem } from './store.svelte';
import * as A from './actions';
import * as C from '../model/commands';
import { SHAPE_KINDS, type ShapeKind } from '../model/types';
import { SAMPLES } from '../samples';
import { THEMES } from '../model/themes';
import { createTextBox, structuredCloneSafe } from '../model/defaults';
import { uid } from '../model/util';

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
export const MOD = isMac ? '⌘' : 'Ctrl+';
const k = (s: string) => s.replace('Mod+', MOD);

const sep: MenuItem = { separator: true };

export const SHAPE_LABELS: Record<ShapeKind, string> = {
  rect: 'Rectangle', roundRect: 'Rounded rectangle', ellipse: 'Oval', triangle: 'Triangle', rtTriangle: 'Right triangle', diamond: 'Diamond',
  parallelogram: 'Parallelogram', trapezoid: 'Trapezoid', pentagon: 'Pentagon', hexagon: 'Hexagon', octagon: 'Octagon', star5: 'Star',
  plus: 'Plus', rightArrow: 'Right arrow', leftArrow: 'Left arrow', upArrow: 'Up arrow', downArrow: 'Down arrow', chevron: 'Chevron',
  homePlate: 'Pentagon arrow', wedgeRectCallout: 'Callout', heart: 'Heart',
};

function shapeItems(): MenuItem[] {
  return SHAPE_KINDS.map((s) => ({ label: SHAPE_LABELS[s], action: () => A.insertShape(s), testId: `insert-shape-${s}` }));
}

export function orderItems(): MenuItem[] {
  const none = !ed.selection.length;
  return [
    { label: 'Bring to front', shortcut: k('Mod+Shift+↑'), action: () => A.order('front'), disabled: none },
    { label: 'Bring forward', shortcut: k('Mod+↑'), action: () => A.order('forward'), disabled: none },
    { label: 'Send backward', shortcut: k('Mod+↓'), action: () => A.order('backward'), disabled: none },
    { label: 'Send to back', shortcut: k('Mod+Shift+↓'), action: () => A.order('back'), disabled: none },
  ];
}

export function alignItems(): MenuItem[] {
  const none = !ed.selection.length;
  return [
    { label: 'Left', action: () => A.alignSel('left'), disabled: none, testId: 'align-left' },
    { label: 'Center', action: () => A.alignSel('center'), disabled: none },
    { label: 'Right', action: () => A.alignSel('right'), disabled: none },
    sep,
    { label: 'Top', action: () => A.alignSel('top'), disabled: none },
    { label: 'Middle', action: () => A.alignSel('middle'), disabled: none },
    { label: 'Bottom', action: () => A.alignSel('bottom'), disabled: none },
  ];
}

export function distributeItems(): MenuItem[] {
  const few = ed.selection.length < 3;
  return [
    { label: 'Horizontally', action: () => A.distributeSel('h'), disabled: few },
    { label: 'Vertically', action: () => A.distributeSel('v'), disabled: few },
  ];
}

function layoutItems(): MenuItem[] {
  return ed.doc.layouts.map((l) => ({ label: l.name, action: () => A.applyLayout(l.id), checked: l.id === ed.slide.layoutId }));
}

function newSlideItems(): MenuItem[] {
  return ed.doc.layouts.map((l) => ({ label: l.name, action: () => A.newSlide(l.id) }));
}

export function menubar(): { id: string; label: string; items: () => MenuItem[] }[] {
  return [
    {
      id: 'file',
      label: 'File',
      items: () => [
        { label: 'New presentation', action: () => A.newPresentation(), testId: 'menu-new' },
        A.isHosted() ? { label: 'Return to Presentations', action: () => A.returnToLibrary() } : { label: 'Open from this browser…', action: () => (ed.dialog = { kind: 'open' }) },
        { label: 'Open or import file…', shortcut: k('Mod+O'), action: () => A.openFile(), testId: 'menu-open-file' },
        ...(A.isHosted() ? [] : [{ label: 'Examples', submenu: SAMPLES.map((s) => ({ label: s.label, action: () => loadSample(s.id), testId: `sample-${s.id}` })) }]),
        sep,
        { label: 'Rename', action: () => (ed.dialog = { kind: 'rename' }) },
        { label: 'Save now', shortcut: k('Mod+S'), action: () => A.saveNow() },
        { label: 'Version history', submenu: [
          ...(A.isHosted() ? [] : [{ label: 'Name current version', action: () => A.saveVersion('Named version') }]),
          { label: 'See version history', action: () => (ed.dialog = { kind: 'versions' }) },
        ] },
        sep,
        { label: 'Download', testId: 'menu-download', submenu: [
          { label: 'Microsoft PowerPoint (.pptx)', action: () => A.exportAs('pptx'), testId: 'download-pptx' },
          { label: 'OpenDocument (.odp)', action: () => A.exportAs('odp'), testId: 'download-odp' },
          { label: 'PDF document (.pdf)', action: () => A.exportAs('pdf'), testId: 'download-pdf' },
          { label: 'Native file (.fpslides.json)', action: () => A.exportAs('json'), testId: 'download-json' },
        ] },
        { label: 'Page setup', action: () => (ed.dialog = { kind: 'pageSetup' }), testId: 'menu-page-setup' },
        { label: 'Print', shortcut: k('Mod+P'), action: () => A.printDoc() },
        { label: 'Print with speaker notes', action: () => A.printDoc(true) },
      ],
    },
    {
      id: 'edit',
      label: 'Edit',
      items: () => [
        { label: ed.history.undoLabel() ? `Undo ${ed.history.undoLabel()!.toLowerCase()}` : 'Undo', shortcut: k('Mod+Z'), action: () => ed.undo(), disabled: !ed.history.canUndo() },
        { label: ed.history.redoLabel() ? `Redo ${ed.history.redoLabel()!.toLowerCase()}` : 'Redo', shortcut: k('Mod+Y'), action: () => ed.redo(), disabled: !ed.history.canRedo() },
        sep,
        { label: 'Cut', shortcut: k('Mod+X'), action: () => A.cut(), disabled: !ed.selection.length },
        { label: 'Copy', shortcut: k('Mod+C'), action: () => A.copy(), disabled: !ed.selection.length },
        { label: 'Paste', shortcut: k('Mod+V'), action: () => A.paste() },
        { label: 'Duplicate', shortcut: k('Mod+D'), action: () => A.duplicateSelection() },
        { label: 'Delete', shortcut: 'Del', action: () => A.deleteSelection(), disabled: !ed.selection.length },
        sep,
        { label: 'Select all', shortcut: k('Mod+A'), action: () => A.selectAll() },
        { label: 'Select none', shortcut: 'Esc', action: () => ed.select([]) },
      ],
    },
    {
      id: 'view',
      label: 'View',
      items: () => [
        { label: 'Slideshow', shortcut: k('Mod+Enter'), action: () => A.present('show') },
        { label: 'Presenter view', action: () => A.present('presenter') },
        { label: 'Present from beginning', shortcut: 'F5', action: () => A.present('show', true) },
        sep,
        { label: 'Master', action: () => (ed.mode === 'master' ? A.exitMaster() : A.enterMaster()), checked: ed.mode === 'master', testId: 'menu-master' },
        sep,
        { label: 'Show rulers', checked: ed.ui.rulers, action: () => toggle('rulers') },
        { label: 'Show guides', checked: ed.ui.guides, action: () => toggle('guides') },
        { label: 'Show grid', checked: ed.ui.grid, action: () => toggle('grid') },
        { label: 'Snap to grid', checked: ed.ui.snapGrid, action: () => toggle('snapGrid') },
        { label: 'Smart guides', checked: ed.ui.smartGuides, action: () => toggle('smartGuides') },
        { label: 'Clear guides', action: () => ed.exec('Clear guides', C.setGuides([], [])), disabled: !ed.doc.guides.x.length && !ed.doc.guides.y.length },
        sep,
        { label: 'Speaker notes', checked: ed.ui.notes, action: () => toggle('notes') },
        { label: 'Format options panel', checked: ed.ui.panel, action: () => toggle('panel') },
        sep,
        { label: 'Zoom', submenu: [
          { label: 'Fit', action: () => A.setZoom(null), checked: ed.zoom === null },
          ...[0.5, 0.75, 1, 1.5, 2].map((z) => ({ label: `${z * 100}%`, action: () => A.setZoom(z), checked: ed.zoom === z })),
          sep,
          { label: 'Zoom in', shortcut: k('Mod+Alt+='), action: () => A.zoomBy(1.25) },
          { label: 'Zoom out', shortcut: k('Mod+Alt+-'), action: () => A.zoomBy(0.8) },
        ] },
        { label: 'App theme', submenu: (['light', 'dark', 'system'] as const).map((t) => ({ label: t[0].toUpperCase() + t.slice(1), checked: ed.ui.appTheme === t, action: () => { ed.ui.appTheme = t; ed.savePrefs(); } })) },
      ],
    },
    {
      id: 'insert',
      label: 'Insert',
      items: () => [
        { label: 'Text box', action: () => A.insertTextBox(), testId: 'insert-textbox' },
        { label: 'Image', submenu: [
          { label: 'Upload from computer', action: () => A.insertImageFromFile() },
          ...(A.isHosted() ? [] : [{ label: 'By URL', action: () => (ed.dialog = { kind: 'image-url' }) }]),
        ] },
        { label: 'Shape', submenu: shapeItems() },
        { label: 'Line', submenu: [
          { label: 'Line', action: () => A.insertLine(false) },
          { label: 'Arrow', action: () => A.insertLine(true) },
          { label: 'Connector (draw)', action: () => (ed.tool = { kind: 'connector', elbow: false }) },
          { label: 'Elbow connector (draw)', action: () => (ed.tool = { kind: 'connector', elbow: true }) },
        ] },
        { label: 'Table', submenu: [[2, 2], [3, 3], [4, 3], [5, 4], [6, 5]].map(([r, c]) => ({ label: `${r} × ${c}`, action: () => A.insertTable(r, c), testId: `insert-table-${r}x${c}` })) },
        { label: 'Chart', submenu: [
          { label: 'Column', action: () => A.insertChart('column'), testId: 'insert-chart-column' },
          { label: 'Bar', action: () => A.insertChart('bar') },
          { label: 'Line', action: () => A.insertChart('line') },
          { label: 'Pie', action: () => A.insertChart('pie') },
        ] },
        sep,
        { label: 'Link', shortcut: k('Mod+K'), action: () => (ed.dialog = { kind: 'link' }), disabled: !ed.selection.length && !ed.editing },
        sep,
        { label: 'New slide', shortcut: k('Mod+M'), action: () => A.newSlide() },
        ...(ed.mode === 'master' && ed.masterTarget?.kind === 'layout'
          ? [sep, { label: 'Placeholder', submenu: (['title', 'subtitle', 'body'] as const).map((p) => ({ label: p[0].toUpperCase() + p.slice(1), action: () => insertPlaceholder(p) })) }]
          : []),
      ],
    },
    {
      id: 'format',
      label: 'Format',
      items: () => {
        const textSel = !!ed.editing || ed.selected.some((e) => e.type === 'shape' || e.type === 'table');
        return [
          { label: 'Text', disabled: !textSel, submenu: [
            { label: 'Bold', shortcut: k('Mod+B'), action: () => A.toggleStyle('bold') },
            { label: 'Italic', shortcut: k('Mod+I'), action: () => A.toggleStyle('italic') },
            { label: 'Underline', shortcut: k('Mod+U'), action: () => A.toggleStyle('underline') },
            { label: 'Strikethrough', shortcut: k('Alt+Shift+5'), action: () => A.toggleStyle('strike') },
            { label: 'Superscript', shortcut: k('Mod+.'), action: () => A.formatText({ baseline: ed.textStyle.baseline === 'super' ? null : 'super' }) },
            { label: 'Subscript', shortcut: k('Mod+,'), action: () => A.formatText({ baseline: ed.textStyle.baseline === 'sub' ? null : 'sub' }) },
          ] },
          { label: 'Align & indent', disabled: !textSel, submenu: [
            { label: 'Left', shortcut: k('Mod+Shift+L'), action: () => A.formatParagraph({ align: 'left' }) },
            { label: 'Center', shortcut: k('Mod+Shift+E'), action: () => A.formatParagraph({ align: 'center' }) },
            { label: 'Right', shortcut: k('Mod+Shift+R'), action: () => A.formatParagraph({ align: 'right' }) },
            { label: 'Justified', shortcut: k('Mod+Shift+J'), action: () => A.formatParagraph({ align: 'justify' }) },
            sep,
            { label: 'Increase indent', shortcut: k('Mod+]'), action: () => A.indent(1) },
            { label: 'Decrease indent', shortcut: k('Mod+['), action: () => A.indent(-1) },
          ] },
          { label: 'Line & paragraph spacing', disabled: !textSel, submenu: [
            ...[1, 1.15, 1.5, 2].map((v) => ({ label: v === 1 ? 'Single' : v === 2 ? 'Double' : String(v), action: () => A.formatParagraph({ lineHeight: v }), checked: (ed.paragraph?.lineHeight ?? 1) === v })),
            sep,
            { label: 'Add space before paragraph', action: () => A.formatParagraph((p) => ({ spaceBefore: (p.spaceBefore ?? 0) + 6 })) },
            { label: 'Add space after paragraph', action: () => A.formatParagraph((p) => ({ spaceAfter: (p.spaceAfter ?? 0) + 6 })) },
            { label: 'Remove paragraph spacing', action: () => A.formatParagraph({ spaceBefore: undefined, spaceAfter: undefined }) },
          ] },
          { label: 'Bullets & numbering', disabled: !textSel, submenu: [
            { label: 'Bulleted list', shortcut: k('Mod+Shift+8'), action: () => A.toggleList('bullet') },
            { label: 'Numbered list', shortcut: k('Mod+Shift+7'), action: () => A.toggleList('number') },
          ] },
          sep,
          { label: 'Clear formatting', shortcut: k('Mod+\\'), action: () => A.clearFormatting(), disabled: !textSel },
          sep,
          { label: 'Format options', action: () => { ed.ui.panel = true; ed.panelTab = 'format'; ed.savePrefs(); } },
        ];
      },
    },
    {
      id: 'slide',
      label: 'Slide',
      items: () => [
        { label: 'New slide', shortcut: k('Mod+M'), action: () => A.newSlide(), testId: 'menu-new-slide' },
        { label: 'New slide with layout', submenu: newSlideItems() },
        { label: 'Duplicate slide', action: () => A.duplicateSlides() },
        { label: 'Delete slide', action: () => A.deleteSlides() },
        { label: ed.slide.hidden ? 'Unskip slide' : 'Skip slide', action: () => A.toggleHidden(), testId: 'menu-skip-slide' },
        sep,
        { label: 'Move slide up', shortcut: k('Mod+↑'), action: () => A.moveSelectedSlides(-1), disabled: ed.slideIndex === 0 },
        { label: 'Move slide down', shortcut: k('Mod+↓'), action: () => A.moveSelectedSlides(1), disabled: ed.slideIndex === ed.doc.slides.length - 1 },
        sep,
        { label: 'Change background', action: () => { ed.ui.panel = true; ed.panelTab = 'slide'; ed.savePrefs(); } },
        { label: 'Apply layout', submenu: layoutItems() },
        { label: 'Transition', action: () => { ed.ui.panel = true; ed.panelTab = 'animate'; ed.savePrefs(); } },
        sep,
        { label: 'Edit master', action: () => A.enterMaster() },
        { label: 'Change theme', submenu: THEMES.map((t) => ({ label: t.name, checked: ed.doc.theme.id === t.id, action: () => ed.exec('Change theme', C.setTheme(t)) })) },
      ],
    },
    {
      id: 'arrange',
      label: 'Arrange',
      items: () => [
        { label: 'Order', submenu: orderItems(), disabled: !ed.selection.length },
        { label: 'Align', submenu: alignItems(), disabled: !ed.selection.length },
        { label: 'Distribute', submenu: distributeItems(), disabled: ed.selection.length < 3 },
        sep,
        { label: 'Group', shortcut: k('Mod+Alt+G'), action: () => A.groupSel(), disabled: ed.selection.length < 2 },
        { label: 'Ungroup', shortcut: k('Mod+Alt+Shift+G'), action: () => A.ungroupSel(), disabled: !ed.selected.some((e) => e.groupId) },
        sep,
        { label: 'Rotate', disabled: !ed.selection.length, submenu: [
          { label: 'Rotate clockwise 90°', action: () => A.rotateSel(90) },
          { label: 'Rotate counter-clockwise 90°', action: () => A.rotateSel(-90) },
          { label: 'Flip horizontally', action: () => A.flipSel('h') },
          { label: 'Flip vertically', action: () => A.flipSel('v') },
        ] },
      ],
    },
    {
      id: 'help',
      label: 'Help',
      items: () => [
        { label: 'Keyboard shortcuts', shortcut: k('Mod+/'), action: () => (ed.dialog = { kind: 'shortcuts' }) },
        { label: 'Performance', action: () => (ed.dialog = { kind: 'perf' }) },
        { label: 'Supported features & limits', action: () => (ed.dialog = { kind: 'about' }) },
      ],
    },
  ];
}

function toggle(key: 'rulers' | 'guides' | 'grid' | 'snapGrid' | 'smartGuides' | 'notes' | 'panel') {
  ed.ui[key] = !ed.ui[key];
  ed.savePrefs();
}

export function loadSample(id: string) {
  const s = SAMPLES.find((x) => x.id === id);
  if (!s) return;
  A.saveNow().then(() => {
    ed.replaceDoc(s.make());
    A.saveNow();
  });
}

function insertPlaceholder(kind: 'title' | 'subtitle' | 'body') {
  const layout = ed.doc.layouts.find((l) => l.id === ed.masterTarget?.id);
  if (!layout) return;
  const src = ed.doc.layouts.flatMap((l) => l.elements).find((e) => e.placeholder === kind);
  const el = src ? { ...structuredCloneSafe(src), id: uid('el') } : { ...createTextBox(100, 100, 600, 80), placeholder: kind };
  ed.exec('Insert placeholder', C.addElements(ed.ref, [el]));
  ed.select([el.id]);
}

/** Context menu for the canvas (element or empty area). */
export function canvasContextMenu(cell?: [number, number] | null): MenuItem[] {
  const sel = ed.selected;
  if (!sel.length) {
    return [
      { label: 'Paste', shortcut: k('Mod+V'), action: () => A.paste() },
      { label: 'Select all', shortcut: k('Mod+A'), action: () => A.selectAll() },
      sep,
      { label: 'New slide', action: () => A.newSlide() },
      { label: 'Apply layout', submenu: layoutItems() },
      { label: 'Change background', action: () => { ed.ui.panel = true; ed.panelTab = 'slide'; } },
      { label: 'Transition', action: () => { ed.ui.panel = true; ed.panelTab = 'animate'; } },
    ];
  }
  const one = sel.length === 1 ? sel[0] : null;
  const items: MenuItem[] = [
    { label: 'Cut', shortcut: k('Mod+X'), action: () => A.cut() },
    { label: 'Copy', shortcut: k('Mod+C'), action: () => A.copy() },
    { label: 'Paste', shortcut: k('Mod+V'), action: () => A.paste() },
    { label: 'Duplicate', shortcut: k('Mod+D'), action: () => A.duplicateSelection() },
    { label: 'Delete', shortcut: 'Del', action: () => A.deleteSelection() },
    sep,
  ];
  if (one?.type === 'table' && cell) {
    const ref = ed.ref;
    items.push(
      { label: 'Insert row above', action: () => ed.exec('Insert row', C.insertTableRow(ref, one.id, cell[0])) },
      { label: 'Insert row below', action: () => ed.exec('Insert row', C.insertTableRow(ref, one.id, cell[0] + 1)) },
      { label: 'Insert column left', action: () => ed.exec('Insert column', C.insertTableColumn(ref, one.id, cell[1])) },
      { label: 'Insert column right', action: () => ed.exec('Insert column', C.insertTableColumn(ref, one.id, cell[1] + 1)) },
      { label: 'Delete row', action: () => ed.exec('Delete row', C.deleteTableRow(ref, one.id, cell[0])), disabled: one.rows.length < 2 },
      { label: 'Delete column', action: () => ed.exec('Delete column', C.deleteTableColumn(ref, one.id, cell[1])), disabled: one.colWidths.length < 2 },
      sep,
    );
  }
  if (one?.type === 'image') {
    items.push(
      { label: 'Crop image', action: () => (ed.cropping = one.id) },
      { label: 'Reset crop', action: () => ed.exec('Reset crop', C.updateElements(ed.ref, [one.id], { crop: { l: 0, t: 0, r: 0, b: 0 } })) },
      { label: 'Replace image', action: () => A.replaceImage() },
      sep,
    );
  }
  if (one?.type === 'chart') items.push({ label: 'Edit chart data', action: () => (ed.dialog = { kind: 'chartData', data: { id: one.id } }) }, sep);
  items.push(
    { label: 'Order', submenu: orderItems() },
    { label: 'Align', submenu: alignItems() },
    { label: 'Distribute', submenu: distributeItems(), disabled: sel.length < 3 },
    sel.some((e) => e.groupId) ? { label: 'Ungroup', action: () => A.ungroupSel() } : { label: 'Group', action: () => A.groupSel(), disabled: sel.length < 2 },
    { label: 'Rotate', submenu: [
      { label: 'Rotate clockwise 90°', action: () => A.rotateSel(90) },
      { label: 'Rotate counter-clockwise 90°', action: () => A.rotateSel(-90) },
      { label: 'Flip horizontally', action: () => A.flipSel('h') },
      { label: 'Flip vertically', action: () => A.flipSel('v') },
    ] },
    sep,
    { label: 'Link…', shortcut: k('Mod+K'), action: () => (ed.dialog = { kind: 'link' }) },
    { label: 'Animate', action: () => { ed.ui.panel = true; ed.panelTab = 'animate'; } },
    { label: 'Format options', action: () => { ed.ui.panel = true; ed.panelTab = 'format'; } },
  );
  return items;
}

export function slideContextMenu(): MenuItem[] {
  const many = ed.selectedSlideIds.length > 1;
  return [
    { label: 'New slide', shortcut: k('Mod+M'), action: () => A.newSlide() },
    { label: many ? 'Duplicate slides' : 'Duplicate slide', action: () => A.duplicateSlides(), testId: 'ctx-duplicate-slide' },
    { label: many ? 'Delete slides' : 'Delete slide', action: () => A.deleteSlides(), testId: 'ctx-delete-slide' },
    { label: ed.slide.hidden ? 'Unskip slide' : 'Skip slide', action: () => A.toggleHidden(), testId: 'ctx-skip-slide' },
    sep,
    { label: 'Cut', action: () => { ed.focusArea = 'slides'; A.cut(); } },
    { label: 'Copy', action: () => { ed.focusArea = 'slides'; A.copy(); } },
    { label: 'Paste', action: () => A.paste() },
    sep,
    { label: 'Move up', action: () => A.moveSelectedSlides(-1) },
    { label: 'Move down', action: () => A.moveSelectedSlides(1) },
    { label: 'Apply layout', submenu: layoutItems() },
    { label: 'Transition', action: () => { ed.ui.panel = true; ed.panelTab = 'animate'; } },
  ];
}

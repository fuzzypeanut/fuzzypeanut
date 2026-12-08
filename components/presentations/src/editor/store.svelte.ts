/**
 * Editor state: the current document plus view state (selection, zoom, panels).
 * All document changes go through `exec`, which runs an editing command,
 * records it for undo and notifies persistence/collaboration.
 */
import { applyPatches, type Patch } from 'immer';
import type { ContainerRef, Paragraph, Presentation, RunStyle, ShapeKind, Slide, SlideElement, TextBody } from '../model/types';
import { createPresentation } from '../model/defaults';
import { History, execute } from '../model/history';
import { containerElements, expandGroups, findElement, setGeometry, setText, setTextBodyProps, type Recipe } from '../model/commands';
import { applyRunStyle, commonStyle, domToTextPos, isCollapsed, orderRange, textBodyToHtml, textPosToDom, wordRange, type TextRange } from '../model/text';
import type { EditingState } from '../render/types';
import { computeFitScale, measureTextHeight } from './measure';
import { trackCommand } from './perf';

export type Tool =
  | { kind: 'select' }
  | { kind: 'text' }
  | { kind: 'shape'; shape: ShapeKind }
  | { kind: 'line'; arrow: boolean }
  | { kind: 'connector'; elbow: boolean };

export interface MenuItem {
  label?: string;
  shortcut?: string;
  action?: () => void;
  disabled?: boolean;
  checked?: boolean;
  separator?: boolean;
  submenu?: MenuItem[];
  testId?: string;
}

export interface Toast { id: number; text: string; kind: 'info' | 'error' }

export type DialogKind =
  | 'pageSetup' | 'link' | 'shortcuts' | 'versions' | 'open' | 'report' | 'theme' | 'perf' | 'about' | 'chartData' | 'rename' | 'background' | 'image-url';

export interface UiPrefs {
  grid: boolean;
  snapGrid: boolean;
  smartGuides: boolean;
  rulers: boolean;
  guides: boolean;
  notes: boolean;
  panel: boolean;
  appTheme: 'light' | 'dark' | 'system';
  gridSize: number;
  notesHeight: number;
}

const PREFS_KEY = 'fp-ui-prefs';

function loadPrefs(): UiPrefs {
  const d: UiPrefs = { grid: false, snapGrid: false, smartGuides: true, rulers: true, guides: true, notes: true, panel: false, appTheme: 'light', gridSize: 20, notesHeight: 110 };
  try {
    return { ...d, ...JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') };
  } catch {
    return d;
  }
}

class EditorState {
  doc = $state.raw<Presentation>(createPresentation());
  history = new History();
  /** Bumped whenever history changes, so undo/redo buttons update. */
  version = $state(0);

  currentSlideId = $state('');
  selectedSlideIds = $state<string[]>([]);
  selection = $state<string[]>([]);
  mode = $state<'slides' | 'master'>('slides');
  masterTarget = $state<ContainerRef | null>(null);
  editing = $state<EditingState | null>(null);
  cropping = $state<string | null>(null);
  tool = $state<Tool>({ kind: 'select' });
  /** null = fit to window */
  zoom = $state<number | null>(null);
  effectiveZoom = $state(1);
  ui = $state<UiPrefs>(loadPrefs());
  panelTab = $state<'format' | 'slide' | 'animate'>('format');
  dialog = $state<{ kind: DialogKind; data?: any } | null>(null);
  menu = $state<{ x: number; y: number; items: MenuItem[] } | null>(null);
  toasts = $state<Toast[]>([]);
  presenting = $state<{ mode: 'show' | 'presenter'; index: number } | null>(null);
  preview = $state<{ slideId: string; kind: 'transition' | 'animation'; key: number } | null>(null);
  focusArea: 'canvas' | 'slides' | 'notes' | 'other' = 'canvas';
  readOnly = $state(false);
  saveState = $state<'saved' | 'saving' | 'unsaved' | 'error'>('saved');
  /** Caret/selection inside the text being edited (model coordinates). */
  textRange = $state<TextRange | null>(null);

  textRoot: HTMLElement | null = null;
  private listeners: ((patches: Patch[], doc: Presentation) => void)[] = [];
  private toastId = 0;

  /* ----------------------------------------------------------- getters */

  get slide(): Slide {
    return this.doc.slides.find((s) => s.id === this.currentSlideId) ?? this.doc.slides[0];
  }
  get slideIndex(): number {
    return Math.max(0, this.doc.slides.findIndex((s) => s.id === this.currentSlideId));
  }
  get ref(): ContainerRef {
    if (this.mode === 'master' && this.masterTarget) return this.masterTarget;
    return { kind: 'slide', id: this.slide.id };
  }
  get elements(): SlideElement[] {
    try {
      return containerElements(this.doc, this.ref);
    } catch {
      return [];
    }
  }
  get selected(): SlideElement[] {
    const els = this.elements;
    return els.filter((e) => this.selection.includes(e.id));
  }
  get editingElement(): SlideElement | undefined {
    return this.editing ? this.elements.find((e) => e.id === this.editing!.id) : undefined;
  }

  /** Body being edited, or null. */
  get editingBody(): TextBody | null {
    const e = this.editingElement;
    if (!e) return null;
    if (e.type === 'shape') return e.text;
    if (e.type === 'table' && this.editing?.cell) return e.rows[this.editing.cell[0]]?.cells[this.editing.cell[1]]?.text ?? null;
    return null;
  }

  /** Text style shown in the toolbar. */
  get textStyle(): RunStyle {
    const body = this.editingBody;
    if (body) return commonStyle(body, this.textRange);
    const bodies: TextBody[] = [];
    for (const e of this.selected) {
      if (e.type === 'shape') bodies.push(e.text);
      if (e.type === 'table') e.rows.forEach((r) => r.cells.forEach((c) => bodies.push(c.text)));
    }
    if (!bodies.length) return {};
    const styles = bodies.map((b) => commonStyle(b, null));
    const out: any = {};
    for (const k of Object.keys(styles[0]) as (keyof RunStyle)[]) {
      if (styles.every((s) => s[k] === styles[0][k])) out[k] = styles[0][k];
    }
    return out;
  }

  get paragraph(): Paragraph | null {
    const body = this.editingBody;
    if (body) return body.paragraphs[this.textRange ? orderRange(this.textRange).start.p : 0] ?? null;
    for (const e of this.selected) {
      if (e.type === 'shape') return e.text.paragraphs[0];
      if (e.type === 'table') return e.rows[0]?.cells[0]?.text.paragraphs[0] ?? null;
    }
    return null;
  }

  /* -------------------------------------------------------- execution */

  onChange(fn: (patches: Patch[], doc: Presentation) => void) {
    this.listeners.push(fn);
    return () => (this.listeners = this.listeners.filter((l) => l !== fn));
  }

  exec(label: string, recipe: Recipe, opts: { coalesce?: string } = {}): boolean {
    if (this.readOnly) {
      this.toast('This presentation is view-only.', 'error');
      return false;
    }
    const t0 = performance.now();
    let r;
    try {
      r = execute(this.doc, recipe);
    } catch (err) {
      console.error(err);
      this.toast(`Could not ${label.toLowerCase()}: ${(err as Error).message}`, 'error');
      return false;
    }
    if (!r.patches.length) return false;
    this.doc = r.doc;
    this.history.record(label, r, opts.coalesce);
    this.version++;
    trackCommand(label, t0);
    this.emit(r.patches);
    return true;
  }

  private emit(patches: Patch[]) {
    for (const l of this.listeners) l(patches, this.doc);
  }

  /** Apply a change from another participant; local history cannot rebase over it, so it is cleared. */
  applyRemote(patches: Patch[]) {
    try {
      this.doc = applyPatches(this.doc, patches);
      this.history.clear();
      this.version++;
      this.fixSelection();
    } catch (err) {
      console.error('Remote change could not be applied', err);
    }
  }

  receive(doc: Presentation) {
    this.endEdit(false);
    this.history.preserveUnchanged(this.doc, doc);
    this.doc = doc;
    this.version++;
    this.fixSelection();
  }

  undo() {
    if (this.readOnly) return;
    if (this.editing) this.flushText();
    this.history.seal();
    const r = this.history.undo(this.doc);
    if (!r) return;
    this.doc = r.doc;
    this.version++;
    this.afterHistory(r.entry.inverse);
  }

  redo() {
    if (this.readOnly) return;
    const r = this.history.redo(this.doc);
    if (!r) return;
    this.doc = r.doc;
    this.version++;
    this.afterHistory(r.entry.patches);
  }

  private afterHistory(patches: Patch[]) {
    // Follow the change to the slide it touched.
    const p = patches.find((x) => x.path[0] === 'slides' && typeof x.path[1] === 'number');
    if (p && this.mode === 'slides') {
      const s = this.doc.slides[p.path[1] as number];
      if (s && s.id !== this.currentSlideId) this.goToSlide(s.id);
    }
    this.fixSelection();
    if (this.editing && this.textRoot) {
      const body = this.editingBody;
      if (body) this.rerenderText(body, null);
      else this.endEdit(false);
    }
    this.emit(patches);
  }

  fixSelection() {
    if (!this.doc.slides.some((s) => s.id === this.currentSlideId)) this.currentSlideId = this.doc.slides[Math.min(this.slideIndex, this.doc.slides.length - 1)]?.id ?? this.doc.slides[0].id;
    this.selectedSlideIds = this.selectedSlideIds.filter((id) => this.doc.slides.some((s) => s.id === id));
    if (!this.selectedSlideIds.length) this.selectedSlideIds = [this.currentSlideId];
    const ids = new Set(this.elements.map((e) => e.id));
    if (this.selection.some((id) => !ids.has(id))) this.selection = this.selection.filter((id) => ids.has(id));
    if (this.editing && !ids.has(this.editing.id)) this.endEdit(false);
  }

  /** Replace the whole document (open, new, import). Clears undo history. */
  replaceDoc(doc: Presentation) {
    this.endEdit(false);
    this.doc = doc;
    this.history.clear();
    this.version++;
    this.mode = 'slides';
    this.masterTarget = null;
    this.currentSlideId = doc.slides[0]?.id ?? '';
    this.selectedSlideIds = [this.currentSlideId];
    this.selection = [];
    this.emit([{ op: 'replace', path: [], value: doc }]);
  }

  /* ------------------------------------------------------- navigation */

  goToSlide(id: string, extend: 'none' | 'toggle' | 'range' = 'none') {
    this.endEdit();
    this.cropping = null;
    if (extend === 'toggle') {
      this.selectedSlideIds = this.selectedSlideIds.includes(id) && this.selectedSlideIds.length > 1 ? this.selectedSlideIds.filter((x) => x !== id) : [...this.selectedSlideIds, id];
    } else if (extend === 'range') {
      const a = this.slideIndex;
      const b = this.doc.slides.findIndex((s) => s.id === id);
      const [lo, hi] = [Math.min(a, b), Math.max(a, b)];
      this.selectedSlideIds = this.doc.slides.slice(lo, hi + 1).map((s) => s.id);
    } else this.selectedSlideIds = [id];
    if (this.currentSlideId !== id) this.selection = [];
    this.currentSlideId = id;
  }

  /* -------------------------------------------------------- selection */

  select(ids: string[], mode: 'replace' | 'toggle' | 'add' = 'replace') {
    const expanded = expandGroups(this.elements, ids);
    if (mode === 'replace') this.selection = expanded;
    else if (mode === 'add') this.selection = [...new Set([...this.selection, ...expanded])];
    else {
      const all = expanded.every((id) => this.selection.includes(id));
      this.selection = all ? this.selection.filter((id) => !expanded.includes(id)) : [...new Set([...this.selection, ...expanded])];
    }
    if (this.editing && !this.selection.includes(this.editing.id)) this.endEdit();
    if (this.cropping && !this.selection.includes(this.cropping)) this.cropping = null;
  }

  /* ----------------------------------------------------- text editing */

  beginEdit(id: string, cell: [number, number] | null = null, selectAll = false) {
    if (this.readOnly) return;
    const el = this.elements.find((e) => e.id === id);
    if (!el || (el.type !== 'shape' && el.type !== 'table') || el.locked) return;
    if (el.type === 'table' && !cell) cell = [0, 0];
    if (this.editing) this.endEdit();
    this.history.seal();
    this.selection = [id];
    this.textRange = null;
    this.editing = { id, cell, selectAll };
  }

  onTextReady = (root: HTMLElement) => {
    this.textRoot = root;
    this.updateTextRange();
  };

  /** Called on every input event inside the contenteditable. */
  onTextInput = (paragraphs: Paragraph[]) => {
    const body = this.editingBody;
    const ed = this.editing;
    if (!body || !ed) return;
    const next: TextBody = { ...body, paragraphs };
    this.exec('Edit text', setText(this.ref, ed.id, next, ed.cell ?? undefined), { coalesce: `text:${ed.id}:${ed.cell ?? ''}` });
    this.autoSize(ed.id, ed.cell ?? null, `text:${ed.id}:${ed.cell ?? ''}`);
    this.updateTextRange();
  };

  /** Grow 'resize' text boxes and table rows to fit their text. */
  autoSize(id: string, cell: [number, number] | null, coalesce?: string) {
    const el = this.elements.find((e) => e.id === id);
    if (!el) return;
    if (el.type === 'shape' && el.text.autofit === 'resize') {
      const h = Math.ceil(measureTextHeight(el.text, this.doc.theme, el.w));
      if (Math.abs(h - el.h) > 0.5) this.exec('Resize to fit text', setGeometry(this.ref, { [id]: { h } }), { coalesce });
    }
    if (el.type === 'table') {
      const rows = cell ? [cell[0]] : el.rows.map((_, i) => i);
      const tw = el.colWidths.reduce((a, b) => a + b, 0) || 1;
      const heights = el.rows.map((r) => r.h);
      let changed = false;
      for (const ri of rows) {
        const row = el.rows[ri];
        const need = Math.max(24, ...row.cells.map((c, ci) => Math.ceil(measureTextHeight(c.text, this.doc.theme, (el.colWidths[ci] / tw) * el.w))));
        if (need > row.h + 0.5 || (need < row.h - 0.5 && row.h > 24)) {
          heights[ri] = Math.max(need, 24);
          changed = true;
        }
      }
      if (changed) {
        this.exec('Resize table row', (d) => {
          const t = findElement(d, this.ref, id);
          if (t?.type !== 'table') return;
          t.rows.forEach((r, i) => (r.h = heights[i]));
          t.h = heights.reduce((a, b) => a + b, 0);
        }, { coalesce });
      }
    }
  }

  /** Compute 'shrink' autofit scale for a shape. */
  refit(id: string, coalesce?: string) {
    const el = this.elements.find((e) => e.id === id);
    if (!el || el.type !== 'shape') return;
    if (el.text.autofit !== 'shrink') {
      if ((el.text.fitScale ?? 1) !== 1) this.exec('Fit text', setTextBodyProps(this.ref, [id], { fitScale: 1 }), { coalesce });
      return;
    }
    const s = computeFitScale(el.text, this.doc.theme, el.w, el.h);
    if (Math.abs(s - (el.text.fitScale ?? 1)) > 0.004) this.exec('Fit text', setTextBodyProps(this.ref, [id], { fitScale: s }), { coalesce });
  }

  /** Make sure the latest DOM content is in the model. */
  flushText() {
    if (!this.textRoot || !this.editing) return;
  }

  endEdit(refit = true) {
    const ed = this.editing;
    if (!ed) return;
    this.editing = null;
    this.textRoot = null;
    this.textRange = null;
    this.history.seal();
    if (refit) {
      queueMicrotask(() => {
        this.refit(ed.id);
        this.autoSize(ed.id, ed.cell ?? null);
        this.history.seal();
      });
    }
  }

  updateTextRange() {
    if (!this.textRoot) return;
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || !this.textRoot.contains(sel.anchorNode)) return;
    const a = domToTextPos(this.textRoot, sel.anchorNode!, sel.anchorOffset);
    const f = domToTextPos(this.textRoot, sel.focusNode!, sel.focusOffset);
    if (a && f) this.textRange = { start: a, end: f };
  }

  rerenderText(body: TextBody, range: TextRange | null) {
    const root = this.textRoot;
    if (!root) return;
    root.innerHTML = textBodyToHtml(body, { theme: this.doc.theme });
    const sel = window.getSelection();
    if (!sel) return;
    const r = document.createRange();
    if (range) {
      const o = orderRange(range);
      const s = textPosToDom(root, o.start);
      const e = textPosToDom(root, o.end);
      r.setStart(s.node, s.offset);
      r.setEnd(e.node, e.offset);
    } else {
      r.selectNodeContents(root);
      r.collapse(false);
    }
    sel.removeAllRanges();
    sel.addRange(r);
    root.focus({ preventScroll: true });
    this.updateTextRange();
  }

  /** Apply a run style to the edited selection (or to the selected objects). Returns true if handled. */
  applyRunStyleToEditing(patch: { [K in keyof RunStyle]?: RunStyle[K] | null }): boolean {
    const body = this.editingBody;
    const ed = this.editing;
    if (!body || !ed || !this.textRoot) return false;
    this.updateTextRange();
    let range = this.textRange ? orderRange(this.textRange) : null;
    if (range && isCollapsed(range)) {
      const w = wordRange(body, range.start);
      if (w) range = w;
      else {
        const simple = Object.keys(patch).length === 1 && ['bold', 'italic', 'underline', 'strike'].includes(Object.keys(patch)[0]);
        if (simple) document.execCommand(Object.keys(patch)[0] === 'strike' ? 'strikeThrough' : Object.keys(patch)[0], false);
        return true;
      }
    }
    const caret = this.textRange;
    const next = applyRunStyle(body, range, patch);
    this.exec('Format text', setText(this.ref, ed.id, next, ed.cell ?? undefined));
    this.history.seal();
    this.rerenderText(next, caret);
    this.autoSize(ed.id, ed.cell ?? null);
    return true;
  }

  /* ------------------------------------------------------------- misc */

  toast(text: string, kind: Toast['kind'] = 'info') {
    const id = ++this.toastId;
    this.toasts = [...this.toasts, { id, text, kind }];
    setTimeout(() => (this.toasts = this.toasts.filter((t) => t.id !== id)), kind === 'error' ? 6000 : 3000);
  }

  savePrefs() {
    localStorage.setItem(PREFS_KEY, JSON.stringify(this.ui));
  }

  openMenu(x: number, y: number, items: MenuItem[]) {
    this.menu = { x, y, items };
  }
}

export const ed = new EditorState();
declare const __FP_PRESENTATIONS_HOSTED__: boolean;
if (typeof __FP_PRESENTATIONS_HOSTED__ === 'undefined') (globalThis as any).__fpEditor = ed;

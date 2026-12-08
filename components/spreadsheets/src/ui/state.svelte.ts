import {sameContent} from '../native/delta';
// Application controller: owns the workbook, selection, editing state and all
// user-facing actions. Svelte components read its reactive fields and call its methods.
import { Workbook, newId, type ChangeEvent } from '../model/workbook';
import { Sheet } from '../model/sheet';
import type { Cell, CellStyle, Chart, ChartType, Op, SheetJSON, WorkbookJSON, CondFormat, Validation, NamedRange, Border } from '../model/types';
import { normRect, rectName, MAX_ROWS, type Rect } from '../engine/types';
import { formulaRefs } from '../engine/parser';
import {
  inputOps, clearOps, styleOps, borderOps, mergeOps, copyData, pasteOps, pasteTextOps, parseTSV, parseHTMLTable, fillOps, sortOps,
  fillInputOps, adjustDecimals, removeDuplicatesOps, selectionStats, findAll, replaceOps, forEachExisting,
  type ClipData, type ClearWhat, type BorderMode, type PasteMode, type SortKey, type FindOptions, type FindMatch,
} from '../model/commands';
import { isValid, validationAt, listItems, describeRule } from '../model/rules';
import { parseRangeRef, validName, rangeText } from '../model/a1';
import { measureCell, measureWrappedHeight } from '../render/renderer';
import type { Selection } from '../render/renderer';
import type { Services, FidelityReport, Revision, Presence, CollabSession, AccessLevel } from '../services/types';
import { EXAMPLES } from '../examples/examples';

export type PanelKind = null | 'cf' | 'validation' | 'chart' | 'comments' | 'history' | 'names';

export type DialogState =
  | null
  | { kind: 'find'; replace: boolean }
  | { kind: 'sort' }
  | { kind: 'open' }
  | { kind: 'examples' }
  | { kind: 'import'; file: File }
  | { kind: 'report'; title: string; report: FidelityReport; proceed?: () => Promise<void> }
  | { kind: 'shortcuts' }
  | { kind: 'functions' }
  | { kind: 'about' }
  | { kind: 'note'; row: number; col: number; text: string }
  | { kind: 'prompt'; title: string; label: string; value: string; ok: (v: string) => string | void }
  | { kind: 'confirm'; title: string; message: string; okLabel: string; ok: () => void }
  | { kind: 'message'; title: string; message: string };

export interface EditorState {
  sheetId: string;
  row: number;
  col: number;
  text: string;
  caret: number;
  origin: 'cell' | 'bar';
  /** Text range of a reference inserted by pointing; the next pointer action replaces it. */
  point: { start: number; end: number } | null;
  /** True when editing started by typing (arrow keys commit). */
  quick: boolean;
}

export interface MenuItem {
  label?: string;
  shortcut?: string;
  action?: () => void;
  disabled?: boolean;
  checked?: boolean;
  submenu?: MenuItem[];
  separator?: boolean;
}
export interface Menu {
  x: number;
  y: number;
  items: MenuItem[];
}

export const REF_COLORS = ['#1a73e8', '#d93025', '#7e3794', '#188038', '#e8710a', '#12b5cb', '#c5221f', '#9334e6'];

const AUTOSAVE_MS = 800;
type Sel = Selection & { focus: { row: number; col: number } };
const ORIGIN: Sel = { ranges: [{ r1: 0, c1: 0, r2: 0, c2: 0 }], active: { row: 0, col: 0 }, focus: { row: 0, col: 0 } };

export class App {
  wb: Workbook = $state.raw(Workbook.blank());
  version = $state(0);
  sheetId = $state('');
  sel: Sel = $state(structuredClone(ORIGIN));
  editor = $state<EditorState | null>(null);
  zoom = $state(1);
  theme = $state<'light' | 'dark'>('light');
  showGridlines = $state(true);
  showFormulas = $state(false);
  showFormulaBar = $state(true);
  panel = $state<PanelKind>(null);
  dialog = $state<DialogState>(null);
  menu = $state<Menu | null>(null);
  toast = $state<{ text: string; kind?: 'error' | 'info' } | null>(null);
  copyRect = $state<Rect | null>(null);
  findMatch = $state<FindMatch | null>(null);
  saving = $state<'saved' | 'saving' | 'unsaved' | 'error'>('saved');
  access = $state<AccessLevel>('owner');
  selectedChart = $state<string | null>(null);
  scrollTick = $state(0);
  peers = $state<Presence[]>([]);
  filterMenu = $state<{ col: number; x: number; y: number } | null>(null);
  dropdown = $state<{ row: number; col: number; items: string[]; x: number; y: number } | null>(null);
  commentDraft = $state<{ row: number; col: number; anchor: Rect } | null>(null);
  docId = $state('');
  clip: ClipData | null = null;
  /** Set by the grid: moves keyboard focus back to the sheet. */
  focusGrid: () => void = () => {};
  services: Services;
  private localDraft: ReturnType<NonNullable<Services['localDraft']>> | undefined;
  recoveredDraft=$state.raw<{revision:number;content:WorkbookJSON;discard():Promise<void>}>();
  draftNotice=$state('');
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private collab: CollabSession | null = null;
  private unsub: (() => void) | null = null;
  private userName = 'You';
  private sessionRevision = false;
  private saveJob: Promise<void> | null = null;
  private editGeneration = 0;

  constructor(services: Services) {
    this.services = services;
    this.theme = services.native ? 'light' : loadTheme();
    this.attach(this.wb);
    this.sheetId = this.wb.sheets[0].id;
    services.identity.currentUser().then((u) => (this.userName = u.name));
  }

  // ------------------------------------------------------------ basics

  get sheet(): Sheet {
    void this.version;
    return this.wb.hasSheet(this.sheetId) ? this.wb.sheet(this.sheetId) : this.wb.sheets[0];
  }
  get readOnly(): boolean {
    return this.access === 'viewer' || this.access === 'commenter';
  }
  get primary(): Rect {
    return this.sel.ranges[this.sel.ranges.length - 1];
  }

  private attach(wb: Workbook) {
    this.unsub?.();
    this.unsub = wb.onChange((e: ChangeEvent) => {
      this.version++;
      if (e.local && e.ops.length) {
        this.collab?.send(e.ops);
        this.scheduleSave();
      }
    });
  }

  notify(text: string, kind: 'error' | 'info' = 'info') {
    this.toast = { text, kind };
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => (this.toast = null), 4000);
  }

  guard(): boolean {
    if (this.readOnly) {
      this.notify('You have view-only access to this spreadsheet.', 'error');
      return false;
    }
    return true;
  }

  /** Apply ops as one undoable step, remembering the selection for undo. */
  apply(ops: Op[], label: string): boolean {
    if (!ops.length) return false;
    if (!this.guard()) return false;
    this.wb.apply(ops, label, { sheetId: this.sheetId, sel: $state.snapshot(this.sel) });
    return true;
  }

  undo() {
    if (this.editor || !this.guard()) return;
    const t = this.wb.undo();
    if (t) this.restoreUi(t.ui);
  }
  redo() {
    if (this.editor || !this.guard()) return;
    const t = this.wb.redo();
    if (t) this.restoreUi(t.ui);
  }
  private restoreUi(ui: unknown) {
    const u = ui as { sheetId: string; sel: Sel } | undefined;
    if (u && this.wb.hasSheet(u.sheetId)) {
      this.sheetId = u.sheetId;
      this.sel = JSON.parse(JSON.stringify(u.sel));
      this.scrollTick++;
    } else if (!this.wb.hasSheet(this.sheetId)) this.sheetId = this.wb.sheets[0].id;
  }

  // ------------------------------------------------------------ documents

  async openDocument(id: string, fallback?: WorkbookJSON) {
    const stored = await this.services.persistence.load(id);
    const doc = stored ?? fallback ?? null;
    this.docId = id;
    this.collab?.leave();
    this.access = await this.services.sharing?.access(id) ?? 'owner';
    const wb = doc ? Workbook.fromJSON(doc) : Workbook.blank();
    this.setWorkbook(wb);
    if (!stored) await this.services.persistence.save(id, wb.toJSON());
    const user = await this.services.identity.currentUser();
    this.collab = this.services.collaboration?.join(id, user, {
      onOps: (ops) => {
        try {
          if (this.services.native) this.wb.applyCollaborativeCells(ops);
          else this.wb.applyRemote(ops);
          if (!this.wb.hasSheet(this.sheetId)) this.sheetId = this.wb.sheets[0].id;
        } catch (e) {
          console.error(e);
          this.notify('A collaborator change could not be applied; reload to resync.', 'error');
        }
      },
      onPresence: (all) => (this.peers = all),
      canReceive: ()=>this.saving==='saved' && !this.editor,
      onAccess: (role)=>{
        if (role) {
          this.access=role;
          if (this.readOnly) {this.localDraft=undefined;this.recoveredDraft=undefined;}
          return;
        }
        this.docId='';
        this.localDraft=undefined;
        this.recoveredDraft=undefined;
        this.peers=[];
        this.editor=null;
        this.panel=null;
        this.setWorkbook(Workbook.blank());
        this.notify('Your workbook access changed.', 'error');
      },
      onSnapshot: snapshot=>this.setWorkbook(Workbook.fromJSON(snapshot)),
      rebaseCells: (ops,base)=>{
        if (this.editor) return false;
        const sheets=new Map(base.sheets.map(sheet=>[sheet.id,new Map(sheet.cells.map(([r,c,cell])=>[r*16384+c,cell]))]));
        for (const op of ops) {
          if (!this.wb.hasSheet(op.s) ||
              !sameContent(this.wb.sheet(op.s).get(op.r,op.c),sheets.get(op.s)?.get(op.r*16384+op.c))) {
            return false;
          }
        }
        this.wb.applyCollaborativeCells(ops);
        return true;
      },
    }) ?? null;
    this.localDraft=this.readOnly ? undefined : this.services.localDraft?.(id,()=>{
      this.draftNotice='Local draft recovery is unavailable. Download a recovery copy if the workbook cannot save.';
    });
    if (this.localDraft) {
      const journal=this.localDraft;
      void journal.recovery().then(draft=>{
        if (this.docId===id && this.localDraft===journal && !this.readOnly) this.recoveredDraft=draft;
      }).catch(()=>{
        if (this.docId===id && this.localDraft===journal) this.draftNotice='Local draft recovery is unavailable.';
      });
    }
    this.sessionRevision = false;
    if (!this.services.native) setDocHash(id);
  }

  setWorkbook(wb: Workbook) {
    this.editor = null;
    this.wb = wb;
    this.attach(wb);
    this.sheetId = wb.sheets[0].id;
    this.sel = structuredClone(ORIGIN);
    this.copyRect = null;
    this.clip = null;
    this.selectedChart = null;
    this.panel = null;
    this.version++;
    this.saving = 'saved';
    if (!this.services.native) setTitle(wb.title);
  }

  async newDocument(doc?: WorkbookJSON) {
    await this.flushSave();
    if (this.services.createWorkbook) {
      if (this.saving !== 'saved') return;
      await this.services.createWorkbook(doc ?? Workbook.blank().toJSON());
      return;
    }
    const id = newId('d');
    if (doc) await this.services.persistence.save(id, doc);
    await this.openDocument(id, doc);
  }

  publishSelection(sheetId:string,range:Rect) {
    this.collab?.updatePresence({sheetId,row:range.r1,col:range.c1,range});
  }

  private scheduleSave() {
    this.editGeneration++;
    this.saving = 'unsaved';
    this.localDraft?.remember(()=>this.wb.toJSON());
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flushSave(), AUTOSAVE_MS);
  }

  async flushSave() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (this.saveJob) return this.saveJob;
    if (!this.docId || this.saving === 'saved') return;
    this.saveJob = this.writePending();
    try { await this.saveJob; } finally { this.saveJob = null; }
  }

  private async writePending() {
    try {
      const docId = this.docId;
      do {
        const generation = this.editGeneration;
        this.saving = 'saving';
        const json = this.wb.toJSON();
        await this.services.persistence.save(docId, json);
        if (!this.services.native && !this.sessionRevision) {
          this.sessionRevision = true;
          await this.services.revisions.create(docId, json, 'Edited', this.userName);
        }
        if (generation === this.editGeneration) break;
      } while (this.docId === docId);
      this.saving = 'saved';
      this.localDraft?.confirmed();
      if (!this.services.native) setTitle(this.wb.title);
    } catch (error) {
      this.saving = 'error';
      if (this.services.native) this.notify(error instanceof Error ? error.message : 'Could not save the workbook.', 'error');
    }
  }

  async returnToLibrary() {
    if (!this.services.returnToLibrary) return;
    if (this.editor) this.commitEdit('none');
    await this.flushSave();
    if (this.saving === 'saved') this.services.returnToLibrary();
  }

  async discardDraft() {
    await this.recoveredDraft?.discard();
    this.recoveredDraft=undefined;
  }

  async recoverDraft() {
    const draft=this.recoveredDraft;
    if (!draft || !this.guard()) return;
    if (draft.revision!==this.localDraft?.revision() || this.saving!=='saved') {
      this.draftNotice='The workbook changed after this draft. Download the draft to recover its edits without replacing the current version.';
      return;
    }
    this.setWorkbook(Workbook.fromJSON(draft.content));
    this.scheduleSave();
    await this.flushSave();
    if (this.saving==='saved') await this.discardDraft();
  }

  downloadDraft() {
    if (!this.recoveredDraft || this.readOnly) return;
    downloadBlob(new Blob([JSON.stringify(this.recoveredDraft.content)],{type:'application/json'}),'workbook-draft.fpsheet.json');
  }

  downloadRecoveryCopy() {
    downloadBlob(new Blob([JSON.stringify(this.wb.toJSON())], {type:'application/json'}),'workbook-recovery.fpsheet.json');
  }

  dispose() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.collab?.leave();
    this.unsub?.();
  }

  async saveRevision(label: string): Promise<Revision> {
    await this.flushSave();
    return this.services.revisions.create(this.docId, this.wb.toJSON(), label || 'Named version', this.userName);
  }

  async restoreRevision(rev: Revision) {
    if (this.services.revisions.restore) {
      if (this.access !== 'owner') return this.notify('Only the workbook owner can restore a version.', 'error');
      await this.flushSave();
      if (this.saving !== 'saved') return;
      try {
        const restored = await this.services.revisions.restore(this.docId, rev.id);
        this.setWorkbook(Workbook.fromJSON(restored));
        this.notify('Version restored as a new revision');
      } catch {
        this.notify('Could not restore that version. The workbook may have changed.', 'error');
      }
      return;
    }
    const doc = await this.services.revisions.get(this.docId, rev.id);
    if (!doc) return this.notify('That version could not be loaded.', 'error');
    await this.saveRevision('Before restoring ' + new Date(rev.createdAt).toLocaleString());
    this.setWorkbook(Workbook.fromJSON(doc));
    this.saving = 'unsaved';
    await this.flushSave();
    this.notify('Version restored');
  }

  rename(title: string) {
    const t = title.trim() || 'Untitled spreadsheet';
    if (t !== this.wb.title && this.apply([{ t: 'title', title: t }], 'Rename spreadsheet') && !this.services.native) setTitle(t);
  }

  async openExample(id: string) {
    const ex = EXAMPLES.find((e) => e.id === id);
    if (!ex) return;
    this.dialog = null;
    await this.newDocument(ex.build());
  }

  async importFile(file: File, mode: 'new' | 'insert') {
    try {
      const res = await this.services.files.importFile(file);
      if (mode === 'new' && this.services.native && (res.report.lost.length || res.report.notes.length)) {
        this.dialog = {kind:'report',title:`Import "${file.name}"`,report:res.report,proceed:async()=>{
          try { await this.newDocument(res.doc); }
          catch (error) { this.dialog={kind:'message',title:'Import failed',message:(error as Error).message}; }
        }};
        return;
      }
      if (mode === 'new') await this.newDocument(res.doc);
      else {
        if (!this.guard()) return;
        const ops: Op[] = [];
        let index = this.wb.sheets.length;
        const names = new Set(this.wb.sheets.map((s) => s.name.toLowerCase()));
        if (res.doc.sheets.some(sheet=>names.has(sheet.name.toLowerCase())) ||
            res.doc.names.some(name=>this.wb.names.has(name.name.toUpperCase()))) {
          throw new Error('A sheet or range name already exists in this workbook. Open the file as a new workbook to preserve its references.');
        }
        const idMap = new Map<string, string>();
        for (const s of res.doc.sheets) {
          const name = s.name;
          const id = newId('s');
          idMap.set(s.id, id);
          ops.push({ t: 'addSheet', sheet: { ...s, id, name }, index: index++ });
        }
        for (const n of res.doc.names)
          if (!this.wb.names.has(n.name.toUpperCase())) ops.push({ t: 'name', name: n.name, def: { ...n, sheetId: idMap.get(n.sheetId) ?? n.sheetId } });
        this.apply(ops, 'Import sheets');
        const first = idMap.get(res.doc.sheets[0]?.id ?? '');
        if (first) this.switchSheet(first);
      }
      if (res.report.lost.length || res.report.notes.length) this.dialog = { kind: 'report', title: `Imported "${file.name}"`, report: res.report };
      else this.notify(`Imported ${file.name}`);
    } catch (e) {
      console.error(e);
      this.dialog = { kind: 'message', title: 'Import failed', message: (e as Error).message || 'The file could not be read.' };
    }
  }

  async exportAs(format: 'xlsx' | 'csv' | 'tsv' | 'json') {
    try {
      const res = await this.services.files.exportWorkbook(this.wb, format, this.sheetId);
      downloadBlob(res.blob, res.filename);
      if (res.report.lost.length || res.report.notes.length) this.dialog = { kind: 'report', title: `Downloaded ${res.filename}`, report: res.report };
    } catch (e) {
      console.error(e);
      this.dialog = { kind: 'message', title: 'Download failed', message: (e as Error).message };
    }
  }

  // ------------------------------------------------------------ selection & navigation

  selectCell(row: number, col: number, extend = false, add = false) {
    const s = this.sheet;
    row = Math.max(0, Math.min(row, s.meta.dims.rows - 1));
    col = Math.max(0, Math.min(col, s.meta.dims.cols - 1));
    if (extend) {
      const a = this.sel.active;
      const ranges = [...this.sel.ranges];
      ranges[ranges.length - 1] = normRect({ r1: a.row, c1: a.col, r2: row, c2: col });
      this.sel = { ranges, active: { ...a }, focus: { row, col } };
    } else {
      const m = s.mergeAt(row, col);
      const r = m ? { ...m } : { r1: row, c1: col, r2: row, c2: col };
      const at = m ? { row: m.r1, col: m.c1 } : { row, col };
      this.sel = { ranges: add ? [...this.sel.ranges, r] : [r], active: at, focus: { row, col } };
    }
    this.findMatch = null;
    this.scrollTick++;
  }

  selectRect(r: Rect, active?: { row: number; col: number }) {
    const n = normRect(r);
    this.sel = { ranges: [n], active: active ?? { row: n.r1, col: n.c1 }, focus: { row: n.r2, col: n.c2 } };
    this.scrollTick++;
  }

  selectAll() {
    const d = this.sheet.meta.dims;
    this.sel = { ranges: [{ r1: 0, c1: 0, r2: d.rows - 1, c2: d.cols - 1 }], active: { ...this.sel.active }, focus: { row: d.rows - 1, col: d.cols - 1 } };
  }

  selectColumns(c1: number, c2: number, add = false) {
    const d = this.sheet.meta.dims;
    const r = { r1: 0, c1: Math.min(c1, c2), r2: d.rows - 1, c2: Math.max(c1, c2) };
    this.sel = { ranges: add ? [...this.sel.ranges, r] : [r], active: { row: 0, col: c1 }, focus: { row: d.rows - 1, col: c2 } };
  }
  selectRows(r1: number, r2: number, add = false) {
    const d = this.sheet.meta.dims;
    const r = { r1: Math.min(r1, r2), c1: 0, r2: Math.max(r1, r2), c2: d.cols - 1 };
    this.sel = { ranges: add ? [...this.sel.ranges, r] : [r], active: { row: r1, col: 0 }, focus: { row: r2, col: d.cols - 1 } };
  }

  /** Arrow-key movement (merge and hidden-row aware). */
  move(dr: number, dc: number, extend = false) {
    const s = this.sheet;
    const from = extend ? this.sel.focus : this.sel.active;
    let { row, col } = from;
    const m = s.mergeAt(row, col);
    if (m && !extend) {
      if (dr > 0) row = m.r2;
      if (dc > 0) col = m.c2;
      if (dr < 0) row = m.r1;
      if (dc < 0) col = m.c1;
    }
    row += dr;
    col += dc;
    while (dr && row > 0 && row < s.meta.dims.rows - 1 && s.rows.isHidden(row)) row += dr;
    while (dc && col > 0 && col < s.meta.dims.cols - 1 && s.cols.isHidden(col)) col += dc;
    this.selectCell(row, col, extend);
  }

  /** Ctrl+arrow: jump to the edge of the data region. */
  jump(dr: number, dc: number, extend = false) {
    const s = this.sheet;
    const from = extend ? this.sel.focus : this.sel.active;
    const filled = (r: number, c: number) => {
      const v = this.wb.value(s.id, r, c);
      return v !== null && v !== '';
    };
    const maxR = s.meta.dims.rows - 1, maxC = s.meta.dims.cols - 1;
    const inside = (rr: number, cc: number) => rr >= 0 && cc >= 0 && rr <= maxR && cc <= maxC;
    let r = from.row, c = from.col;
    if (!inside(r + dr, c + dc)) return;
    const used = this.wb.engine.usedBounds(s.id);
    if (filled(r, c) && filled(r + dr, c + dc)) {
      while (inside(r + dr, c + dc) && filled(r + dr, c + dc)) {
        r += dr;
        c += dc;
      }
    } else {
      r += dr;
      c += dc;
      while (!filled(r, c)) {
        if ((dr > 0 && r >= used.rows) || (dc > 0 && c >= used.cols)) {
          if (dr > 0) r = maxR;
          if (dc > 0) c = maxC;
          break;
        }
        if (!inside(r + dr, c + dc)) break;
        r += dr;
        c += dc;
      }
    }
    this.selectCell(r, c, extend);
  }

  /** Enter/Tab movement that cycles inside a multi-cell selection. */
  advance(dr: number, dc: number) {
    const r = this.primary;
    const multi = this.sel.ranges.length === 1 && (r.r1 !== r.r2 || r.c1 !== r.c2) && !this.sheet.mergeAt(r.r1, r.c1);
    if (!multi) return this.move(dr, dc);
    let { row, col } = this.sel.active;
    if (dr) {
      row += dr;
      if (row > r.r2) { row = r.r1; col = col + 1 > r.c2 ? r.c1 : col + 1; }
      if (row < r.r1) { row = r.r2; col = col - 1 < r.c1 ? r.c2 : col - 1; }
    } else {
      col += dc;
      if (col > r.c2) { col = r.c1; row = row + 1 > r.r2 ? r.r1 : row + 1; }
      if (col < r.c1) { col = r.c2; row = row - 1 < r.r1 ? r.r2 : row - 1; }
    }
    this.sel = { ranges: [r], active: { row, col }, focus: { ...this.sel.focus } };
    this.scrollTick++;
  }

  /** Name box navigation: A1 refs, Sheet!A1 or named ranges. A new valid name defines a named range. */
  goTo(text: string): boolean {
    const t = text.trim();
    if (!t) return false;
    const named = this.wb.names.get(t.toUpperCase());
    if (named && this.wb.hasSheet(named.sheetId)) {
      this.sheetId = named.sheetId;
      this.selectRect(named.rect);
      return true;
    }
    const ref = parseRangeRef(t);
    if (ref) {
      const sid = ref.sheet ? this.wb.sheetIdByName(ref.sheet) : this.sheetId;
      if (!sid) {
        this.notify(`There is no sheet named "${ref.sheet}".`, 'error');
        return false;
      }
      this.sheetId = sid;
      const d = this.wb.sheet(sid).meta.dims;
      this.selectRect({ ...ref.rect, r2: Math.min(ref.rect.r2, d.rows - 1), c2: Math.min(ref.rect.c2, d.cols - 1) });
      return true;
    }
    if (validName(t)) {
      const problem = this.defineName(t, this.primary);
      if (problem) this.notify(problem, 'error');
      else this.notify(`Named range "${t}" created`);
      return !problem;
    }
    this.notify(`"${t}" is not a valid range or name.`, 'error');
    return false;
  }

  // ------------------------------------------------------------ editing

  startEdit(initial?: string, origin: 'cell' | 'bar' = 'cell') {
    if (!this.guard()) return;
    const { row, col } = this.sel.active;
    const rule = validationAt(this.sheet, row, col);
    if (rule?.type === 'checkbox' && initial === undefined && origin === 'cell') {
      this.toggleCheckbox(row, col);
      return;
    }
    const text = initial ?? this.wb.inputText(this.sheetId, row, col);
    this.editor = { sheetId: this.sheetId, row, col, text, caret: text.length, origin, point: null, quick: initial !== undefined };
    this.copyRect = null;
  }

  setEditText(text: string, caret: number) {
    if (this.editor) this.editor = { ...this.editor, text, caret, point: null };
  }

  cancelEdit() {
    if (!this.editor) return;
    const sid = this.editor.sheetId;
    this.editor = null;
    if (sid !== this.sheetId && this.wb.hasSheet(sid)) this.sheetId = sid;
  }

  /** Commit the editor. Returns false when validation rejected the value. */
  commitEdit(move: 'down' | 'up' | 'right' | 'left' | 'none' = 'down', fillSelection = false): boolean {
    const ed = this.editor;
    if (!ed) return true;
    let text = ed.text;
    if (text.startsWith('=')) {
      const open = (text.match(/\(/g) ?? []).length - (text.match(/\)/g) ?? []).length;
      const quotes = (text.match(/"/g) ?? []).length % 2;
      if (!quotes && open > 0 && open < 10) text += ')'.repeat(open);
    }
    const sid = ed.sheetId;
    const s = this.wb.sheet(sid);
    const rule = validationAt(s, ed.row, ed.col);
    if (rule && rule.strict && !text.startsWith('=') && text !== '') {
      const probe = inputOps(this.wb, sid, ed.row, ed.col, text)[0] as Extract<Op, { t: 'cell' }>;
      const v = probe.cell?.v ?? null;
      if (!isValid(this.wb, s, rule, ed.row, ed.col, v, typeof v === 'string' ? v : text)) {
        this.dialog = { kind: 'message', title: 'Invalid input', message: rule.help || describeRule(rule) };
        return false;
      }
    }
    this.editor = null;
    if (sid !== this.sheetId) this.sheetId = sid;
    const multi = fillSelection && this.sel.ranges.some((r) => r.r1 !== r.r2 || r.c1 !== r.c2);
    const ops = multi ? fillInputOps(this.wb, sid, this.sel.ranges, text, { row: ed.row, col: ed.col }) : inputOps(this.wb, sid, ed.row, ed.col, text);
    const unchanged = !multi && this.wb.inputText(sid, ed.row, ed.col) === text;
    if (!unchanged) this.apply([...ops, ...this.autoHeightOps(sid, ops)], 'Edit cell');
    if (move === 'down') this.advance(1, 0);
    else if (move === 'up') this.advance(-1, 0);
    else if (move === 'right') this.advance(0, 1);
    else if (move === 'left') this.advance(0, -1);
    return true;
  }

  /** Row-height ops so wrapped or multi-line text fits (rows only grow). */
  private autoHeightOps(sheetId: string, ops: Op[]): Op[] {
    if (typeof document === 'undefined') return [];
    const s = this.wb.sheet(sheetId);
    const need = new Map<number, number>();
    let ctx: CanvasRenderingContext2D | null = null;
    for (const op of ops) {
      if (op.t !== 'cell' || op.s !== sheetId || !op.cell) continue;
      const st = op.cell.s;
      const v = op.cell.v;
      if (!(st?.wrap && v !== undefined && v !== null) && !(typeof v === 'string' && v.includes('\n'))) continue;
      ctx ??= document.createElement('canvas').getContext('2d')!;
      const h = measureWrappedHeight(ctx, String(v), st, st?.wrap ? s.cols.size(op.c) : 1e6);
      need.set(op.r, Math.max(need.get(op.r) ?? 0, h));
    }
    const out: Op[] = [];
    for (const [r, h] of need) if (h > s.rows.size(r) && !s.rows.isHidden(r)) out.push({ t: 'size', s: sheetId, axis: 'row', i: r, size: Math.min(400, h) });
    return out;
  }

  /** Can a click insert a cell reference into the formula being edited? */
  canPoint(): boolean {
    const ed = this.editor;
    if (!ed || !ed.text.startsWith('=')) return false;
    if (ed.point && ed.caret === ed.point.end) return true;
    return /[=(,+\-*/^&<>:;{]$/.test(ed.text.slice(0, ed.caret).trimEnd());
  }

  insertRef(rect: Rect, sheetId: string) {
    const ed = this.editor;
    if (!ed) return;
    const ref = rangeText(rect, sheetId !== ed.sheetId ? this.wb.sheetNameById(sheetId) : undefined);
    let start = ed.caret;
    let end = ed.caret;
    if (ed.point && ed.caret === ed.point.end) {
      start = ed.point.start;
      end = ed.point.end;
    }
    const text = ed.text.slice(0, start) + ref + ed.text.slice(end);
    this.editor = { ...ed, text, caret: start + ref.length, point: { start, end: start + ref.length } };
  }

  /** References in the formula being edited (coloured highlights). */
  editorRefs(): { rect: Rect; color: string; sheetId: string }[] {
    const ed = this.editor;
    if (!ed || !ed.text.startsWith('=')) return [];
    const out: { rect: Rect; color: string; sheetId: string }[] = [];
    formulaRefs(ed.text.slice(1)).forEach((r, i) => {
      const sid = r.ref.sheet ? this.wb.sheetIdByName(r.ref.sheet) : ed.sheetId;
      if (sid) out.push({ rect: normRect({ r1: r.ref.r1, c1: r.ref.c1, r2: r.ref.r2, c2: r.ref.c2 }), color: REF_COLORS[i % REF_COLORS.length], sheetId: sid });
    });
    return out;
  }

  /** Cycle $ anchoring of the reference at the caret (F4). */
  toggleAbsolute() {
    const ed = this.editor;
    if (!ed || !ed.text.startsWith('=')) return;
    const hit = formulaRefs(ed.text.slice(1)).find((r) => ed.caret >= r.start + 1 && ed.caret <= r.end + 1);
    if (!hit) return;
    const raw = ed.text.slice(hit.start + 1, hit.end + 1);
    const cycle = (cell: string) => {
      const m = /^(\$?)([A-Za-z]+)(\$?)(\d+)$/.exec(cell);
      if (!m) return cell;
      const next = [3, 2, 0, 1][(m[1] ? 2 : 0) + (m[3] ? 1 : 0)];
      return `${next & 2 ? '$' : ''}${m[2]}${next & 1 ? '$' : ''}${m[4]}`;
    };
    const bang = raw.lastIndexOf('!');
    const repl = (bang >= 0 ? raw.slice(0, bang + 1) : '') + (bang >= 0 ? raw.slice(bang + 1) : raw).split(':').map(cycle).join(':');
    const text = ed.text.slice(0, hit.start + 1) + repl + ed.text.slice(hit.end + 1);
    this.editor = { ...ed, text, caret: hit.start + 1 + repl.length, point: null };
  }

  toggleCheckbox(row: number, col: number) {
    if (!this.guard()) return;
    const cell = this.sheet.get(row, col);
    if (cell?.f !== undefined) return;
    const v = this.wb.value(this.sheetId, row, col);
    this.apply([{ t: 'cell', s: this.sheetId, r: row, c: col, cell: { ...(cell ?? {}), v: v !== true } }], 'Toggle checkbox');
  }

  openDropdown(row: number, col: number, x: number, y: number) {
    const rule = validationAt(this.sheet, row, col);
    if (rule) this.dropdown = { row, col, items: listItems(this.wb, this.sheet, rule), x, y };
  }

  pickDropdown(item: string) {
    const d = this.dropdown;
    this.dropdown = null;
    if (d) this.apply(inputOps(this.wb, this.sheetId, d.row, d.col, item), 'Choose value');
  }

  // ------------------------------------------------------------ clearing & formatting

  clear(what: ClearWhat = 'values') {
    this.apply(clearOps(this.wb, this.sheetId, this.sel.ranges, what), what === 'formats' ? 'Clear formatting' : 'Delete');
  }

  setStyle(patch: Partial<CellStyle>, label = 'Format') {
    this.apply(styleOps(this.wb, this.sheetId, this.sel.ranges, patch), label);
  }

  toggleStyle(key: 'bold' | 'italic' | 'underline' | 'strike') {
    const { row, col } = this.sel.active;
    const cur = !!this.sheet.get(row, col)?.s?.[key];
    this.setStyle({ [key]: !cur } as Partial<CellStyle>, key[0].toUpperCase() + key.slice(1));
  }

  setWrap(wrap: boolean) {
    const ops = styleOps(this.wb, this.sheetId, this.sel.ranges, { wrap });
    this.apply([...ops, ...(wrap ? this.autoHeightOps(this.sheetId, ops) : [])], 'Text wrapping');
  }

  setFormat(fmt: string) {
    this.setStyle({ fmt }, 'Number format');
  }

  changeDecimals(delta: number) {
    const { row, col } = this.sel.active;
    this.setFormat(adjustDecimals(this.wb.formatOf(this.sheetId, row, col), delta, this.wb.value(this.sheetId, row, col)));
  }

  setBorders(mode: BorderMode, border: Border) {
    this.apply(borderOps(this.wb, this.sheetId, this.sel.ranges, mode, border), 'Borders');
  }

  merge(mode: 'all' | 'horizontal' | 'vertical' | 'unmerge') {
    let values = 0;
    for (const r of this.sel.ranges)
      forEachExisting(this.sheet, r, (_r, _c, c) => {
        if (c.v !== undefined || c.f !== undefined) values++;
      });
    const go = () => this.apply(mergeOps(this.wb, this.sheetId, this.sel.ranges, mode), mode === 'unmerge' ? 'Unmerge cells' : 'Merge cells');
    if (mode !== 'unmerge' && values > 1)
      this.dialog = { kind: 'confirm', title: 'Merge cells', message: 'Merging cells only keeps the upper-left value and discards the other values.', okLabel: 'OK', ok: go };
    else go();
  }

  // ------------------------------------------------------------ clipboard

  copy(cut = false): ClipData | null {
    if (this.sel.ranges.length > 1) {
      this.notify("This action won't work on multiple selections.", 'error');
      return null;
    }
    if (cut && !this.guard()) return null;
    this.clip = copyData(this.wb, this.sheetId, this.primary, cut);
    this.copyRect = this.clip.rect;
    return this.clip;
  }

  /** Write the current clip to the system clipboard (menu actions). */
  async copyToSystem(cut = false) {
    const clip = this.copy(cut);
    if (!clip) return;
    try {
      if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
        await navigator.clipboard.write([
          new ClipboardItem({ 'text/plain': new Blob([clip.text], { type: 'text/plain' }), 'text/html': new Blob([clip.html], { type: 'text/html' }) }),
        ]);
      } else await navigator.clipboard.writeText(clip.text);
    } catch {
      /* the internal clipboard still works */
    }
  }

  /** Paste clipboard content (text/plain + text/html) at the selection. */
  pasteData(text: string, html: string, mode: PasteMode = 'all') {
    if (!this.guard()) return;
    const target = this.primary;
    const at = { row: target.r1, col: target.c1 };
    const norm = (t: string) => t.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
    const clip = this.clip;
    if (clip && norm(text) === norm(clip.text)) {
      if (clip.cut && !this.wb.hasSheet(clip.sheetId)) return;
      const h = clip.cells.length, w = clip.cells[0]?.length ?? 1;
      if (this.apply(pasteOps(this.wb, this.sheetId, target, clip, mode), clip.cut ? 'Move' : 'Paste')) {
        const th = target.r2 - target.r1 + 1, tw = target.c2 - target.c1 + 1;
        this.selectRect({ r1: at.row, c1: at.col, r2: at.row + (th % h === 0 && th > h ? th : h) - 1, c2: at.col + (tw % w === 0 && tw > w ? tw : w) - 1 });
        if (clip.cut) {
          this.clip = null;
          this.copyRect = null;
        }
      }
      return;
    }
    let grid: { text: string; style?: CellStyle }[][] | null = null;
    if (html && /<table/i.test(html)) grid = parseHTMLTable(html);
    if (!grid) grid = parseTSV(text).map((r) => r.map((t) => ({ text: t })));
    if (!grid.length) return;
    if (this.apply(pasteTextOps(this.wb, this.sheetId, at, grid, mode), 'Paste')) {
      const w = grid.reduce((m, r) => Math.max(m, r.length), 0);
      this.selectRect({ r1: at.row, c1: at.col, r2: at.row + grid.length - 1, c2: at.col + w - 1 });
    }
    this.copyRect = null;
  }

  /** Paste from the menu: read the system clipboard when allowed, otherwise use the internal clip. */
  async pasteFromSystem(mode: PasteMode = 'all') {
    try {
      if (navigator.clipboard?.read) {
        const items = await navigator.clipboard.read();
        let text = '', html = '';
        for (const it of items) {
          if (it.types.includes('text/plain')) text = await (await it.getType('text/plain')).text();
          if (it.types.includes('text/html')) html = await (await it.getType('text/html')).text();
        }
        return this.pasteData(text, html, mode);
      }
      return this.pasteData(await navigator.clipboard.readText(), '', mode);
    } catch {
      if (this.clip) return this.pasteData(this.clip.text, '', mode);
      this.notify('The browser blocked clipboard access from the menu. Use Ctrl+V to paste.', 'error');
    }
  }

  // ------------------------------------------------------------ fill

  fill(dest: Rect) {
    const src = this.primary;
    if (dest.r1 === src.r1 && dest.r2 === src.r2 && dest.c1 === src.c1 && dest.c2 === src.c2) return;
    if (this.apply(fillOps(this.wb, this.sheetId, src, dest), 'Autofill')) this.selectRect(dest, { ...this.sel.active });
  }

  /** Ctrl+D / Ctrl+R: copy the first row/column of the selection across it. */
  fillDirection(dir: 'down' | 'right') {
    const r = this.primary;
    if (dir === 'down' && r.r1 < r.r2) this.apply(pasteOps(this.wb, this.sheetId, { ...r, r1: r.r1 + 1 }, copyData(this.wb, this.sheetId, { ...r, r2: r.r1 })), 'Fill down');
    if (dir === 'right' && r.c1 < r.c2) this.apply(pasteOps(this.wb, this.sheetId, { ...r, c1: r.c1 + 1 }, copyData(this.wb, this.sheetId, { ...r, c2: r.c1 })), 'Fill right');
  }

  /** Double-click on the fill handle: fill down alongside the adjacent data. */
  fillToData() {
    const r = this.primary;
    const s = this.sheet;
    const has = (row: number, col: number) => col >= 0 && this.wb.value(s.id, row, col) !== null;
    let end = r.r2;
    while (end + 1 < s.meta.dims.rows && (has(end + 1, r.c1 - 1) || has(end + 1, r.c2 + 1))) end++;
    if (end > r.r2) this.fill({ ...r, r2: end });
  }

  // ------------------------------------------------------------ rows & columns

  private span(axis: 'row' | 'col'): [number, number] {
    const r = this.primary;
    return axis === 'row' ? [r.r1, r.r2] : [r.c1, r.c2];
  }

  insert(axis: 'row' | 'col', where: 'before' | 'after') {
    const [a, b] = this.span(axis);
    const n = b - a + 1;
    const i = where === 'before' ? a : b + 1;
    const what = axis === 'row' ? `row${n > 1 ? 's' : ''}` : `column${n > 1 ? 's' : ''}`;
    if (this.apply([{ t: 'insert', s: this.sheetId, axis, i, n }], `Insert ${n} ${what}`)) {
      const d = this.sheet.meta.dims;
      if (axis === 'row') this.selectRect({ r1: i, r2: i + n - 1, c1: this.primary.c1, c2: Math.min(this.primary.c2, d.cols - 1) });
      else this.selectRect({ c1: i, c2: i + n - 1, r1: this.primary.r1, r2: Math.min(this.primary.r2, d.rows - 1) });
    }
  }

  remove(axis: 'row' | 'col') {
    const [a, b] = this.span(axis);
    const total = axis === 'row' ? this.sheet.meta.dims.rows : this.sheet.meta.dims.cols;
    const n = b - a + 1;
    if (n >= total) return this.notify(`A sheet must keep at least one ${axis === 'row' ? 'row' : 'column'}.`, 'error');
    const what = axis === 'row' ? `row${n > 1 ? 's' : ''}` : `column${n > 1 ? 's' : ''}`;
    if (this.apply([{ t: 'delete', s: this.sheetId, axis, i: a, n }], `Delete ${n} ${what}`)) {
      const d = this.sheet.meta.dims;
      this.selectCell(Math.min(this.sel.active.row, d.rows - 1), Math.min(this.sel.active.col, d.cols - 1));
    }
  }

  setHidden(axis: 'row' | 'col', hidden: boolean) {
    const [a, b] = this.span(axis);
    const s = this.sheet;
    const set = axis === 'row' ? s.rows.hidden : s.cols.hidden;
    if (hidden && b - a + 1 >= (axis === 'row' ? s.meta.dims.rows : s.meta.dims.cols)) return this.notify('You cannot hide every row or column.', 'error');
    const ops: Op[] = [];
    for (let i = a; i <= b; i++) if (set.has(i) !== hidden) ops.push({ t: 'hide', s: this.sheetId, axis, i, hidden });
    if (!hidden && a === b) {
      for (let i = a - 1; i >= 0 && set.has(i); i--) ops.push({ t: 'hide', s: this.sheetId, axis, i, hidden: false });
      for (let i = a + 1; set.has(i); i++) ops.push({ t: 'hide', s: this.sheetId, axis, i, hidden: false });
    }
    if (!ops.length && !hidden) this.notify('There are no hidden rows or columns in the selection.');
    this.apply(ops, hidden ? 'Hide' : 'Unhide');
  }

  unhideAt(axis: 'row' | 'col', i: number) {
    const s = this.sheet;
    const set = axis === 'row' ? s.rows.hidden : s.cols.hidden;
    const ops: Op[] = [];
    for (let k = i; set.has(k); k++) ops.push({ t: 'hide', s: this.sheetId, axis, i: k, hidden: false });
    for (let k = i - 1; k >= 0 && set.has(k); k--) ops.push({ t: 'hide', s: this.sheetId, axis, i: k, hidden: false });
    this.apply(ops, 'Unhide');
  }

  resize(axis: 'row' | 'col', indices: number[], size: number | null) {
    this.apply(indices.map((i) => ({ t: 'size', s: this.sheetId, axis, i, size: size === null ? null : Math.max(2, Math.round(size)) })), axis === 'row' ? 'Resize rows' : 'Resize columns');
  }

  /** Indices of a full-row/column selection containing `i`, else just `i`. */
  selectedIndices(axis: 'row' | 'col', i: number): number[] {
    const d = this.sheet.meta.dims;
    for (const r of this.sel.ranges) {
      const full = axis === 'col' ? r.r1 === 0 && r.r2 >= d.rows - 1 : r.c1 === 0 && r.c2 >= d.cols - 1;
      const [a, b] = axis === 'col' ? [r.c1, r.c2] : [r.r1, r.r2];
      if (full && i >= a && i <= b) return Array.from({ length: b - a + 1 }, (_, k) => a + k);
    }
    return [i];
  }

  autoFit(axis: 'row' | 'col', indices: number[]) {
    if (typeof document === 'undefined') return;
    const ctx = document.createElement('canvas').getContext('2d')!;
    const s = this.sheet;
    const want = new Set(indices);
    const best = new Map<number, number>();
    for (const [k, c] of s.cells) {
      const row = Math.floor(k / 16384), col = k % 16384;
      const i = axis === 'col' ? col : row;
      if (!want.has(i) || s.mergeAt(row, col)) continue;
      const t = this.wb.displayText(s.id, row, col);
      if (!t) continue;
      const size = axis === 'col' ? measureCell(ctx, t, c.s) : measureWrappedHeight(ctx, t, c.s, c.s?.wrap ? s.cols.size(col) : 1e6);
      best.set(i, Math.max(best.get(i) ?? 0, size));
    }
    const ops: Op[] = indices.map((i) => {
      const b = best.get(i) ?? 0;
      const size = axis === 'col' ? (b ? Math.max(30, Math.ceil(b)) : null) : b > 21 ? Math.ceil(b) : null;
      return { t: 'size', s: s.id, axis, i, size };
    });
    this.apply(ops, 'Resize to fit');
  }

  addRows(n: number) {
    const d = this.sheet.meta.dims;
    if (d.rows + n > MAX_ROWS) return this.notify('The sheet has reached the maximum number of rows.', 'error');
    this.apply([{ t: 'meta', s: this.sheetId, key: 'dims', value: { rows: d.rows + n, cols: d.cols } }], `Add ${n} rows`);
  }

  freeze(rows: number | null, cols: number | null) {
    const f = this.sheet.meta.frozen;
    const nf = { rows: rows ?? f.rows, cols: cols ?? f.cols };
    if (nf.rows > 100 || nf.cols > 30) return this.notify('Too many rows or columns to freeze.', 'error');
    this.apply([{ t: 'meta', s: this.sheetId, key: 'frozen', value: nf }], 'Freeze');
  }

  // ------------------------------------------------------------ sheets

  switchSheet(id: string) {
    if (!this.wb.hasSheet(id)) return;
    if (this.editor && !this.editor.text.startsWith('=')) this.commitEdit('none');
    this.sheetId = id;
    this.sel = structuredClone(ORIGIN);
    this.selectedChart = null;
    this.findMatch = null;
    if (this.panel === 'chart') this.panel = null;
  }

  addSheet() {
    const s = new Sheet(newId('s'), this.wb.nextSheetName());
    const index = this.wb.sheets.findIndex((x) => x.id === this.sheetId) + 1;
    if (this.apply([{ t: 'addSheet', sheet: s.toJSON(), index }], 'Add sheet')) this.switchSheet(s.id);
  }

  duplicateSheet(id = this.sheetId) {
    const src = this.wb.sheet(id);
    const json: SheetJSON = src.toJSON();
    json.id = newId('s');
    let name = `Copy of ${src.name}`;
    for (let i = 2; this.wb.sheetByName(name); i++) name = `Copy of ${src.name} ${i}`;
    json.name = name;
    json.meta.charts = json.meta.charts.map((c) => ({ ...c, id: newId('ch') }));
    json.meta.condFormats = json.meta.condFormats.map((c) => ({ ...c, id: newId('cf') }));
    json.meta.validations = json.meta.validations.map((c) => ({ ...c, id: newId('v') }));
    json.meta.comments = [];
    const index = this.wb.sheets.findIndex((x) => x.id === id) + 1;
    if (this.apply([{ t: 'addSheet', sheet: json, index }], 'Duplicate sheet')) this.switchSheet(json.id);
  }

  renameSheet(id: string, name: string): string | void {
    const n = name.trim();
    if (!n) return 'Sheet names cannot be empty.';
    if (n.length > 100) return 'Sheet names are limited to 100 characters.';
    if (/[\\/?*[\]:]/.test(n)) return 'Sheet names cannot contain \\ / ? * [ ] :';
    const other = this.wb.sheetByName(n);
    if (other && other.id !== id) return `A sheet named "${n}" already exists. Please enter another name.`;
    if (this.wb.sheet(id).name !== n) this.apply([{ t: 'renameSheet', s: id, name: n }], 'Rename sheet');
  }

  promptRenameSheet(id = this.sheetId) {
    this.dialog = { kind: 'prompt', title: 'Rename sheet', label: 'Sheet name', value: this.wb.sheet(id).name, ok: (v) => this.renameSheet(id, v) };
  }

  deleteSheet(id = this.sheetId) {
    if (this.wb.sheets.length <= 1) return this.notify('A spreadsheet must have at least one sheet.', 'error');
    const s = this.wb.sheet(id);
    this.dialog = {
      kind: 'confirm', title: `Delete "${s.name}"?`, message: 'Formulas that refer to this sheet will show #REF!. You can undo this.', okLabel: 'Delete',
      ok: () => {
        const idx = this.wb.sheets.findIndex((x) => x.id === id);
        const wasActive = id === this.sheetId;
        if (this.apply([{ t: 'removeSheet', s: id }], 'Delete sheet') && wasActive) this.switchSheet(this.wb.sheets[Math.max(0, idx - 1)].id);
      },
    };
  }

  moveSheet(id: string, index: number) {
    const cur = this.wb.sheets.findIndex((x) => x.id === id);
    const to = Math.max(0, Math.min(this.wb.sheets.length - 1, index));
    if (cur !== to) this.apply([{ t: 'moveSheet', s: id, index: to }], 'Move sheet');
  }

  setTabColor(id: string, color: string | null) {
    this.apply([{ t: 'meta', s: id, key: 'tabColor', value: color }], 'Tab colour');
  }

  // ------------------------------------------------------------ data

  /** Expand a single-cell selection to the contiguous data region around it. */
  currentRegion(): Rect {
    const r = this.primary;
    const used = this.wb.engine.usedBounds(this.sheetId);
    if (r.r1 !== r.r2 || r.c1 !== r.c2) return { ...r, r2: Math.min(r.r2, Math.max(r.r1, used.rows - 1)), c2: Math.min(r.c2, Math.max(r.c1, used.cols - 1)) };
    const has = (row: number, col: number) => row >= 0 && col >= 0 && row < used.rows && col < used.cols && this.wb.value(this.sheetId, row, col) !== null;
    let out = { ...r };
    for (let grew = true; grew; ) {
      grew = false;
      const n = { ...out };
      for (let c = out.c1 - 1; c <= out.c2 + 1; c++) {
        if (has(out.r1 - 1, c)) n.r1 = out.r1 - 1;
        if (has(out.r2 + 1, c)) n.r2 = out.r2 + 1;
      }
      for (let rr = out.r1 - 1; rr <= out.r2 + 1; rr++) {
        if (has(rr, out.c1 - 1)) n.c1 = out.c1 - 1;
        if (has(rr, out.c2 + 1)) n.c2 = out.c2 + 1;
      }
      if (n.r1 !== out.r1 || n.r2 !== out.r2 || n.c1 !== out.c1 || n.c2 !== out.c2) {
        out = n;
        grew = true;
      }
    }
    return out;
  }

  sortSheet(asc: boolean) {
    const s = this.sheet;
    const used = this.wb.engine.usedBounds(s.id);
    const rect = { r1: s.meta.frozen.rows, c1: 0, r2: Math.max(used.rows - 1, 0), c2: Math.max(used.cols - 1, 0) };
    this.apply(sortOps(this.wb, s.id, rect, [{ col: this.sel.active.col, asc }]), asc ? 'Sort sheet A to Z' : 'Sort sheet Z to A');
  }

  sortRange(rect: Rect, keys: SortKey[], header: boolean) {
    this.apply(sortOps(this.wb, this.sheetId, rect, keys, header), 'Sort range');
  }

  removeDuplicates(header: boolean) {
    const { ops, removed } = removeDuplicatesOps(this.wb, this.sheetId, this.currentRegion(), header);
    this.apply(ops, 'Remove duplicates');
    this.dialog = { kind: 'message', title: 'Remove duplicates', message: `${removed} duplicate row${removed === 1 ? '' : 's'} removed.` };
  }

  toggleFilter() {
    const s = this.sheet;
    if (s.meta.filter) {
      this.apply([{ t: 'meta', s: s.id, key: 'filter', value: null }], 'Remove filter');
      return;
    }
    const rect = this.currentRegion();
    if (rect.r1 === rect.r2 && rect.c1 === rect.c2 && this.wb.value(s.id, rect.r1, rect.c1) === null) return this.notify('Select a range with data to create a filter.', 'error');
    this.apply([{ t: 'meta', s: s.id, key: 'filter', value: { rect, criteria: {} } }], 'Create filter');
  }

  setFilterCriterion(col: number, crit: { hidden?: string[]; cond?: { type: CondFormat['type']; values: string[] } } | null) {
    const f = this.sheet.meta.filter;
    if (!f) return;
    const criteria = { ...f.criteria };
    if (crit && ((crit.hidden?.length ?? 0) > 0 || crit.cond)) criteria[col] = crit;
    else delete criteria[col];
    this.apply([{ t: 'meta', s: this.sheetId, key: 'filter', value: { ...f, criteria } }], 'Filter');
  }

  sortFilter(col: number, asc: boolean) {
    const f = this.sheet.meta.filter;
    if (f) this.apply(sortOps(this.wb, this.sheetId, f.rect, [{ col, asc }], true), 'Sort');
  }

  // ------------------------------------------------------------ names

  defineName(name: string, rect: Rect, sheetId = this.sheetId, replace?: string): string | void {
    const n = name.trim();
    if (!validName(n)) return `"${n}" is not a valid name. Names start with a letter or underscore and cannot look like a cell reference.`;
    if (this.wb.names.has(n.toUpperCase()) && n.toUpperCase() !== replace?.toUpperCase()) return `The name "${n}" already exists.`;
    const ops: Op[] = [];
    if (replace && replace.toUpperCase() !== n.toUpperCase()) ops.push({ t: 'name', name: replace, def: null });
    ops.push({ t: 'name', name: n, def: { name: n, sheetId, rect } });
    this.apply(ops, 'Named range');
  }

  deleteName(name: string) {
    this.apply([{ t: 'name', name, def: null }], 'Delete named range');
  }

  namedRanges(): NamedRange[] {
    void this.version;
    return [...this.wb.names.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  // ------------------------------------------------------------ rules

  setCondFormats(list: CondFormat[]) {
    this.apply([{ t: 'meta', s: this.sheetId, key: 'condFormats', value: list }], 'Conditional formatting');
  }
  setValidations(list: Validation[]) {
    this.apply([{ t: 'meta', s: this.sheetId, key: 'validations', value: list }], 'Data validation');
  }

  /** Insert checkboxes or a dropdown on the selection. */
  insertControl(kind: 'checkbox' | 'dropdown') {
    const s = this.sheet;
    const ranges = this.sel.ranges.map((r) => ({ ...r, r2: Math.min(r.r2, s.meta.dims.rows - 1), c2: Math.min(r.c2, s.meta.dims.cols - 1) }));
    const inside = (x: Rect) => ranges.some((r) => x.r1 >= r.r1 && x.r2 <= r.r2 && x.c1 >= r.c1 && x.c2 <= r.c2);
    const list = s.meta.validations.map((v) => ({ ...v, ranges: v.ranges.filter((x) => !inside(x)) })).filter((v) => v.ranges.length);
    if (kind === 'checkbox') {
      const rule: Validation = { id: newId('v'), ranges, type: 'checkbox', values: [], strict: true };
      const ops: Op[] = [{ t: 'meta', s: s.id, key: 'validations', value: [...list, rule] }];
      for (const r of ranges)
        for (let i = r.r1; i <= r.r2; i++)
          for (let j = r.c1; j <= r.c2; j++) {
            const c = s.get(i, j);
            if (!c || (c.v === undefined && c.f === undefined)) ops.push({ t: 'cell', s: s.id, r: i, c: j, cell: { ...(c ?? {}), v: false } });
          }
      this.apply(ops, 'Insert checkbox');
    } else {
      const rule: Validation = { id: newId('v'), ranges, type: 'list', values: ['Option 1', 'Option 2'], strict: false, showDropdown: true };
      if (this.apply([{ t: 'meta', s: s.id, key: 'validations', value: [...list, rule] }], 'Insert dropdown')) this.panel = 'validation';
    }
  }

  // ------------------------------------------------------------ charts

  insertChart(type: ChartType = 'column') {
    const s = this.sheet;
    const rect = this.currentRegion();
    if (rect.r1 === rect.r2 && rect.c1 === rect.c2 && this.wb.value(s.id, rect.r1, rect.c1) === null) return this.notify('Select the data to chart first.', 'error');
    const v = (r: number, c: number) => this.wb.value(s.id, r, c);
    const headers = rect.r2 > rect.r1 && typeof v(rect.r1, rect.c2) === 'string';
    const labels = rect.c2 > rect.c1 && typeof v(rect.r1 + (headers ? 1 : 0), rect.c1) !== 'number';
    const chart: Chart = {
      id: newId('ch'), type, range: rangeText(rect), title: '', headers, labels, legend: 'bottom',
      x: s.cols.offset(rect.c2 + 1) + 24, y: Math.max(8, s.rows.offset(rect.r1)), w: 520, h: 320,
    };
    if (this.apply([{ t: 'meta', s: s.id, key: 'charts', value: [...s.meta.charts, chart] }], 'Insert chart')) {
      this.selectedChart = chart.id;
      this.panel = 'chart';
    }
  }

  updateChart(id: string, patch: Partial<Chart>, label = 'Edit chart') {
    const s = this.sheet;
    this.apply([{ t: 'meta', s: s.id, key: 'charts', value: s.meta.charts.map((c) => (c.id === id ? { ...c, ...patch } : c)) }], label);
  }

  deleteChart(id: string) {
    const s = this.sheet;
    if (this.apply([{ t: 'meta', s: s.id, key: 'charts', value: s.meta.charts.filter((c) => c.id !== id) }], 'Delete chart')) {
      if (this.selectedChart === id) this.selectedChart = null;
      if (this.panel === 'chart') this.panel = null;
    }
  }

  // ------------------------------------------------------------ notes & comments

  editNote() {
    if (!this.guard()) return;
    const { row, col } = this.sel.active;
    this.dialog = { kind: 'note', row, col, text: this.sheet.get(row, col)?.note ?? '' };
  }

  setNote(row: number, col: number, text: string) {
    const cell: Cell = { ...(this.sheet.get(row, col) ?? {}) };
    if (text.trim()) cell.note = text;
    else delete cell.note;
    this.apply([{ t: 'cell', s: this.sheetId, r: row, c: col, cell }], text.trim() ? 'Note' : 'Delete note');
  }

  addComment() {
    if (this.access === 'viewer') return this.notify('You have view-only access to this spreadsheet.', 'error');
    this.commentDraft = { ...this.sel.active, anchor:{...this.primary} };
    this.panel = 'comments';
  }

  comments() {
    return this.services.comments(this.wb);
  }

  // ------------------------------------------------------------ find & replace

  find(query: string, o: FindOptions, dir: 1 | -1 = 1): FindMatch | null {
    const matches = findAll(this.wb, query, o, this.sheetId);
    if (!matches.length) {
      this.findMatch = null;
      return null;
    }
    const order = this.wb.sheets.map((s) => s.id);
    const pos = (m: FindMatch) => order.indexOf(m.sheetId) * 1e12 + m.row * 1e5 + m.col;
    const p = pos(this.findMatch ?? { sheetId: this.sheetId, ...this.sel.active });
    const next = dir === 1 ? matches.find((m) => pos(m) > p) ?? matches[0] : [...matches].reverse().find((m) => pos(m) < p) ?? matches[matches.length - 1];
    if (next.sheetId !== this.sheetId) this.switchSheet(next.sheetId);
    this.selectCell(next.row, next.col);
    this.findMatch = next;
    return next;
  }

  countMatches(query: string, o: FindOptions): number {
    return findAll(this.wb, query, o, this.sheetId).length;
  }

  replace(query: string, replacement: string, o: FindOptions, all: boolean): number {
    let matches: FindMatch[];
    if (all) matches = findAll(this.wb, query, o, this.sheetId);
    else {
      if (!this.findMatch) {
        this.find(query, o);
        return 0;
      }
      matches = [this.findMatch];
    }
    const ops = replaceOps(this.wb, matches, query, replacement, o);
    this.apply(ops, all ? 'Replace all' : 'Replace');
    if (!all) this.find(query, o);
    return ops.length;
  }

  // ------------------------------------------------------------ status

  stats() {
    void this.version;
    return selectionStats(this.wb, this.sheetId, this.sel.ranges);
  }

  nameBoxText(): string {
    void this.version;
    const r = this.primary;
    for (const n of this.wb.names.values())
      if (n.sheetId === this.sheetId && n.rect.r1 === r.r1 && n.rect.c1 === r.c1 && n.rect.r2 === r.r2 && n.rect.c2 === r.c2) return n.name;
    const m = this.sheet.mergeAt(r.r1, r.c1);
    if (m && m.r1 === r.r1 && m.c1 === r.c1 && m.r2 === r.r2 && m.c2 === r.c2) return rectName({ r1: r.r1, c1: r.c1, r2: r.r1, c2: r.c1 });
    const d = this.sheet.meta.dims;
    const colOnly = (c: number) => rectName({ r1: 0, c1: c, r2: 0, c2: c }).replace(/\d+/, '');
    const fullCols = r.r1 === 0 && r.r2 >= d.rows - 1;
    const fullRows = r.c1 === 0 && r.c2 >= d.cols - 1;
    if (fullCols && !fullRows) return `${colOnly(r.c1)}:${colOnly(r.c2)}`;
    if (fullRows && !fullCols) return `${r.r1 + 1}:${r.r2 + 1}`;
    return rectName(r);
  }

  setTheme(t: 'light' | 'dark') {
    this.theme = t;
    try {
      localStorage.setItem('fp-sheets:theme', t);
    } catch {
      /* ignore */
    }
  }

  setZoom(z: number) {
    this.zoom = Math.max(0.5, Math.min(2, Math.round(z * 100) / 100));
  }
}

function loadTheme(): 'light' | 'dark' {
  try {
    const t = localStorage.getItem('fp-sheets:theme');
    if (t === 'dark' || t === 'light') return t;
  } catch {
    /* ignore */
  }
  return 'light';
}

function setTitle(title: string) {
  if (typeof document !== 'undefined') document.title = `${title} - FuzzyPeanut Spreadsheets`;
}

function setDocHash(id: string) {
  if (typeof location !== 'undefined' && location.hash !== `#doc=${id}`) history.replaceState(null, '', `#doc=${id}`);
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export type { FindOptions, SortKey };

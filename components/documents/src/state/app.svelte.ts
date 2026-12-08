import { attributeImportedReview } from '../integration/office/review';
import { allowReviewDecision, decideChanges, pendingChanges, reviewTransaction, unsupportedSuggestion } from '../engine/review';
import { downloadOriginal } from '../integration/office/common';
import { downloadLayout } from '../integration/office/pdf';
import type { LocalDraftJournal, RecoveredDraft } from '../integration/native/drafts';
import { createCollabConnector } from '../engine/collab';
import { bitmap } from '../model/raster';
import { DocumentConflict } from '../integration/native/documents';
import { imageSourceAllowed } from '../model/input';
/**
 * Application state and the workflows that tie the editor to the integration services
 * (open/save/autosave, comments, versions, import/export, printing, clipboard).
 */
import { flushSync } from 'svelte';
import { TextSelection, type EditorState, type Transaction } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorController } from '../engine/editor';
import type { PaginationState } from '../engine/pagination';
import { addCommentMark, commentIdsAt, insertImage, removeCommentMark, replaceDocument, setMark, setParagraphAttrs } from '../engine/commands';
import { setCommentHighlights } from '../engine/comments';
import { clearFind } from '../engine/find';
import {
  anchoredRange,
  commentRange,
  createStoredDocument,
  docFromJSON,
  docToJSON,
  emptyDoc,
  newId,
  type CommentThread,
  type StoredDocument,
} from '../model/document';
import { pageGeometry, type PageSetup } from '../model/page';
import { schema } from '../model/schema';
import { sampleReport } from '../model/samples';
import type { DocumentFormat, DocumentServices, Role } from '../integration/types';

export type DialogKind =
  | 'link'
  | 'pageSetup'
  | 'wordCount'
  | 'shortcuts'
  | 'open'
  | 'share'
  | 'pageNumbers'
  | 'about'
  | 'palette'
  | 'prompt'
  | 'confirm'
  | 'specialChars';

export interface DialogState {
  kind: DialogKind;
  data?: Record<string, unknown>;
}

export type Theme = 'system' | 'light' | 'dark';
export type SaveStatus = 'saved' | 'saving' | 'unsaved' | 'error' | 'offline';

export interface Toast {
  id: number;
  text: string;
  kind: 'info' | 'error';
  action?: { label: string; run: () => void };
}

export interface PaintFormat {
  marks: readonly import('prosemirror-model').Mark[];
  para: Record<string, unknown>;
}

const PREFS_KEY = 'fp-docs-prefs';
const AUTO_REVISION_MS = 10 * 60 * 1000;
export const ZOOM_LEVELS = [0.5, 0.75, 0.9, 1, 1.25, 1.5, 2];

interface Prefs {
  theme: Theme;
  zoom: number | 'fit';
  showRuler: boolean;
  showOutline: boolean;
  showWordCount: boolean;
  spellcheck: boolean;
}

function loadPrefs(): Prefs {
  const defaults: Prefs = { theme: 'system', zoom: 1, showRuler: true, showOutline: false, showWordCount: false, spellcheck: true };
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') };
  } catch {
    return defaults;
  }
}

export class AppState {
  services: DocumentServices;

  editor: EditorController | null = $state.raw(null);
  /** Latest editor state; replaced on every transaction so derived UI updates. */
  ed: EditorState | null = $state.raw(null);
  layout: PaginationState = $state.raw({ decorations: null as never, pageCount: 1, pageStarts: [0] });

  docId = $state('');
  title = $state('Untitled document');
  createdAt = 0;
  saveStatus: SaveStatus = $state('saved');
  lastSavedAt = $state(0);
  externalChange = $state(false);
  loading = $state(true);

  theme: Theme = $state('system');
  zoom: number | 'fit' = $state(1);
  effectiveZoom = $state(1);
  showRuler = $state(true);
  showOutline = $state(false);
  showWordCount = $state(false);
  spellcheck = $state(true);
  compact = $state(false);
  mode: 'editing' | 'viewing' | 'suggesting' = $state('editing');
  role: Role = $state('owner');

  rightPanel: null | 'comments' | 'history' | 'review' = $state(null);
  dialog: DialogState | null = $state(null);
  findOpen = $state(false);
  findReplace = $state(false);
  printPreview = $state(false);
  printing = $state(false);
  contextMenu: { x: number; y: number } | null = $state(null);
  paintFormat: PaintFormat | null = $state.raw(null);
  headerFooterEdit: { page: number; region: 'header' | 'footer' } | null = $state(null);

  comments: CommentThread[] = $state([]);
  activeComment: string | null = $state(null);
  draftComment: Pick<CommentThread,'id'|'quote'|'anchor'> | null = $state(null);
  /** Whether comment cards are shown beside the page (set by the canvas; false on narrow screens). */
  inlineComments = $state(true);

  toasts: Toast[] = $state([]);
  private toastSeq = 0;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private lastAutoRevision = 0;
  private unwatch: (() => void) | null = null;
  private connector: ReturnType<typeof createCollabConnector> | undefined;
  private collaborationFrozen = $state(false);
  private titlePending = false;
  private journal: LocalDraftJournal | undefined;
  private draftWarning = false;
  recoveredDraft: RecoveredDraft | undefined = $state.raw();
  private titleWrite: Promise<boolean> | undefined;
  private suppressDirty = false;

  constructor(services: DocumentServices) {
    this.services = services;
    const prefs = loadPrefs();
    this.theme = prefs.theme;
    this.zoom = prefs.zoom;
    this.showRuler = prefs.showRuler;
    this.showOutline = prefs.showOutline;
    this.showWordCount = prefs.showWordCount;
    this.spellcheck = prefs.spellcheck;
  }

  savePrefs() {
    const p: Prefs = {
      theme: this.theme,
      zoom: this.zoom,
      showRuler: this.showRuler,
      showOutline: this.showOutline,
      showWordCount: this.showWordCount,
      spellcheck: this.spellcheck,
    };
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(p));
    } catch {
      /* private mode */
    }
  }

  get readOnly() {
    return this.collaborationFrozen || this.mode === 'viewing' || this.printPreview || this.role === 'viewer' || this.role === 'commenter';
  }

  get canSeeHistory() {
    return !this.services.native || this.role === 'owner' || this.role === 'editor';
  }

  get canComment() {
    return !!this.services.comments && this.role !== 'viewer';
  }

  /* ----------------------------------------------------------- editor setup */

  attachEditor(mount: HTMLElement, plugins: import('prosemirror-state').Plugin[], onLayout: (l: PaginationState) => void) {
    const editor = new EditorController(mount, {
      doc: schema.node('doc', null, [schema.node('paragraph')]),
      plugins,
      editable: () => !this.readOnly,
      spellcheck: this.spellcheck,
      nativeImages: this.services.native,
      reviewTransaction: (state, transaction) => {
        const reviewed = reviewTransaction(state, transaction, this.mode, this.services.user.id);
        if (!reviewed) this.toast(this.mode === 'suggesting' ? unsupportedSuggestion :
          'Accept or reject the pending change before replacing its text.');
        return reviewed;
      },
      onTransaction: (tr, state) => this.onTransaction(tr, state),
      onLayout: (l) => {
        this.layout = l;
        onLayout(l);
      },
      onImageFiles: (files, pos) => void this.insertImageFiles(files, pos),
      onContextMenu: (e) => {
        this.contextMenu = { x: e.clientX, y: e.clientY };
      },
    });
    this.editor = editor;
    this.ed = editor.state;
    return editor;
  }

  private onTransaction(tr: Transaction, state: EditorState) {
    this.ed = state;
    if (this.connector) {
      if (this.connector.pending() && !this.collaborationFrozen && this.saveStatus !== 'offline') this.saveStatus='saving';
      if (tr.docChanged && this.connector.pending()) this.rememberDraft();
      if (tr.docChanged || tr.selectionSet) this.connector.changed();
    } else if (tr.docChanged && !this.suppressDirty) this.markDirty();
    if (tr.selectionSet || tr.docChanged) {
      const ids = commentIdsAt(state).filter((id) => this.comments.some((c) => c.id === id && !c.resolved));
      const next = ids[0] ?? (this.draftComment ? this.draftComment.id : null);
      if (tr.selectionSet && next !== this.activeComment && !tr.getMeta('fp-keep-active')) this.setActiveComment(next);
    }
  }

  /** Runs an editor command (no-op if there's no editor or the document is read-only). */
  run(cmd: import('prosemirror-state').Command, focus = true): boolean {
    if (!this.editor) return false;
    if (this.readOnly) {
      this.toast('This document is open for viewing only.');
      return false;
    }
    return this.editor.run(cmd, focus);
  }

  /* ----------------------------------------------------------------- toasts */

  toast(text: string, kind: Toast['kind'] = 'info', action?: Toast['action']) {
    const id = ++this.toastSeq;
    this.toasts = [...this.toasts, { id, text, kind, action }];
    setTimeout(() => this.dismissToast(id), action ? 8000 : 4000);
  }

  dismissToast(id: number) {
    this.toasts = this.toasts.filter((t) => t.id !== id);
  }

  /* ---------------------------------------------------------- documents */

  async start() {
    const hash = new URLSearchParams(location.hash.slice(1));
    try {
      if (this.services.native) {
        if (this.services.initialDocument && await this.openDocument(this.services.initialDocument)) return;
        this.services.libraryLocation?.();
        return;
      }
      if (hash.has('doc')) {
        if (await this.openDocument(hash.get('doc')!)) return;
      }
      if (hash.has('new')) return void (await this.newDocument(false));
      if (!this.services.native && hash.has('sample')) return void (await this.newFromSample());
      const docs = await this.services.documents.list();
      if (docs.length) await this.openDocument(docs[0].id);
      else if (this.services.native) await this.newDocument(false);
      else await this.newFromSample();
    } catch (e) {
      console.error(e);
      this.toast('Could not load documents from storage.', 'error');
    } finally {
      this.loading = false;
    }
  }

  private setHash(id: string) {
    if (this.services.documentLocation) {
      if (id !== this.services.initialDocument) this.services.documentLocation(id);
      return;
    }
    history.replaceState(null, '', `#doc=${encodeURIComponent(id)}`);
  }

  private async load(stored: StoredDocument, comments: CommentThread[]) {
    if (!this.editor) throw new Error('Editor not ready');
    this.unwatch?.();
    this.disconnectCollaboration();
    this.docId = stored.id;
    this.titlePending = false;
    this.journal=undefined;
    this.recoveredDraft=undefined;
    this.draftWarning=false;
    this.collaborationFrozen = false;
    this.title = stored.title;
    this.createdAt = stored.createdAt;
    this.comments = comments;
    this.draftComment = null;
    this.activeComment = null;
    this.externalChange = false;
    this.lastAutoRevision = 0;
    const authority=this.services.collaboration;
    const version=stored.collaborationVersion;
    if (authority && version !== undefined) {
      this.connector=createCollabConnector(authority,stored.id,version,crypto.randomUUID(),{
        updated: (update,pending) => {
          const previouslyEditable=['owner','editor'].includes(this.role);
          if (update.role) this.role=update.role;
          if (previouslyEditable && !['owner','editor'].includes(this.role) && pending) {
            this.recoverCollaboration('Editing permission was withdrawn. Download a copy to keep your unsent changes.');
            return;
          }
          if (update.revision !== undefined) this.services.documents.observeRevision?.(stored.id,update.revision);
          if (update.title !== undefined && !this.titlePending) this.title=update.title;
          if (!this.collaborationFrozen) {
            this.saveStatus=pending || this.titlePending ? 'saving' : 'saved';
            if (!pending && !this.titlePending) this.journal?.confirmed();
            if (update.role && ['owner','editor'].includes(update.role)) this.startDraftJournal(stored);
            else if (update.role) this.recoveredDraft=undefined;
            if (this.titlePending && !this.titleWrite && !this.saveTimer) {
              this.saveTimer=setTimeout(() => void this.save(),250);
            }
          }
        },
        failed: (error,pending) => {
          const status=error && typeof error==='object' && 'status' in error ? error.status : undefined;
          if (status===401 || status===403 || status===404) {
            if (pending || this.titlePending) this.recoverCollaboration('You no longer have access to this document. Download a copy to keep your unsent changes.');
            else this.services.libraryLocation?.();
          } else if (status===409 || status===400 || status===413) {
            if (pending || this.titlePending) this.recoverCollaboration('These edits could not be reconciled. Download a copy or reopen the saved document.');
            else { this.disconnectCollaboration(); void this.openDocument(stored.id); }
          } else {
            this.saveStatus='offline';
          }
        },
      });
    }
    this.suppressDirty = true;
    this.editor.setDocument(docFromJSON(stored.content),this.connector ? [this.connector.plugin,this.connector.presencePlugin] : []);
    this.suppressDirty = false;
    this.refreshHighlights();
    this.saveStatus = 'saved';
    this.lastSavedAt = stored.updatedAt;
    this.setHash(stored.id);
    if (!this.services.native) document.title = `${stored.title} – Documents`;
    this.role = this.services.sharing ? await this.services.sharing.roleOf(stored.id, this.services.user) : stored.accessRole ?? 'owner';
    if (this.role === 'viewer' || this.role === 'commenter') this.mode = 'viewing';
    else if (this.connector && this.mode === 'viewing') this.mode = 'editing';
    this.editor.refresh();
    this.unwatch =
      this.services.documents.watch?.(stored.id, (doc) => {
        if (doc.updatedAt > this.lastSavedAt + 5) this.externalChange = true;
      }) ?? null;
    const sel = TextSelection.atStart(this.editor.state.doc);
    this.editor.view.dispatch(this.editor.state.tr.setSelection(sel));
    if (['owner','editor'].includes(this.role)) this.startDraftJournal(stored);
    this.connector?.start(this.editor.view);
  }

  private startDraftJournal(stored:StoredDocument) {
    if (this.journal || !this.services.localDraft) return;
    const journal=this.services.localDraft(stored.id,()=>{
      if (this.draftWarning) return;
      this.draftWarning=true;
      this.toast('This browser could not retain a recovery draft. Keep this tab open or download a copy.','error');
    });
    this.journal=journal;
    void journal.recovery().then(async draft=>{
      if (this.journal!==journal || this.docId!==stored.id || !draft ||
          !['owner','editor'].includes(this.role)) return;
      if (draft.title===stored.title && JSON.stringify(draft.content)===JSON.stringify(stored.content)) {
        await draft.discard();
      } else {
        this.recoveredDraft=draft;
        this.offerDraftRecovery();
      }
    }).catch(()=>{ /* Journal writes report storage or access failures if needed. */ });
  }

  private rememberDraft() {
    const doc=this.editor?.state.doc;
    const title=this.title;
    if (doc) this.journal?.remember(()=>({title,content:docToJSON(doc)}));
  }

  offerDraftRecovery() {
    if (!this.recoveredDraft) return;
    this.dialog={kind:'confirm',data:{
      title:'Recover unsent edits?',
      message:'This browser retained a draft after the editor closed. Open it as a private copy to keep the saved document and its shared history intact.',
      confirm:'Open recovered copy',
      onConfirm:()=>void this.recoverDraftCopy(),
      alternative:{label:'Download draft',run:()=>void this.downloadRecoveredDraft()},
    }};
  }

  private async recoverDraftCopy() {
    const draft=this.recoveredDraft;
    if (!draft || !['owner','editor'].includes(this.role) || !await this.flushSave()) return;
    try {
      await this.journal?.authorizeRecovery();
      const stored=createStoredDocument('Recovered document',attributeImportedReview(draft.content,this.services.user.id));
      const title=[...draft.title].slice(0,56).join('').trim();
      if (title) stored.title='Recovered: '+title;
      const id=await this.services.documents.save(stored);
      if (!id) throw new Error('No recovered document ID');
      await draft.discard();
      this.recoveredDraft=undefined;
      this.services.documentLocation?.(id);
    } catch {
      this.toast('The recovered copy could not be saved. The local draft is still available.','error');
    }
  }

  disconnectCollaboration() {
    this.connector?.stop();
    this.connector=undefined;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer=null;
  }

  private recoverCollaboration(message:string) {
    this.connector?.stop();
    this.collaborationFrozen=true;
    this.saveStatus='error';
    this.externalChange=true;
    this.toast(message,'error',{
      label:'Download a copy',
      run:() => {
        const format=this.services.formats.find(candidate=>candidate.id==='fpdoc');
        if (format) void this.exportAs(format);
      },
    });
  }

  async openDocument(id: string): Promise<boolean> {
    if (!await this.flushSave()) return false;
    const stored = await this.services.documents.load(id);
    if (!stored) {
      this.toast('That document could not be found.', 'error');
      return false;
    }
    const comments = (await this.services.comments?.list(id).catch(() => [])) ?? [];
    await this.load(stored, comments);
    return true;
  }

  async reloadFromStorage() {
    if (!this.docId) return;
    if (this.saveStatus === 'error') {
      this.dialog = { kind: 'confirm', data: {
        title: 'Open the saved revision?',
        message: 'Unsaved edits in this window will be discarded. Download a copy first to keep them.',
        confirm: 'Open saved revision',
        danger: true,
        onConfirm: async () => {
          this.services.documents.discardPending?.(this.docId);
          this.disconnectCollaboration();
          this.journal?.confirmed();
          this.titlePending=false;
          this.saveStatus = 'saved';
          if (!await this.openDocument(this.docId)) this.services.libraryLocation?.();
        },
      } };
      return;
    }
    await this.openDocument(this.docId);
  }

  async returnToLibrary() {
    if (await this.flushSave()) this.services.libraryLocation?.();
  }

  async newDocument(focus = true) {
    if (!await this.flushSave()) return;
    let page: PageSetup | undefined;
    try {
      const raw = localStorage.getItem('fp-default-page');
      if (raw) page = JSON.parse(raw) as PageSetup;
    } catch {
      /* ignore */
    }
    const stored = createStoredDocument('Untitled document', page ? docToJSON(emptyDoc(page)) : undefined);
    stored.id = await this.services.documents.save(stored) ?? stored.id;
    await this.load(stored, []);
    if (focus) this.editor?.focus();
  }

  async newFromSample() {
    if (!await this.flushSave()) return;
    const sample = sampleReport();
    const stored = createStoredDocument(sample.title, sample.content);
    stored.id = await this.services.documents.save(stored) ?? stored.id;
    for (const c of sample.comments) await this.services.comments?.saveThread(stored.id, c);
    await this.load(stored, sample.comments);
  }

  async makeCopy() {
    if (!this.editor) return;
    if (!await this.flushSave()) return;
    const copy = createStoredDocument(`Copy of ${this.title}`, docToJSON(this.editor.state.doc));
    copy.id = await this.services.documents.save(copy) ?? copy.id;
    if (!this.services.native) for (const c of this.comments) await this.services.comments?.saveThread(copy.id, c);
    await this.load(copy, this.services.native ? [] : this.comments.map((c) => ({ ...c })));
    this.toast('Copy created and opened.');
  }

  async deleteDocument() {
    const id = this.docId;
    const title = this.title;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    try {
      await this.services.documents.remove(id);
    } catch (error) {
      this.saveStatus = 'error';
      if (error instanceof DocumentConflict) this.externalChange = true;
      this.toast(error instanceof DocumentConflict ? error.message : 'The document could not be deleted.', 'error');
      return;
    }
    this.saveStatus = 'saved';
    if (this.services.libraryLocation) {
      this.services.libraryLocation();
      return;
    }
    const docs = await this.services.documents.list();
    if (docs.length) await this.openDocument(docs[0].id);
    else await this.newDocument(false);
    this.toast(`“${title}” was deleted.`);
  }

  rename(title: string) {
    const t = title.trim() || 'Untitled document';
    if (t === this.title) return;
    this.title = t;
    if (this.connector) { this.titlePending=true; this.rememberDraft(); }
    if (!this.services.native) document.title = `${t} – Documents`;
    this.markDirty();
  }

  markDirty() {
    if (!this.docId) return;
    this.saveStatus = 'unsaved';
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.save(), 800);
  }

  private async saveSharedTitle() {
    const connector=this.connector;
    if (!connector) return false;
    if (!await connector.sync(true) || this.collaborationFrozen || this.connector!==connector) return false;
    if (!this.titlePending) return true;
    const title=this.title;
    try {
      await this.services.documents.rename?.(this.docId,title);
      if (title===this.title) this.titlePending=false;
      if (!this.titlePending && !connector.pending()) this.journal?.confirmed();
      this.saveStatus=this.titlePending || connector.pending() ? 'saving' : 'saved';
      return !this.titlePending;
    } catch (error) {
      const status=error && typeof error==='object' && 'status' in error ? error.status : undefined;
      if (typeof status === 'number' && status<500 && status!==429) {
        this.recoverCollaboration('The document name could not be saved. Reopen the saved document or download your draft.');
      } else {
        this.saveStatus='offline';
      }
      return false;
    }
  }

  async flushSave() {
    if (this.connector) {
      if (this.collaborationFrozen) return false;
      if (this.titlePending || this.titleWrite) return this.save();
      if (this.connector.pending()) await this.connector.sync(true);
      return !this.connector.pending() && !this.collaborationFrozen;
    }
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      return this.save();
    }
    return this.saveStatus !== 'error';
  }

  async save(): Promise<boolean> {
    if (!this.editor || !this.docId) return false;
    this.saveTimer = null;
    if (this.connector) {
      if (this.collaborationFrozen) return false;
      if (this.titleWrite) return this.titleWrite;
      this.titleWrite=this.saveSharedTitle().finally(()=>{this.titleWrite=undefined;});
      return this.titleWrite;
    }
    this.saveStatus = 'saving';
    const content = docToJSON(this.editor.state.doc);
    const stored: StoredDocument = {
      formatVersion: 1,
      id: this.docId,
      title: this.title,
      content,
      createdAt: this.createdAt || Date.now(),
      updatedAt: Date.now(),
    };
    try {
      await this.services.documents.save(stored);
      this.lastSavedAt = stored.updatedAt;
      if (this.saveStatus === 'saving') this.saveStatus = 'saved';
      if (Date.now() - this.lastAutoRevision > AUTO_REVISION_MS) {
        this.lastAutoRevision = Date.now();
        await this.services.revisions.create?.(this.docId, { title: this.title, content, auto: true, author: this.services.user });
      }
      return true;
    } catch (e) {
      console.error(e);
      this.saveStatus = 'error';
      if (e instanceof DocumentConflict) {
        this.externalChange = true;
        this.toast(e.message, 'error', {
          label: 'Download a copy',
          run: () => {
            const format = this.services.formats.find(candidate => candidate.id === 'fpdoc');
            if (format) void this.exportAs(format);
          },
        });
        return false;
      }
      this.toast('Saving failed. Your changes are kept in this window; try again or download a copy.', 'error', {
        label: 'Retry',
        run: () => void this.save(),
      });
      return false;
    }
  }

  async nameCurrentVersion(name: string) {
    if (!this.editor) return;
    await this.flushSave();
    await this.services.revisions.create?.(this.docId, { title: this.title, content: docToJSON(this.editor.state.doc), name, auto: false, author: this.services.user });
    this.toast(`Version “${name}” saved.`);
  }

  async restoreRevision(revisionId: string) {
    if (this.readOnly || !await this.flushSave()) return;
    const rev = await this.services.revisions.get(revisionId);
    if (!rev || !this.editor) return;
    // Keep a snapshot of the current state first so restoring is reversible from history too.
    await this.services.revisions.create?.(this.docId, {
      title: this.title,
      content: docToJSON(this.editor.state.doc),
      name: undefined,
      auto: true,
      author: this.services.user,
    });
    const restore = replaceDocument(docFromJSON(rev.content));
    this.editor.run((state, dispatch, view) => restore(state, dispatch && (tr => dispatch(allowReviewDecision(tr))), view));
    this.rename(rev.title);
    if (this.services.native && !await this.flushSave()) return;
    this.toast('Version restored. Use Undo to go back.');
  }

  /* -------------------------------------------------------- import/export */

  private async downloadRecoveredDraft() {
    const draft=this.recoveredDraft;
    const format=this.services.formats.find(item=>item.id==='fpdoc');
    if (!draft || !format?.export || !this.journal) return;
    try {
      await this.journal.authorizeRecovery();
      this.download(await format.export({title:draft.title,doc:docFromJSON(draft.content),comments:[]}),draft.title,format.extension);
    } catch {
      this.toast('The recovery draft could not be downloaded. Check your access and try again.','error');
    }
  }

  async exportAs(format: DocumentFormat) {
    if (!this.editor || !format.export) return;
    if (this.reviewChanges.length && !['fpdoc','docx','odt'].includes(format.id)) {
      this.toast('This format cannot preserve tracked changes. Use DOCX, ODT or a FuzzyPeanut document.', 'error');
      return;
    }
    try {
      const blob = await format.export({ title: this.title, doc: this.editor.state.doc, comments: this.comments });
      this.download(blob,this.title,format.extension);
    } catch (error) {
      this.toast(error instanceof Error ? error.message : 'The document could not be exported.', 'error');
    }
  }

  private download(blob:Blob,title:string,extension:string) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${title.replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'document'}.${extension}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  }

  async importFile(file: File) {
    if (!await this.flushSave()) return;
    const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
    const format =
      this.services.formats.find((f) => f.import && (f.extension === ext || f.accept?.includes(`.${ext}`))) ??
      this.services.formats.find((f) => f.import && (f.mimeType === file.type || f.accept?.includes(file.type)));
    if (!format?.import) {
      this.toast(`Can't import “${file.name}”: unsupported file type.`, 'error');
      return;
    }
    const keepOriginal = ['docx','odt'].includes(format.id) ? {label:'Download original',run:()=>downloadOriginal(file)} : undefined;
    try {
      const result = await format.import(file, file.name);
      if (result.warnings?.length && !window.confirm(result.warnings.join("\n") + "\n\nContinue importing?")) {
        if (keepOriginal) this.toast('Import canceled. Your original file is still available.', 'info', keepOriginal);
        return;
      }
      const stored = createStoredDocument(result.title ?? file.name, attributeImportedReview(result.content, this.services.user.id));
      if (result.comments?.length && (!this.services.comments || (this.services.native && !['docx','odt'].includes(format.id))))
        throw new Error('Comments in this format cannot be imported.');
      docFromJSON(stored.content); // validate
      stored.id = await this.services.documents.save(stored, this.services.native ? result.comments : undefined) ?? stored.id;
      if (this.services.native) {
        if (!await this.openDocument(stored.id)) return;
      } else {
        const comments = (result.comments ?? []).map(comment => comment.authorId ? comment :
          {...comment, authorId: this.services.user.id, authorName: this.services.user.name, createdAt: Date.now()});
        for (const comment of comments) await this.services.comments?.saveThread(stored.id, comment);
        await this.load(stored, comments);
      }
      if (this.reviewChanges.length) this.rightPanel = 'review';
      this.toast(`Imported “${file.name}”.`, 'info', result.warnings?.length ? keepOriginal : undefined);
    } catch (e) {
      this.toast(`Import failed: ${(e as Error).message}`, 'error', keepOriginal);
    }
  }

  /* ------------------------------------------------------------- images */

  async insertImageFiles(files: File[], pos: number | null) {
    for (const file of files) {
      if (file.size > 15 * 1024 * 1024) {
        this.toast(`“${file.name}” is larger than 15 MB.`, 'error');
        continue;
      }
      const alt = file.name.replace(/\.[^.]+$/, '');
      if (this.services.native) {
        const image = await bitmap(file);
        if (!image || !this.editor) {
          image?.close();
          this.toast('Upload a PNG, JPEG, WebP, GIF or AVIF within the supported size.', 'error');
          continue;
        }
        try {
          const canvas = document.createElement('canvas');
          canvas.width = image.width;
          canvas.height = image.height;
          const drawing = canvas.getContext('2d');
          if (!drawing) continue;
          drawing.drawImage(image, 0, 0);
          const src = canvas.toDataURL('image/png');
          if (!imageSourceAllowed(src)) {
            this.toast('The converted image is too large.', 'error');
            continue;
          }
          this.placeImage(src, alt, image.width, image.height, pos);
        } finally { image.close(); }
        continue;
      }
      const src = await new Promise<string>((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(r.result as string);
        r.onerror = () => reject(r.error);
        r.readAsDataURL(file);
      });
      await this.insertImageSrc(src, alt, pos);
    }
  }

  async insertImageSrc(src: string, alt = '', pos: number | null = null) {
    if (!this.editor) return;
    if (!imageSourceAllowed(src)) {
      this.toast('Upload an image from your device.', 'error');
      return;
    }
    const size = await new Promise<{ w: number; h: number } | null>((resolve) => {
      const img = new Image();
      img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
      img.onerror = () => resolve(null);
      img.src = src;
    });
    if (!size) {
      this.toast('That image could not be loaded. Check the address or file.', 'error');
      return;
    }
    this.placeImage(src, alt, size.w, size.h, pos);
  }

  private placeImage(src: string, alt: string, w: number, h: number, pos: number | null) {
    if (!this.editor) return;
    const max = pageGeometry(this.editor.state.doc.attrs.page as PageSetup).contentWidth;
    if (w > max) {
      h = Math.round((h * max) / w);
      w = Math.round(max);
    }
    if (pos != null) {
      const tr = this.editor.state.tr.setSelection(TextSelection.near(this.editor.state.doc.resolve(pos)));
      this.editor.view.dispatch(tr);
    }
    this.run(insertImage({ src, alt, width: w || null, height: h || null }));
  }

  /* ----------------------------------------------------------- clipboard */

  clipboard(action: 'cut' | 'copy') {
    if (!this.editor) return;
    if (action === 'cut' && this.readOnly) return;
    this.editor.focus();
    const ok = document.execCommand(action);
    if (!ok) this.toast(`Use ${isMac() ? '⌘' : 'Ctrl+'}${action === 'cut' ? 'X' : 'C'} to ${action}: the browser blocked this menu action.`);
  }

  async paste(plain: boolean) {
    if (!this.editor || this.readOnly) return;
    const view = this.editor.view;
    try {
      if (!plain && navigator.clipboard && 'read' in navigator.clipboard) {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const image = item.types.find((t) => t.startsWith('image/'));
          if (item.types.includes('text/html')) {
            const html = await (await item.getType('text/html')).text();
            view.focus();
            view.pasteHTML(html);
            return;
          }
          if (image) {
            const blob = await item.getType(image);
            await this.insertImageFiles([new File([blob], 'Pasted image', { type: image })], null);
            return;
          }
        }
      }
      const text = await navigator.clipboard.readText();
      view.focus();
      view.pasteText(text);
    } catch {
      this.toast(`Use ${isMac() ? '⌘' : 'Ctrl+'}${plain ? 'Shift+' : ''}V to paste: the browser blocked clipboard access from the menu.`);
    }
  }

  /* -------------------------------------------------------- paint format */

  capturePaintFormat() {
    if (!this.ed) return;
    if (this.paintFormat) {
      this.paintFormat = null;
      return;
    }
    const from$ = this.ed.selection.$from;
    const marks = (this.ed.storedMarks || from$.marks()).filter((m) => m.type.name !== 'link' && m.type.name !== 'comment');
    const a = from$.parent.attrs;
    this.paintFormat = {
      marks,
      para: { style: a.style, align: a.align, indent: a.indent, firstIndent: a.firstIndent, rightIndent: a.rightIndent, lineHeight: a.lineHeight, spaceBefore: a.spaceBefore, spaceAfter: a.spaceAfter },
    };
  }

  applyPaintFormat() {
    const pf = this.paintFormat;
    if (!pf || !this.editor) return;
    this.paintFormat = null;
    const state = this.editor.state;
    const { from, to, empty } = state.selection;
    const tr = state.tr;
    if (!empty) {
      for (const name of Object.keys(schema.marks)) if (name !== 'link' && name !== 'comment') tr.removeMark(from, to, schema.marks[name]);
      for (const m of pf.marks) tr.addMark(from, to, m);
    }
    this.editor.view.dispatch(tr);
    this.run(setParagraphAttrs(pf.para as never));
  }

  /* ------------------------------------------------------------- comments */

  refreshHighlights() {
    const open = new Set(this.comments.filter((c) => !c.resolved).map((c) => c.id));
    if (this.draftComment) open.add(this.draftComment.id);
    const anchored = this.comments.filter(thread => thread.anchor);
    if (this.draftComment?.anchor) anchored.push(this.draftComment as CommentThread);
    this.editor?.run(setCommentHighlights(open, this.activeComment, anchored), false);
  }

  setActiveComment(id: string | null) {
    this.activeComment = id;
    this.refreshHighlights();
  }

  startComment() {
    if (!this.editor || !this.canComment) return;
    let state = this.editor.state;
    if (state.selection.empty) {
      // Comment on the word at the cursor.
      const from$ = state.selection.$from;
      const text = from$.parent.textContent;
      const off = from$.parentOffset;
      let s = off;
      let e = off;
      while (s > 0 && /[\p{L}\p{N}'’-]/u.test(text[s - 1])) s--;
      while (e < text.length && /[\p{L}\p{N}'’-]/u.test(text[e])) e++;
      if (s === e) {
        this.toast('Select some text to comment on.');
        return;
      }
      const start = from$.start();
      this.editor.view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, start + s, start + e)));
      state = this.editor.state;
    }
    const id = newId('c');
    const quote = state.doc.textBetween(state.selection.from, state.selection.to, ' ').slice(0, 200);
    if (this.services.native) {
      if (!quote.trim()) { this.toast('Select some text to comment on.'); return; }
      this.draftComment = {id,quote,anchor:{from:state.selection.from,to:state.selection.to}};
      this.setActiveComment(id);
      this.rightPanel = 'comments';
      return;
    }
    this.suppressDirty = true;
    this.editor.view.dispatch(state.tr.addMark(state.selection.from, state.selection.to, schema.marks.comment.create({ id })).setMeta('addToHistory', false));
    this.suppressDirty = false;
    this.draftComment = { id, quote };
    this.setActiveComment(id);
    if (!this.inlineComments) this.rightPanel = 'comments';
  }

  cancelDraft() {
    if (!this.draftComment || !this.editor) return;
    const id = this.draftComment.id;
    this.draftComment = null;
    if (this.services.native) { this.setActiveComment(null); return; }
    this.suppressDirty = true;
    removeCommentMark(id)(this.editor.state, this.editor.view.dispatch);
    this.suppressDirty = false;
    this.setActiveComment(null);
  }

  async postDraft(body: string) {
    const draft = this.draftComment;
    if (!draft || !body.trim() || (this.services.native && !await this.flushSave())) return;
    const thread: CommentThread = {
      id: draft.id,
      quote: draft.quote,
      anchor: draft.anchor,
      authorId: this.services.user.id,
      authorName: this.services.user.name,
      body: body.trim(),
      createdAt: Date.now(),
      resolved: false,
      replies: [],
    };
    try {
      const persisted = await this.services.comments?.saveThread(this.docId, thread);
      this.comments = [...this.comments, persisted ?? thread];
      this.draftComment = null;
      if (!this.services.native) this.markDirty(); // standalone anchors live in the document
      this.refreshHighlights();
    } catch {
      this.toast('The comment could not be saved. Your draft is still open.', 'error');
    }
  }

  private async updateThread(id: string, fn: (t: CommentThread) => CommentThread) {
    const t = this.comments.find((c) => c.id === id);
    if (!t) return;
    const next = fn(structuredClone($state.snapshot(t)) as CommentThread);
    try {
      const persisted = await this.services.comments?.saveThread(this.docId, next);
      this.comments = this.comments.map((c) => (c.id === id ? persisted ?? next : c));
      this.refreshHighlights();
    } catch {
      this.toast('The discussion changed or you no longer have access. Reopen the document to refresh it.', 'error');
    }
  }

  reply(id: string, body: string) {
    if (!body.trim()) return;
    return this.updateThread(id, (t) => ({
      ...t,
      replies: [...t.replies, { id: newId('r'), authorId: this.services.user.id, authorName: this.services.user.name, body: body.trim(), createdAt: Date.now() }],
    }));
  }

  editComment(id: string, body: string, replyId?: string) {
    if (!body.trim()) return;
    return this.updateThread(id, (t) =>
      replyId
        ? { ...t, replies: t.replies.map((r) => (r.id === replyId ? { ...r, body: body.trim(), editedAt: Date.now() } : r)) }
        : { ...t, body: body.trim(), editedAt: Date.now() },
    );
  }

  deleteReply(id: string, replyId: string) {
    return this.updateThread(id, (t) => ({ ...t, replies: t.replies.filter((r) => r.id !== replyId) }));
  }

  resolve(id: string, resolved = true) {
    if (resolved && this.activeComment === id) this.activeComment = null;
    return this.updateThread(id, (t) => ({ ...t, resolved, resolvedAt: resolved ? Date.now() : undefined }));
  }

  async deleteThread(id: string) {
    try {
      await this.services.comments?.deleteThread(this.docId, id);
      this.comments = this.comments.filter((c) => c.id !== id);
      if (this.editor && !this.services.native) removeCommentMark(id)(this.editor.state, this.editor.view.dispatch);
      if (this.activeComment === id) this.activeComment = null;
      this.refreshHighlights();
      if (!this.services.native) this.markDirty();
    } catch {
      this.toast('The thread could not be deleted.', 'error');
    }
  }

  commentPosition(id: string) {
    if (!this.editor) return null;
    const thread = this.comments.find(item => item.id === id) ?? (this.draftComment?.id === id ? this.draftComment : null);
    return thread?.anchor ? anchoredRange(this.editor.state.doc,thread) : commentRange(this.editor.state.doc,id);
  }

  /** Selects a comment's anchor text and scrolls to it. */
  focusComment(id: string) {
    if (!this.editor) return;
    const range = this.commentPosition(id);
    this.setActiveComment(id);
    if (!range) return;
    const tr = this.editor.state.tr.setSelection(TextSelection.create(this.editor.state.doc, range.from)).scrollIntoView();
    tr.setMeta('fp-keep-active', true);
    this.editor.view.dispatch(tr);
  }

  /* ------------------------------------------------------------- misc */

  setZoom(z: number | 'fit') {
    this.zoom = z;
    this.savePrefs();
  }

  closeFind() {
    this.findOpen = false;
    if (this.editor) clearFind(this.editor.state, this.editor.view.dispatch);
    this.editor?.focus();
  }

  setMode(mode: 'editing' | 'viewing' | 'suggesting') {
    if (mode !== 'viewing' && (this.role === 'viewer' || this.role === 'commenter')) {
      this.toast('You have view-only access to this document.');
      return;
    }
    this.mode = mode;
    if (mode === 'suggesting') this.rightPanel = 'review';
    this.editor?.refresh();
  }

  get reviewChanges() {
    return this.ed ? pendingChanges(this.ed.doc) : [];
  }

  get canReview() {
    return !this.collaborationFrozen && !this.printPreview && (this.role === 'owner' || this.role === 'editor');
  }

  navigateChange(direction: number) {
    const view = this.editor?.view;
    const changes = this.reviewChanges;
    if (!view || !changes.length) return;
    const position = view.state.selection.from;
    const match = direction > 0 ? changes.find(item => item.ranges[0].from > position) ?? changes[0] :
      changes.slice().reverse().find(item => item.ranges[0].from < position) ?? changes.at(-1);
    if (!match) return;
    const range = match.ranges[0];
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, range.from, range.to)).scrollIntoView());
    view.focus();
  }

  selectChange(id: string) {
    const view = this.editor?.view;
    const range = this.reviewChanges.find(item => item.change.id === id)?.ranges[0];
    if (!view || !range) return;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, range.from, range.to)).scrollIntoView());
    view.focus();
  }

  confirmAllChanges(accept: boolean) {
    if (!this.canReview || !this.reviewChanges.length) return;
    const action = accept ? 'Accept all changes' : 'Reject all changes';
    this.dialog = { kind: 'confirm', data: {
      title: action,
      message: 'Apply this decision to every pending change in the document?',
      confirm: action,
      onConfirm: () => this.resolveChange(accept),
    } };
  }

  resolveChange(accept: boolean, id?: string) {
    if (!this.canReview || !this.editor) return;
    const view = this.editor.view;
    const transaction = decideChanges(view.state, accept, id);
    if (transaction) view.dispatch(transaction);
  }

  async exportPdf() {
    if (!this.editor) return;
    if (this.reviewChanges.length) {
      this.toast('Resolve tracked changes before downloading a PDF. Use DOCX or ODT to preserve them.', 'error');
      return;
    }
    if (!window.confirm('PDF download uses standard fonts. For the closest match to the editor or full Unicode, use File → Print and select Save as PDF. Continue?')) return;
    this.headerFooterEdit = null;
    flushSync();
    try {
      const view = this.editor.view;
      const pdf = await downloadLayout(view.dom, view.state.doc.attrs.page as PageSetup, this.title);
      this.download(pdf, this.title, 'pdf');
    } catch (error) {
      this.toast(error instanceof Error ? error.message : 'The PDF could not be downloaded.', 'error');
    }
  }

  /** Opens the browser's print dialog; layout is adjusted in beginPrint/endPrint (also used for the browser's own Print menu). */
  print() {
    this.beginPrint();
    window.print();
    // Some browsers return before printing finishes and fire afterprint later; endPrint is idempotent.
    setTimeout(() => this.endPrint(), 0);
  }

  private printStyle: HTMLStyleElement | null = null;
  private savedGap = 16;

  /** Lays pages out edge to edge at 100% with the paper size set for the printer. */
  beginPrint() {
    if (!this.editor || this.printing) return;
    const ed = this.editor;
    const g = pageGeometry(ed.state.doc.attrs.page as PageSetup);
    const style = document.createElement('style');
    style.textContent = `@page { size: ${g.width}px ${g.height}px; margin: 0; }`;
    document.head.appendChild(style);
    this.printStyle = style;
    this.savedGap = ed.pagination.options.gap;
    ed.pagination.options.gap = 0;
    this.printing = true;
    document.documentElement.classList.add('fp-printing');
    ed.pagination.relayout();
    flushSync();
  }

  endPrint() {
    if (!this.printing || !this.editor) return;
    this.printing = false;
    document.documentElement.classList.remove('fp-printing');
    this.printStyle?.remove();
    this.printStyle = null;
    this.editor.pagination.options.gap = this.savedGap;
    this.editor.pagination.relayout();
  }

  setMark = setMark;
}

export function isMac() {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
}

export type { PMNode };

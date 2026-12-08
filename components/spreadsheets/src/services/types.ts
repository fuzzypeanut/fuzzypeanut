// Integration boundaries. FuzzyPeanut supplies production implementations of
// these interfaces; this app ships replaceable local adapters for development.
import type { Op, WorkbookJSON, CommentThread } from '../model/types';
import type { Workbook } from '../model/workbook';
import type { Rect } from '../engine/types';

export interface User {
  id: string;
  name: string;
  color?: string;
}

/** Who is signed in. FuzzyPeanut owns authentication; the app only reads this. */
export interface IdentityService {
  currentUser(): Promise<User>;
}

export interface DocumentInfo {
  id: string;
  title: string;
  updatedAt: number;
}

/** Workbook storage. */
export interface PersistenceService {
  list(): Promise<DocumentInfo[]>;
  load(id: string): Promise<WorkbookJSON | null>;
  save(id: string, doc: WorkbookJSON): Promise<void>;
  remove(id: string): Promise<void>;
}

export interface Presence {
  user: User;
  sheetId: string;
  row: number;
  col: number;
  range?: Rect;
}

/** A live editing session for one document. Ops are the model's serializable operations. */
export interface CollabSession {
  send(ops: Op[]): void;
  updatePresence(p: Omit<Presence, 'user'>): void;
  leave(): void;
}

export interface CollaborationHandlers {
  onOps(ops: Op[], from: User): void;
  onPresence?(all: Presence[]): void;
  canReceive?(): boolean;
  onAccess?(level:AccessLevel|null): void;
  onSnapshot?(snapshot:WorkbookJSON): void;
  rebaseCells?(ops:Extract<Op,{t:'cell'}>[],base:WorkbookJSON):boolean;
}

export interface CollaborationService {
  join(docId: string,user: User,handlers: CollaborationHandlers): CollabSession;
}

export interface Revision {
  id: string;
  docId: string;
  label: string;
  author: string;
  createdAt: number;
}

/** Named snapshots of a document. */
export interface RevisionService {
  list(docId: string): Promise<Revision[]>;
  create(docId: string, snapshot: WorkbookJSON, label: string, author: string): Promise<Revision>;
  get(docId: string, revisionId: string): Promise<WorkbookJSON | null>;
  restore?(docId: string, revisionId: string): Promise<WorkbookJSON>;
}

export type AccessLevel = 'owner' | 'editor' | 'commenter' | 'viewer';

export interface Member {
  principal: string; // user or group identifier from FuzzyPeanut
  role: AccessLevel;
}

/** Sharing and permissions. Enforcement happens on the FuzzyPeanut side; the editor adapts its UI. */
export interface SharingService {
  access(docId: string): Promise<AccessLevel>;
  members(docId: string): Promise<Member[]>;
  setMember(docId: string, principal: string, role: AccessLevel | null): Promise<void>;
}

/** Threaded cell comments. */
export interface CommentsService {
  list(sheetId: string): CommentThread[];
  add(sheetId: string, row: number, col: number, text: string): CommentThread;
  reply(sheetId: string, threadId: string, text: string): void;
  setResolved(sheetId: string, threadId: string, resolved: boolean): void;
  remove(sheetId: string, threadId: string): void;
}

export interface DiscussionMessage { id:string; author:string; text:string; createdAt:string }
export interface DiscussionThread extends DiscussionMessage { anchor:Rect; resolved:boolean; replies:DiscussionMessage[] }
export type DiscussionChange =
  | {action:'add'; sheet:string; anchor:Rect; text:string}
  | {action:'reply'; thread:string; text:string}
  | {action:'resolve'; thread:string; resolved:boolean};
export interface DiscussionsService {
  list(workbook:string,sheet:string):Promise<DiscussionThread[]>;
  change(workbook:string,change:DiscussionChange):Promise<void>;
}

export interface FidelityReport {
  /** Features that were dropped or changed. */
  lost: string[];
  /** Notes about approximations. */
  notes: string[];
}

export interface ImportResult {
  doc: WorkbookJSON;
  report: FidelityReport;
}

export interface ExportResult {
  blob: Blob;
  filename: string;
  report: FidelityReport;
}

export interface FileFormat {
  id: 'xlsx' | 'csv' | 'tsv' | 'json';
  label: string;
  extensions: string[];
  canImport: boolean;
  canExport: boolean;
}

export interface ImportExportService {
  formats: FileFormat[];
  importFile(file: File): Promise<ImportResult>;
  exportWorkbook(wb: Workbook, format: FileFormat['id'], sheetId?: string): Promise<ExportResult>;
}

type WorkbookDraft = {revision:number;content:WorkbookJSON};

/** Everything the editor needs from its host. */
export interface Services {
  native?: boolean;
  discussions?: DiscussionsService;
  localDraft?(id:string,onError:()=>void):{
    remember(snapshot:()=>WorkbookJSON):void;
    confirmed():void;
    recovery():Promise<(WorkbookDraft & {discard():Promise<void>}) | undefined>;
    revision():number|undefined;
  };
  createWorkbook?(doc: WorkbookJSON): Promise<void>;
  navigateWorkbook?(id: string): boolean;
  returnToLibrary?(): boolean;
  identity: IdentityService;
  persistence: PersistenceService;
  collaboration: CollaborationService | null;
  revisions: RevisionService;
  sharing: SharingService | null;
  files: ImportExportService;
  comments: (wb: Workbook) => CommentsService;
}

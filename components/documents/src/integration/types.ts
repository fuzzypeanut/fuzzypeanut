/**
 * Integration boundaries. FuzzyPeanut (or any host) supplies implementations of these interfaces;
 * the local adapters in ./local let the editor run and be tested on its own.
 *
 * Identity, authorization and auditing belong to the host: the editor only receives the current
 * user and the role they hold, and never decides access by itself.
 */
import type { Step } from 'prosemirror-transform';
import type { Node as PMNode } from 'prosemirror-model';
import type { CommentThread, DocContentJSON, DocumentSummary, StoredDocument } from '../model/document';

export interface UserRef {
  id: string;
  name: string;
  email?: string;
  /** Colour used for presence/cursors. */
  color?: string;
}

/* ------------------------------------------------------------ persistence */

export interface DocumentRepository {
  list(): Promise<DocumentSummary[]>;
  load(id: string): Promise<StoredDocument | null>;
  /** Creates or replaces a document. Implementations should be idempotent. */
  save(doc: StoredDocument, importedComments?: CommentThread[]): Promise<string | void>;
  remove(id: string): Promise<void>;
  discardPending?(id: string): void;
  observeRevision?(id:string, revision:number): void;
  rename?(id:string,title:string): Promise<void>;
  /** Optional: notifies when a document changes elsewhere (another tab, another client). */
  watch?(id: string, onChange: (doc: StoredDocument) => void): () => void;
}

/* -------------------------------------------------------- revision history */

export interface RevisionInfo {
  id: string;
  docId: string;
  createdAt: number;
  author: UserRef;
  /** User-given name ("Named version"); absent for automatic snapshots. */
  name?: string;
  auto: boolean;
}

export interface Revision extends RevisionInfo {
  title: string;
  content: DocContentJSON;
}

export interface RevisionService {
  list(docId: string): Promise<RevisionInfo[]>;
  get(revisionId: string): Promise<Revision | null>;
  create?(docId: string, input: { title: string; content: DocContentJSON; name?: string; auto: boolean; author: UserRef }): Promise<RevisionInfo>;
  rename?(revisionId: string, name: string | undefined): Promise<void>;
}

/* ---------------------------------------------------------------- comments */

export interface CommentsService {
  list(docId: string): Promise<CommentThread[]>;
  /** Creates or updates a thread (including its replies and resolved state). */
  saveThread(docId: string, thread: CommentThread): Promise<CommentThread | void>;
  deleteThread(docId: string, threadId: string): Promise<void>;
  /** Optional live updates from other users. */
  subscribe?(docId: string, onChange: (threads: CommentThread[]) => void): () => void;
}

/* ------------------------------------------------------ sharing/permissions */

export type Role = 'owner' | 'editor' | 'commenter' | 'viewer';
export type GeneralAccess = 'restricted' | 'organization' | 'anyone';

export interface ShareEntry {
  email: string;
  name?: string;
  role: Exclude<Role, 'owner'>;
}

export interface SharingSettings {
  owner: UserRef;
  generalAccess: GeneralAccess;
  linkRole: Exclude<Role, 'owner'>;
  entries: ShareEntry[];
}

export interface SharingService {
  get(docId: string): Promise<SharingSettings>;
  update(docId: string, settings: SharingSettings): Promise<SharingSettings>;
  /** The link people use to open the document. */
  linkFor(docId: string): string;
  /** The current user's role on the document; the editor becomes read-only for viewers/commenters. */
  roleOf(docId: string, user: UserRef): Promise<Role>;
}

/* ------------------------------------------------------------ collaboration */

/**
 * Operational collaboration follows the prosemirror-collab model: a central authority orders steps,
 * clients send their unconfirmed steps with the version they're based on and rebase on conflict.
 */
export interface CollabAuthority {
  /** Current document and version, used when joining. */
  snapshot(docId: string): Promise<{ doc: DocContentJSON; version: number }>;
  /** Steps after `version`, in order, with the client id that produced each. */
  stepsSince(docId: string, version: number): Promise<CollaborationUpdates>;
  /** Appends steps if `version` is current. Returns false when the client must pull and rebase first. */
  push(docId: string, version: number, steps: unknown[], clientID: string | number): Promise<boolean>;
  /** Called whenever new steps are available. */
  subscribe(docId: string, onSteps: () => void): () => void;
  /** Optional presence (who's here, where their cursor is). */
  presence?: PresenceChannel;
  publishSelection?(docId:string, clientId:string, version:number, anchor:number, head:number): Promise<void>;
}

export interface CollaborationUpdates {
  steps: unknown[];
  clientIDs: (string | number)[];
  version?: number;
  revision?: number;
  title?: string;
  role?: Role;
  presence?: PresenceState[];
}

export interface PresenceState {
  clientId?: string;
  user: UserRef;
  /** Selection in document positions. */
  anchor: number;
  head: number;
}

export interface PresenceChannel {
  publish(docId: string, state: PresenceState): void;
  subscribe(docId: string, onChange: (states: PresenceState[]) => void): () => void;
}

/* --------------------------------------------------------- import / export */

export interface ImportResult {
  title?: string;
  content: DocContentJSON;
  comments?: CommentThread[];
  warnings?: string[];
}

export interface ExportInput {
  title: string;
  doc: PMNode;
  comments: CommentThread[];
}

export interface DocumentFormat {
  id: string;
  label: string;
  /** File extension without the dot. */
  extension: string;
  mimeType: string;
  /** Extra accepted extensions/MIME types for the file picker. */
  accept?: string[];
  import?(file: Blob, fileName: string): Promise<ImportResult>;
  export?(input: ExportInput): Promise<Blob>;
}

/* --------------------------------------------------------------- services */

/** Everything the editor needs from its host. */
export interface DocumentServices {
  user: UserRef;
  documents: DocumentRepository;
  revisions: RevisionService;
  comments?: CommentsService;
  sharing?: SharingService;
  formats: DocumentFormat[];
  native?: boolean;
  nativeSharing?: {
    search(id:string, query:string, cursor:string|undefined, signal:AbortSignal):
      Promise<import('../../../design-system/src/RecipientPicker.svelte').RecipientPage>;
    list(id:string): Promise<(({recipient:string; groupId?:never} | {groupId:string; recipient?:never}) & {role:Exclude<Role,'owner'>;displayName?:string;disambiguator?:string})[]>;
    change(id:string, subject:{recipient:string} | {groupId:string}, role:Exclude<Role,'owner'> | null): Promise<void>;
  };
  localDraft?(id:string,onError:()=>void): import('./native/drafts').LocalDraftJournal;
  initialDocument?: string;
  documentLocation?(id: string): void;
  libraryLocation?(): void;
  /** Absent = single-user editing. */
  collaboration?: CollabAuthority;
}

export type { Step };

/**
 * Integration interfaces for the FuzzyPeanut platform.
 *
 * The editor only talks to these interfaces. Standalone builds use the local
 * adapters in ./local.ts (IndexedDB, BroadcastChannel, in-memory). A host
 * application swaps them via `configureAdapters()` before mounting the editor.
 */
import type { Patch } from 'immer';
import type { Asset, Presentation } from '../model/types';

/* ----------------------------------------------------------- persistence */

export interface DocumentSummary {
  id: string;
  title: string;
  modified: string;
  slideCount: number;
}

export interface PersistenceAdapter {
  list(): Promise<DocumentSummary[]>;
  load(id: string): Promise<Presentation | null>;
  save(doc: Presentation): Promise<void>;
  remove(id: string): Promise<void>;
}

/* ------------------------------------------------------ revision history */

export interface RevisionSummary {
  id: string;
  docId: string;
  created: string;
  label: string;
  author?: string;
  slideCount: number;
}

export interface RevisionHistoryAdapter {
  list(docId: string): Promise<RevisionSummary[]>;
  create(doc: Presentation, label: string): Promise<RevisionSummary>;
  load(docId: string, revisionId: string): Promise<Presentation | null>;
}

/* --------------------------------------------------------- collaboration */

export interface Participant {
  id: string;
  name: string;
  color: string;
}

export interface Presence {
  participant: Participant;
  slideId?: string;
  selection?: string[];
}

/** One atomic change: Immer JSON patches against the shared document. */
export interface RemoteChange {
  docId: string;
  author: string;
  patches: Patch[];
  /** Monotonic sequence assigned by the host; used for ordering/rebasing. */
  seq?: number;
}

export interface CollaborationSession {
  /** Publish a local change (already applied locally). */
  publish(patches: Patch[]): void;
  updatePresence(p: Omit<Presence, 'participant'>): void;
  leave(): void;
}

export interface CollaborationAdapter {
  join(
    docId: string,
    me: Participant,
    handlers: { onRemoteChange(change: RemoteChange): void; onPresence(all: Presence[]): void },
  ): CollaborationSession;
}

/* ------------------------------------------------------------- comments */

export interface CommentThread {
  id: string;
  docId: string;
  slideId: string;
  elementId?: string;
  resolved: boolean;
  comments: { id: string; author: string; text: string; created: string }[];
}

export interface CommentsAdapter {
  list(docId: string): Promise<CommentThread[]>;
  create(thread: Omit<CommentThread, 'id'>): Promise<CommentThread>;
  reply(threadId: string, author: string, text: string): Promise<CommentThread>;
  resolve(threadId: string, resolved: boolean): Promise<CommentThread>;
  remove(threadId: string): Promise<void>;
}

/* ------------------------------------------------- sharing & permissions */

export type Role = 'owner' | 'editor' | 'commenter' | 'viewer';

export interface Permissions {
  role: Role;
  canEdit: boolean;
  canComment: boolean;
  canShare: boolean;
  canDownload: boolean;
}

export interface SharingAdapter {
  getPermissions(docId: string): Promise<Permissions>;
  listShares(docId: string): Promise<{ principal: string; role: Role }[]>;
  share(docId: string, principal: string, role: Role): Promise<void>;
  unshare(docId: string, principal: string): Promise<void>;
}

/* --------------------------------------------------------- asset storage */

export interface AssetStore {
  /** Store binary data; returns an Asset whose `data` is a URL the renderer can load. */
  put(data: Blob, meta: { name?: string; w: number; h: number }): Promise<Asset>;
  /** Raw bytes for export. */
  bytes(asset: Asset): Promise<Uint8Array>;
}

/* -------------------------------------------------------- import/export */

export interface FidelityIssue {
  severity: 'info' | 'warning' | 'loss';
  feature: string;
  detail: string;
  slide?: number;
  count?: number;
}

export interface ImportResult {
  doc: Presentation;
  issues: FidelityIssue[];
}

export interface ExportResult {
  blob: Blob;
  filename: string;
  issues: FidelityIssue[];
}

export interface FormatHandler {
  id: string;
  label: string;
  extensions: string[];
  mime: string;
  import?(data: ArrayBuffer, name: string): Promise<ImportResult>;
  export?(doc: Presentation): Promise<ExportResult>;
}

export interface Adapters {
  persistence: PersistenceAdapter;
  revisions: RevisionHistoryAdapter;
  collaboration: CollaborationAdapter;
  comments: CommentsAdapter;
  sharing: SharingAdapter;
  assets: AssetStore;
}

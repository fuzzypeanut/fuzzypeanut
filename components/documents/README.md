# FuzzyPeanut Documents

A paginated, browser-based word processor for the FuzzyPeanut groupware suite, built with **Svelte 5, TypeScript and Vite** on top of the **ProseMirror** editing toolkit. It runs standalone (documents are kept in the browser) and is designed to be embedded in FuzzyPeanut, which supplies identity, storage, sharing and collaboration through the TypeScript interfaces described below.

Google Docs was the functional benchmark; the interface, icons, sample content and code are original.

```bash
npm install
npm run build        # → dist/ (static files, works from any path)
npm test             # unit tests (Vitest, no browser)
npm run test:e2e     # functional browser tests (Playwright + Chromium)
npm run check        # type-check Svelte + TypeScript
```

Open `dist/index.html` through any static web server. URL fragments: `#new` (blank document), `#sample` (sample report), `#doc=<id>` (a stored document).

---

## What you can do

| Area | How |
| --- | --- |
| Rich text | Bold, italic, underline, strikethrough, superscript, subscript, text colour, highlight, 14 font families, any size 1–400 pt, change case, clear formatting, paint format |
| Paragraphs | Normal text, Title, Subtitle, Heading 1–6; left/centre/right/justified; line spacing (single, 1.15, 1.5, double); space before/after; left, right and first-line indents |
| Lists | Bulleted (4 bullet styles), numbered (5 numbering styles), checklists; nesting with Tab / Shift+Tab; autoformat (`- `, `1. `, `[] `) |
| Tables | Insert from a size grid; add/delete rows and columns; merge/unmerge; header row; cell background; drag column borders to resize; Tab moves between cells |
| Images | Upload, paste or drag-and-drop; resize with 8 handles (corners keep proportions, Shift = free); in line, wrap left, wrap right, break text; alt text; reset size |
| Links | Ctrl+K dialog, link bubble (open, copy, edit, remove), unsafe `javascript:` URLs rejected |
| Pages | Real page layout with page breaks (Ctrl+Enter), paragraphs split between lines across pages; paper size (Letter, Legal, Tabloid, Statement, Executive, A3, A4, A5, B5), orientation, margins, page colour, "set as default" |
| Headers & footers | Double-click the top/bottom margin; left/centre/right slots with page number, page count, title and date fields; different first page; page numbering with start number |
| Find & replace | Ctrl+F / Ctrl+H; match case, whole words, regular expressions with `$1` groups; replace one or all (one undo step) |
| Undo / redo | Ctrl+Z, Ctrl+Y / Ctrl+Shift+Z; every command is its own step, typing is grouped; page setup and header changes are undoable |
| Clipboard | Native cut/copy/paste (keeps formatting, tables, lists, images); paste without formatting (Ctrl+Shift+V); Edit-menu clipboard items |
| Comments | Select text → Ctrl+Alt+M; reply, edit, delete, resolve, re-open; cards beside the page; "All comments" panel with open/resolved filters |
| Outline | View → Show outline; click a heading to jump |
| Word count | Tools → Word count (Ctrl+Shift+C), selection-aware; optional live count in the status bar |
| Printing | File → Print (Ctrl+P) prints pages at the document's paper size with headers and footers; File → Print preview |
| Zoom | 50–200 %, Fit; toolbar, View menu, status bar, Ctrl+Alt+= / Ctrl+Alt+− |
| Ruler | Drag the grey margin edges to change page margins; drag the blue markers for left, first-line and right indents |
| Documents | Autosave with status, New, Open, Make a copy, Rename, Delete, Import (.fpdoc, .html, .txt), Download (.fpdoc, .html, .txt, .md), version history (automatic + named versions, preview, restore) |
| Sharing | Share dialog: people and roles, general access, copy link (recorded through the sharing service) |
| Views | Editing / Viewing modes, light / dark / system theme (pages stay white), hide menus (Ctrl+Shift+F), full screen |
| Discoverability | Context menu, Help → Keyboard shortcuts (Ctrl+/), Search the menus (Alt+/) |

## Architecture

```
src/
  model/        Document model — pure data, no DOM; runs in Node
    schema.ts     ProseMirror schema (text blocks with named styles, lists, tables, images, page breaks, marks)
    page.ts       Paper sizes, margins, header/footer setup and page geometry
    document.ts   Stored format, JSON (de)serialisation and repair, comment threads
    styles.ts     Fonts, paragraph styles, spacing
    stats.ts outline.ts samples.ts
  engine/       Editing engine — ProseMirror commands and plugins
    commands.ts   All editing commands as (state, dispatch) functions (testable without a browser)
    pagination.ts Page layout plugin
    find.ts       Find & replace plugin
    comments.ts   Comment highlight plugin
    imageView.ts  Image node view with resize handles
    keymap.ts inputRules.ts collab.ts
    editor.ts     EditorController: the only object the UI uses to talk to ProseMirror
  integration/  Host boundary
    types.ts      Interfaces (persistence, revisions, comments, sharing, collaboration, formats)
    local/        Replaceable local adapters (IndexedDB, in-memory) and file formats
  commands/     Command registry (menus, toolbar, shortcuts, palette all use it) and menu structure
  state/        AppState: workflows (open/save/autosave, comments, versions, import/export, printing)
  ui/           Svelte components (title bar, menus, toolbar, ruler, canvas, panels, dialogs)
  styles/       Design tokens (light/dark), app chrome, document and print styles
```

* **The document** is a ProseMirror node tree. Page setup and headers/footers are attributes of the document node, so they're saved, undone and synchronised like any other edit.
* **Commands** are plain functions; menus, the toolbar, the context menu, shortcuts and "Search the menus" are all generated from `src/commands/registry.ts`. A new feature is a new command.
* **Pagination** (`engine/pagination.ts`): the text is one continuous editor as wide as the page's text area. After each change (in the next animation frame) the plugin measures the layout and inserts invisible spacers wherever a line would cross a page's bottom margin, pushing the rest onto the next page. Paragraphs split between lines; page breaks force a new page. Page backgrounds, headers and footers are drawn behind the text from the resulting page count. A 38-page document re-paginates in ~8 ms per keystroke.
* **Theming**: CSS custom properties in `styles/tokens.css`; `data-theme` on `<html>` switches the chrome. Document colours are separate tokens and never themed.

## Integration with FuzzyPeanut

```ts
import { mountDocuments } from './src/main';
import type { DocumentServices } from './src/integration/types';

const services: DocumentServices = {
  user: { id: 'u42', name: 'Ada Lovelace', email: 'ada@example.org' }, // from FuzzyPeanut identity
  documents: myServerRepository,   // DocumentRepository
  revisions: myRevisionService,    // RevisionService
  comments: myCommentsService,     // CommentsService
  sharing: mySharingService,       // SharingService (roles decide read-only mode)
  formats: [...builtInFormats(), myDocxFormat], // DocumentFormat[]
  collaboration: myCollabAuthority, // optional CollabAuthority
};
mountDocuments(document.getElementById('documents')!, services);
```

| Interface | Purpose | Local adapter |
| --- | --- | --- |
| `DocumentRepository` | list / load / save / remove documents, optional `watch` for external changes | `LocalDocumentRepository` (IndexedDB; notices saves from other tabs via BroadcastChannel) |
| `RevisionService` | automatic and named versions, preview, rename | `LocalRevisionService` |
| `CommentsService` | comment threads with replies and resolved state, optional live `subscribe` | `LocalCommentsService` |
| `SharingService` | people, roles, general access, link, current user's role | `LocalSharingService` (records settings; enforcement is the server's job) |
| `CollabAuthority` | prosemirror-collab style step authority + optional presence | `MemoryCollabAuthority` (in-process; tested with two concurrent clients) and `createCollabConnector` in `engine/collab.ts` |
| `DocumentFormat` | import/export converters | native `.fpdoc`, HTML, plain text, Markdown (export) |

All local adapters share a tiny `KeyValueStore` (`IndexedDbStore` or `MemoryStore`), so tests can run against memory.

## Tests

* `tests/unit` (Vitest, 45 tests): schema and JSON round-trips, HTML paste parsing (incl. Google-Docs-style wrappers and unsafe links), every editing command, lists, tables, images, links, undo/redo semantics, find & replace, statistics, outline, page geometry, all local adapters, import/export formats and two-client collaboration convergence.
* `tests/e2e` (Playwright, 21 tests): real typing and shortcuts, toolbar, menus, context menu, palette, clipboard, links, find & replace, tables, image upload/resize/wrap, pagination correctness (every line inside a page's text area), page breaks, page setup re-flow, headers/footers/page numbers, comments lifecycle, autosave + reload, download/import round-trips, version restore, outline, word count, zoom, theme, view mode, print preview, print layout, sharing, phone layout, and long-document performance.
* `src/model/samples.ts` provides the representative documents (multi-page report with tables, merged cells, images, lists, checklists, comments, page break, headers/footers; a long document generator).

The Playwright config uses Playwright's own Chromium if installed, otherwise the newest cached build, or `PLAYWRIGHT_CHROMIUM=/path/to/chrome`.

## Licensing

Runtime dependencies: `svelte` (MIT), `prosemirror-*` including `prosemirror-tables` and `prosemirror-collab` (MIT), `@lucide/svelte` icons (ISC). No web-font service, SaaS, telemetry or per-user licensing. Fonts are the user's installed fonts with metric-compatible open fallbacks (Liberation, Carlito, Caladea).

## Not supported (yet)

Being explicit about the gaps:

> This list describes the standalone editor build. The signed native application adds DOCX and ODT import and download, direct PDF download, suggesting mode with tracked review, network collaboration and enforced sharing. See [Native development candidate](#native-development-candidate) and the [verification record](../../docs/verification-documents.md).

* **Tables and images move to the next page as a whole**; a table or image taller than one page overflows the bottom margin instead of splitting across pages. No widow/orphan control or "keep with next".
* **Headers and footers are plain text** in three slots (left, centre, right) with fields; no rich formatting or images in them. One header/footer set per document (plus first page), no section breaks, columns or per-section orientation.
* **No** footnotes, table of contents, equations, drawings, bookmarks, suggestion mode / tracked changes, custom style definitions, tab-stop editing on the ruler, or a vertical ruler.
* **Image positioning** is in line, wrap left/right or break text; images can't be placed at a fixed position on the page or cropped.
* **Spelling** uses the browser's built-in checker (toggle in Tools); there is no grammar checking or dictionary management.
* **Import/export**: native `.fpdoc`, HTML and plain text import; `.fpdoc`, HTML, text and Markdown export. **No DOCX/ODT/PDF converters** are built in (PDF via Print → Save as PDF); the `DocumentFormat` interface is where FuzzyPeanut can add them.
* **Collaboration**: the interface, client connector and an in-memory authority exist and are tested, but there is no network authority and no live cursors/presence UI in the standalone build. Without a collaboration service, two tabs editing the same document will see a "Changed in another tab · Reload" notice rather than merging.
* **Sharing and permissions** are recorded by the sharing service; enforcing them, notifications and @mentions belong to FuzzyPeanut.
* **Clipboard menu items**: browsers may block reading the clipboard from a menu; the app then says to use Ctrl+V, which always works.
* **Printing** relies on the browser's print dialog and was verified in Chromium; page-size handling in other browsers' print engines may differ slightly.
* Phones can read and edit, but the interface is designed for desktop and tablets (toolbar scrolls sideways on small screens; comment cards move to the side panel).


## Native development candidate

The signed module mounts in the Shell and uses its scoped application request function. The personal Documents backend owns its PostgreSQL schema and has separate migration and runtime identities. The private API stores content and bounded PNG assets, records durable revisions and mutation receipts, and uses delegation verified by Authorization. The native browser rasterizes supported local image uploads and draws the persisted PNG through canvas. The Shell CSP stays in force. Opening a stale revision offers an explicit draft download or reload of the saved version.

From the FuzzyPeanut root, build the backend with `docker build -f components/documents/Dockerfile -t fuzzypeanut-documents:implementation .` and the frontend with `docker build -f components/documents/Web.Dockerfile -t fuzzypeanut-documents-web:implementation .`. The frontend artifact is `/dist/main.js`. Provision `fp_documents` with the existing independent database provisioner. The backend's `migrate` command takes `FP_DATABASE_URL_FILE`. Connected runtime configuration uses the existing fence-bound workload bundle, including `application.json`.

Run `bash components/documents/tests/run-backend.sh` against the isolated image. For signed composition, stage the exact OCI blobs and use `package.py BLOBS IMAGE@DIGEST FRONTEND PUBLISHER_KEY OUTPUT_MANIFEST --version RELEASE`. The default fixture key ID is `org.fuzzypeanut.documents-fixture-key`. Admit it only in the disposable Registry. Verify, approve and activate the package through the standard Registry and controller operations. The browser harness expects a synthetic account and the two disposable localhost Shell origins. Use the separate application and administration session boundaries.

[Private API](documents.openapi.json) · [License inventory and distribution obligations](LICENSING.md) · [Delivery and acceptance](https://github.com/fuzzypeanut/documents/blob/main/prds/Done/0014-documents-native.md)

### Native document library and review

The native root opens the library. Individual documents use `/document/{id}` inside the Shell application route. Older links with `#doc={id}` forward to the canonical path. The library loads 25 rows per page and supports personal, recent, shared and starred views. The document list and its search, sort and view controls sit outside the editor. Future office applications can use the same interaction with their own resource contracts. Documents has no Files dependency.

Owners select a person or group by name in the resource-scoped sharing picker. The server retains canonical IDs and rechecks eligibility on grant writes. The deployment must configure the Authorization sharing broker and its opt-in organization directory policy. Opening a shared document still requires the recipient's current organization and route authorization. Viewers can read the current version and discussion. Commenters can also participate in discussions. Editors can edit content, rename and use revision history. Owners manage grants and delete their documents. Owners can also grant access to a discoverable, approved group. The installation must admit the group IDs for the exact organization and Documents personal route in the existing Authorization group-check policy. Documents stores grants to those IDs and asks Authorization for current matches. The strongest current grant applies. Documents never stores group memberships.

Review anchors store a selection and quoted text outside the document. If the recorded range no longer matches, a unique occurrence can reattach it. Ambiguous or removed text keeps its discussion in the comments panel. Revision restore writes a new document revision. The comment service and share grants remain separate from real-time editing.

Use the signed browser fixture `node tests/library-browser.mjs {login|run|persisted}` in the isolated deployment. It uses three synthetic native account inputs under `/state`, the actual Shell and a pre-migration witness. Pass `DOCUMENTS_APP_ADDRESS` for a private ingress forward and `DOCUMENTS_APP_ORIGIN` for the corresponding configured HTTPS origin.

### Native collaboration

The existing ProseMirror collaboration connector uses a versioned Documents endpoint over the Workspace Gateway. Editing clients submit ordered steps with retry keys. The Rust service applies steps with the same schema through a bounded embedded engine and commits the new snapshot, step log, revision and Audit receipt together. Current document roles are checked under the document lock for writes. An 800 ms client poll pulls confirmed steps and short-lived cursor ranges without a separate service.

Operation replay retains up to 2,048 steps and 16 MiB of stored steps per document. Older editors can submit a revision-checked snapshot through the existing API, which resets the operation stream. An open editor rebases pending operations while retained history covers the gap. When it cannot rebase, the editor preserves the open draft for download and offers to reopen the saved version. Unsubmitted steps can rebase while the tab remains open. The tab also journals the draft content in IndexedDB using AES-GCM. An authorized editor can reopen a retained draft as a private copy or download it. The browser record contains ciphertext, a scope fingerprint and timing metadata. Recovery requires current edit access and a fresh key from Documents. Browsers can only recover edits whose local storage transaction committed. Committed steps and revision history survive a service restart.

Run `node tests/collaboration-browser.mjs {login|run|persisted}` in an isolated signed deployment with the synthetic account fixture. The test uses separate BrowserContexts for the owner and editor and exercises real sessions, PostgreSQL, Authorization and Gateway routing.

For a signed deployment, provision `draftKey` in the existing private `application.json` workload bundle. Use a generated 32-byte, unpadded base64url value and preserve it across approved workload fences and service restarts for that Documents installation. Documents derives a distinct AES-GCM key for each canonical account, organization and document. The browser imports the key as a non-extractable CryptoKey. A change to this key makes older local drafts unreadable. Distribute the group admission file through the existing Authorization configuration.

Run `node tests/collaboration-browser.mjs {group|draft|measure}` in the signed browser fixture for group role changes and withdrawal, same-browser account isolation and recovery, and sustained browser-to-peer convergence.

## Files and Mail

Documents provides the optional `org.fuzzypeanut.documents.resources` 1.0.0 capability ([contract](../../contracts/capabilities/office-resources.openapi.json)). When Files and Mail are installed after it in the same organization:

- Files can create a document from a folder, or link an existing one, and open it here.
- Mail can attach a copy of a document, directly or through its Files link.

Copies are exported only in the native `.fpdoc` format (`application/vnd.fuzzypeanut.document+json`), up to 8 MiB. Standard formats such as DOCX, ODT and PDF are available from the editor's own export, not through the capability. Every request, including each chunk of an export, rechecks the member's current access to the document, and a copy grants the recipient no access to the original. [Interoperability record](../../docs/evidence/native-interoperability-integration/README.md)

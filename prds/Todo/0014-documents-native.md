# PRD — Native Documents

Owner approved adoption of the Craft Anything Svelte 5 and ProseMirror editor. Develop on `prd/office-documents` against integrated main `56f547a`. Retain the workspace, schema, commands, typography, layout engine, host interfaces and automated regressions. Use the shared design system for host-facing controls and theme tokens. [Documents specification](../../SPECIFICATION.md#115-documents)

| Increment | Customer workflow and acceptance |
|---|---|
| 1. Personal documents | A signed native module opens through the Shell and supports creating, listing, opening, renaming and deleting private documents. A Rust API and app-owned PostgreSQL store content, assets and durable revisions. Reload and runtime restart preserve edits. Exact retries are replay-safe, stale writes get a conflict, and the editor offers a recovery copy or reload without discarding changes silently. Scope all access to the canonical actor and organization. Exercise authorized and denied browser requests through the real Gateway. Verify import limits, markup, image privacy, keyboard workflows and Chromium print/PDF output. |
| 2. Sharing and review | Enforce viewer, commenter and editor permissions on every applicable operation. Store anchored comments and replies durably. Restore creates a new revision. Use the authorized Files open and version contract when available. *Superseded (see [amendment](#amendment-2026-12-13-documents-requires-files)):* ~~Documents works independently with Files absent.~~ Test revocation, role changes, comment anchors and file permission boundaries. |
| 3. Collaboration | Connect the existing ProseMirror transaction model to an authorized durable step authority. Verify convergence, reconnect, rebasing, conflict recovery, withdrawn permissions and undo using multiple real browser sessions. No live controls before the real behavior is available. |
| 4. Interoperability | Qualify DOCX, ODT and PDF subsets with real document fixtures and explicit warnings or refusal for unsupported content. Require compatible redistribution terms for any converter and its assets. Preserve content rather than silently dropping unsupported structures. |

Track advanced pagination, section breaks, multi-page tables, advanced image positioning and tracked changes as explicit product requirements. Use measurable fixtures for page reflow, print, accessibility, large text and image-heavy documents, and concurrent editing. Keep signed packaging and application data independent. Record exact commands and qualification separately for Compose and Helm. Manual accessibility, production security, supported workload provisioning and production release remain separate gates. Persistent owner-dev deployment and main integration require coordinated authorization.

## Amendment (2026-12-13): Documents requires Files

The owner decided on 2026-12-12 ([decision register](../../docs/decisions.md#product-architecture-directive-answers-owner-directed-2026-12-12)): "Documents, Spreadsheets and Presentations keep their documents in Files and share through it. Installing an editor installs Files. Files still works on its own." This reverses the direction this PRD was written with. Before, Documents worked with Files absent and Files optionally consumed Documents' resources ([Files capabilities](../Done/files-capabilities.md)). The statements marked *Superseded* in this PRD no longer apply.

From now on:

- Documents requires Files. Installing Documents installs Files first, or is refused with `DEPENDENCY_MISSING` when Files is unavailable. Files can't be removed while Documents is installed.
- Its files are kept in Files and shared through Files' sharing. Documents itself is the editor.
- Files keeps working with no editor installed.

Changes needed elsewhere. This amendment changes no code.

- **Manifest.** `components/documents/package.py` declares `"dependencies": []` and only provides `org.example.documents.resources`. It needs a required dependency on Files (`optional: false`). Its `navigation` parent stays Files.
- **Cycle.** The manifest contract adds an optional binding only where it is acyclic ([`DEPENDENCY_CYCLE`](../../contracts/plugin-manifest.md)). Once Documents requires Files, Files' optional consumption of `org.example.documents.resources` would close a cycle, which the contract resolves by dropping the optional binding, so Files would lose its Documents view. The Files-side entry points (create, open with) should become contributions from Documents to a Files extension point under [PRD 0032](0032-cross-app-contextual-actions.md). A contribution adds no dependency edge.
- **Installer.** `DEPENDENCIES` in `tools/installer/plan.py` lists Files as depending on the editors. It must be inverted, which falls under [PRD 0022](0022-ecosystem-follow-ons.md) INST-01 in the [gap analysis](../../docs/architecture-gap-analysis.md).
- **Open owner question.** What "keep their documents in Files" means for data ownership. [Files capabilities](../Done/files-capabilities.md) and [PRD 0013](0013-files-native.md) say Files never stores editable Office content and each application keeps its own data. Until the owner answers, Documents' existing storage and sharing evidence stands, and no data is moved.

## Increment 1 review evidence

Signed `1.0.0-dev.4` was admitted and activated in isolated AMD64 Compose through the existing Registry and deployment controller. The admitted candidate was `sha256:e00a6c8b22b709314796737dbdc4c4b391e6ddb82da1939c8d46169e14919a8e`. The test deployment projected fence-bound workload credentials using the documented fixture procedure.

| Check | Result |
|---|---|
| `npm run check`, `npm test`, `npm run build`, `npm run test:e2e` | Passed with zero type diagnostics, 49 unit tests and 22 Chromium tests. |
| `node node_modules/vite/bin/vite.js build --config vite.native.config.ts` | Built the signed native module entry point. |
| `bash components/documents/tests/run-backend.sh` | Passed REST CRUD, exact replay and mismatched retry, missing and stale revision preconditions, actor and organization denial, revision history, deletion and database persistence after restart. The runner uses TLS PostgreSQL and Authorization. |
| `node components/documents/tests/native-browser.mjs` in the Compose browser fixture | Passed signed Shell navigation, create/list/open/rename/delete, image persistence after reload, autosave, stale-write recovery, history and Chromium PDF. The printed output suppresses the Shell chrome. |

Increment 1 is ready for owner review on its own branch. Helm, other browser print engines, manual accessibility and representative large-document qualification remain open. Public redistribution still requires the [notice and provenance follow-up](../../components/documents/LICENSING.md). Sharing, collaborative editing and Office format conversion remain in their approved increments. Persistent owner-dev and main integration require separate coordinated authorization.

Signed `1.0.0-dev.5` passed private controlled-development qualification on Restricted AMD64 K3s. See the [qualification record](../../docs/verification-documents.md). Increments 2–4 require their own acceptance evidence.

## Increment 2 owner review amendments

| Requirement | Acceptance evidence required |
|---|---|
| Library and navigation | Enter the application without inserting a database row. Use recent and personal views, server-side search, sorting and pagination, switch list/grid views, and create, open, rename, duplicate or delete explicitly. Open the same document from its direct URL and return to the library without losing edits. |
| Sharing | Discover explicitly shared documents in Shared with me. Test viewer, commenter and editor enforcement, canonical recipient and organization scoping, and revocation against the live authorities. Group grants depend on an approved Authorization contract for current group membership checks. |
| Review | Create anchored threads, reply, resolve, reopen and retain comments across restart. History remains durable and restoration creates a new revision under current permissions. |
| Stars | Star and unstar accessible documents privately. Verify removal from discovery after access withdrawal. |
| Integration boundaries | *Superseded (see [amendment](#amendment-2026-12-13-documents-requires-files)):* ~~Run the library and editor with Files absent.~~ Keep library interaction and native routing separate from editor internals for future adoption by Spreadsheets and Presentations. Qualify the signed build in isolation before coordinated owner-dev integration. |

Increment 2 implementation and qualification are recorded in the [Documents verification report](../../docs/verification-documents.md#increment-2-library-and-review). Group sharing remains conditional on the approved app-scoped current-membership contract.

## Increment 3 collaboration acceptance

| Requirement | Acceptance evidence required |
|---|---|
| Ordered editing | Two authenticated browser contexts edit concurrently. Both converge on the same ordered document, and edits survive workload replacement. |
| Reconnect and recovery | Buffer unconfirmed operations through a network interruption, rebase on reconnect, and show explicit recovery when the retained operation history cannot cover a draft. |
| Review and access | Live remote cursor and range decorations follow current authorized editors. Withdraw a grant while a browser is open and confirm subsequent reads, writes and presence are denied. Verify concurrent undo and redo preserve another editor's changes. |
| Durable revisions | Verify ordered operations, canonical change attribution, previous revisions and restored data with the real database. |

The [Increment 3 verification record](../../docs/verification-documents.md#increment-3-real-time-collaboration) tracks the signed Compose evidence and remaining qualification.

## Increments 2 and 3 integration gate

Qualify the actual signed package on Restricted K3s through Helm against the integrated scoped group contract. Exercise the library, direct links, individual and group role enforcement, discussion and revision durability, concurrent browser edits and peer selections, rebase, undo/redo, revocation and conflict recovery. Verify a browser-closed draft can be recovered by its original authorized account and organization, incl. negative checks from a second account and organization. Record sustained collaborative editing throughput, convergence, latency and resource observations. Owner integration remains a separate approval.

The signed Helm qualification and remaining release obligations are recorded in the [joint integration gate evidence](../../docs/verification-documents.md#increments-2-and-3-integration-gate).

### Collaboration performance follow-up

Keep the controlled K3s benchmark as a regression baseline. It measured 1.30 s p95 and 2.32 s p99 edit-to-peer visibility with three authenticated browsers and a populated document. Identify time spent in polling, Gateway and Authorization checks, rebase and commit before tuning. Record p50, p95, p99, correctness, CPU, memory and storage growth under longer mixed editing and reconnect runs with more editors and larger and image-heavy documents. Preserve current withdrawal, authorization and retry checks during tuning. These measurements and latency improvements remain release qualification and do not gate the approved private deployment.

## Increment 4 Office interoperability traceability

| Gate | Customer outcome and evidence |
|---|---|
| O1. Package safety | Open bounded DOCX and ODT packages without executing markup, fetching linked resources or loading active content. Verify archive traversal, malformed XML, external relationships, excessive compression and document bounds. |
| O2. Editable interchange | Import and export editable paragraphs, styles, character formatting, lists, indentation, tables, images, links, headers, footers, numbering and page setup. Verify paragraph and cell edits after import. Surface approximations and refuse important content that cannot be converted safely. |
| O3. PDF | Export a dedicated PDF through the existing paginated layout. Check text, links, images, paper dimensions, repeated headers and page boundaries in a PDF reader. |
| O4. Compatibility | Retain business correspondence, resume, technical report, contract, multi-page table, image-heavy, complex formatting and unsupported-feature fixtures. Test round trips with independent Office-compatible clients where available. Distinguish verified, approximated, rejected and untested features. |
| O5. Native integration | Use the existing authorized library and editor, signed packaging, assets, comments and revision history. Test import and export in isolated Docker. Do not deploy into owner-dev or integrate until authorized. |

Section breaks, advanced pagination, multi-page tables, floating objects, tracked changes and comment interchange retain explicit acceptance gates.

The [Increment 4 verification record](../../docs/verification-documents.md#increment-4-first-interoperability-slice) tracks the implemented subset and all remaining gates.

The [PDF and review interoperability evidence](../../docs/verification-documents.md#increment-4-pdf-review-comments-and-tracked-text-conversion) records the qualified conversion subset. Full tracked-review interchange, section-specific layouts, advanced table pagination and broader fidelity qualification remain explicit requirements.

## Native tracked review acceptance

| Gate | Required evidence |
|---|---|
| R1 editing and review | Existing editors can switch between editing and suggesting. Suggested inline insertions and deletions retain their author, time and text. Reviewers can navigate, accept or reject one or all pending changes. Unsupported edits report an explicit boundary. |
| R2 persistence and permissions | Review state persists with document and revision content. Viewers and commenters retain existing read and comment rights. Only current authorized owners and editors propose or resolve changes. The authority rejects forged new actor attribution. |
| R3 collaboration | Review changes and decisions converge through the existing ordered transaction model. Verify concurrent sessions, reload, reconnect, undo and permission withdrawal. |
| R4 Office interchange | DOCX and ODT preserve editable changes for the supported subset. Unsupported revisions stop with a diagnostic and an original-file recovery option. No implicit accept or reject during conversion. |

The qualified development checkpoint is `documents/1.0.0-dev.13` at `e79c259`. Section-specific layouts, threaded comment interchange, font fidelity and broader compatibility remain separately tracked under Increment 4.

The [native tracked review evidence](../../docs/verification-documents.md#native-tracked-review) records the verified subset, the independent Writer fixtures, and the remaining integration gates.

Documents Increment 4 entered private controlled development on local main at `c5c2b71`. Additional feature expansion is frozen. The [live integration evidence](../../docs/verification-documents.md#documents-dev14-in-persistent-owner-dev) preserves the Office fidelity, accessibility, licensing, security and production qualification obligations.

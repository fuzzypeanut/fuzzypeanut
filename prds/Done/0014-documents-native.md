# PRD — Native Documents

Status: **Increment 1 done.** This PRD holds the shared Documents context and Increment 1. Done: [0014-2 sharing and review](0014-2-documents-sharing-and-review.md), [0014-3 collaboration](0014-3-documents-collaboration.md) and [0014-4 Office interoperability, first slices](0014-4-documents-office-interoperability.md). Open: [PRD 0049](../Todo/0049-documents-office-fidelity.md) (the remaining Office fidelity requirements) and [PRD 0043](../Todo/0043-office-editors-require-files.md) (Documents requires Files).

Owner approved adoption of the Craft Anything Svelte 5 and ProseMirror editor. Develop on `prd/office-documents` against integrated main `56f547a`. Retain the workspace, schema, commands, typography, layout engine, host interfaces and automated regressions. Use the shared design system for host-facing controls and theme tokens. [Documents specification](../../SPECIFICATION.md#115-documents)

| Increment | Customer workflow and acceptance |
|---|---|
| 1. Personal documents | A signed native module opens through the Shell and supports creating, listing, opening, renaming and deleting private documents. A Rust API and app-owned PostgreSQL store content, assets and durable revisions. Reload and runtime restart preserve edits. Exact retries are replay-safe, stale writes get a conflict, and the editor offers a recovery copy or reload without discarding changes silently. Scope all access to the canonical actor and organization. Exercise authorized and denied browser requests through the real Gateway. Verify import limits, markup, image privacy, keyboard workflows and Chromium print/PDF output. |
| 2. Sharing and review | Enforce viewer, commenter and editor permissions on every applicable operation. Store anchored comments and replies durably. Restore creates a new revision. Use the authorized Files open and version contract when available. *Superseded (see [amendment](#amendment-2026-12-13-documents-requires-files)):* ~~Documents works independently with Files absent.~~ Test revocation, role changes, comment anchors and file permission boundaries. |
| 3. Collaboration | Connect the existing ProseMirror transaction model to an authorized durable step authority. Verify convergence, reconnect, rebasing, conflict recovery, withdrawn permissions and undo using multiple real browser sessions. No live controls before the real behavior is available. |
| 4. Interoperability | Qualify DOCX, ODT and PDF subsets with real document fixtures and explicit warnings or refusal for unsupported content. Require compatible redistribution terms for any converter and its assets. Preserve content rather than silently dropping unsupported structures. |

Track advanced pagination, section breaks, multi-page tables, advanced image positioning and tracked changes as explicit product requirements. Use measurable fixtures for page reflow, print, accessibility, large text and image-heavy documents, and concurrent editing. Keep signed packaging and application data independent. Record exact commands and qualification separately for Compose and Helm. Manual accessibility, production security, supported workload provisioning and production release remain separate gates. Persistent owner-dev deployment and main integration require coordinated authorization.

## Amendment (2026-12-13): Documents requires Files

The owner decided on 2026-12-12 that Documents, Spreadsheets and Presentations keep their documents in Files and share through it, and that installing an editor installs Files ([decision register](../../docs/decisions.md#product-architecture-directive-answers-owner-directed-2026-12-12)). The statements marked *Superseded* in this PRD no longer apply. The manifest, cycle, installer and data-ownership work this needs for all three editors is [PRD 0043](../Todo/0043-office-editors-require-files.md).

## Increment 1 review evidence

Signed `1.0.0-dev.4` was admitted and activated in isolated AMD64 Compose through the existing Registry and deployment controller. The admitted candidate was `sha256:e00a6c8b22b709314796737dbdc4c4b391e6ddb82da1939c8d46169e14919a8e`. The test deployment projected fence-bound workload credentials using the documented fixture procedure.

| Check | Result |
|---|---|
| `npm run check`, `npm test`, `npm run build`, `npm run test:e2e` | Passed with zero type diagnostics, 49 unit tests and 22 Chromium tests. |
| `node node_modules/vite/bin/vite.js build --config vite.native.config.ts` | Built the signed native module entry point. |
| `bash components/documents/tests/run-backend.sh` | Passed REST CRUD, exact replay and mismatched retry, missing and stale revision preconditions, actor and organization denial, revision history, deletion and database persistence after restart. The runner uses TLS PostgreSQL and Authorization. |
| `node components/documents/tests/native-browser.mjs` in the Compose browser fixture | Passed signed Shell navigation, create/list/open/rename/delete, image persistence after reload, autosave, stale-write recovery, history and Chromium PDF. The printed output suppresses the Shell chrome. |

Increment 1 is ready for owner review on its own branch. Helm, other browser print engines, manual accessibility and representative large-document qualification remain open. Public redistribution still requires the [notice and provenance follow-up](https://github.com/fuzzypeanut/documents/blob/8a8831d430ca78feb6031080da60c88a04ff9696/LICENSING.md). Sharing, collaborative editing and Office format conversion remain in their approved increments. Persistent owner-dev and main integration require separate coordinated authorization.

Signed `1.0.0-dev.5` passed private controlled-development qualification on Restricted AMD64 K3s. See the [qualification record](../../docs/verification-documents.md). Increments 2–4 require their own acceptance evidence.

# Native Presentations

## Increment 1 acceptance

| Requirement | Verification |
|---|---|
| Editor adoption | Preserve the original native Svelte editor and playback. Test text, object geometry, grouping, ordering, masters, media, charts, tables, notes, transitions, and undo. |
| Personal library | Start in the library with no write. Verify recent, search, sort, pagination, list and grid with real slide thumbnails, and creation, navigation, rename, duplication, and deletion in both themes. |
| Persistence | Own PostgreSQL data. Store image assets separately from slide changes. Autosave bounded changes through the current Gateway. Test retry, stale revisions, recovery and durable revision history across restart. |
| Access | Enforce signed delegation and organization and actor scope before returning metadata or data. Record mutations in platform Audit. Exercise withdrawal and cross-tenant denial. |
| Same-origin activation | Ensure inert imported text, styles, archives and assets. Deliver dependency and font notices and assess advisories before signing. |
| Qualification | Admit and run the actual signed package on isolated Compose and Restricted K3s. Record large-deck editing and storage measurements and distinguish internal file round trips from external client results. |

## Subsequent increments

1. Sharing and review. Add individual and group grants with viewer, commenter and editor roles. Anchor comments to stable slide and object IDs. Verify grant withdrawal, redaction and audit.
2. Collaborative editing. Add ordered incremental operations and conflict handling for simultaneous editors. Qualify reconnect, retry, replay and secure offline draft recovery. Keep application authorization authoritative.
3. Interoperability and Files. Qualify documented PowerPoint and OpenDocument subsets in actual external clients. *Superseded (see [amendment](#amendment-2026-12-13-presentations-requires-files)):* ~~Bind presentations and versions through the agreed Files contracts when available. Keep personal workflows independent of Files.~~ Presentations are kept in Files and shared through it.

## Amendment (2026-12-13): Presentations requires Files

The owner decided on 2026-12-12 ([decision register](../../docs/decisions.md#product-architecture-directive-answers-owner-directed-2026-12-12)): "Documents, Spreadsheets and Presentations keep their documents in Files and share through it. Installing an editor installs Files. Files still works on its own." This reverses the direction this PRD was written with. Before, Presentations worked with Files absent and Files optionally consumed Presentations' resources ([Files capabilities](../Done/files-capabilities.md)). The statements marked *Superseded* in this PRD no longer apply.

From now on:

- Presentations requires Files. Installing Presentations installs Files first, or is refused with `DEPENDENCY_MISSING` when Files is unavailable. Files can't be removed while Presentations is installed.
- Its files are kept in Files and shared through Files' sharing. Presentations itself is the editor.
- Files keeps working with no editor installed.

Changes needed elsewhere. This amendment changes no code.

- **Manifest.** `components/presentations/package.py` declares `"dependencies": []` and only provides `org.example.presentations.resources`. It needs a required dependency on Files (`optional: false`). Its `navigation` parent stays Files.
- **Cycle.** The manifest contract adds an optional binding only where it is acyclic ([`DEPENDENCY_CYCLE`](../../contracts/plugin-manifest.md)). Once Presentations requires Files, Files' optional consumption of `org.example.presentations.resources` would close a cycle, which the contract resolves by dropping the optional binding, so Files would lose its Presentations view. The Files-side entry points (create, open with) should become contributions from Presentations to a Files extension point under [PRD 0032](0032-cross-app-contextual-actions.md). A contribution adds no dependency edge.
- **Installer.** `DEPENDENCIES` in `tools/installer/plan.py` lists Files as depending on the editors. It must be inverted, which falls under [PRD 0022](0022-ecosystem-follow-ons.md) INST-01 in the [gap analysis](../../docs/architecture-gap-analysis.md).
- **Open owner question.** What "keep their documents in Files" means for data ownership. [Files capabilities](../Done/files-capabilities.md) and [PRD 0013](0013-files-native.md) say Files never stores editable Office content and each application keeps its own data. Until the owner answers, Presentations' existing storage and sharing evidence stands, and no data is moved.

## Outstanding qualification

| Obligation | Remaining evidence |
|---|---|
| Dependency vulnerability advisories | Complete review of the pinned dependency graph using an approved advisory process. External metadata submission remains subject to approval. |
| PowerPoint and Impress fidelity | Qualify imported and exported files with the actual products across the documented subsets. |
| Public redistribution | Verify the adopted source license and shipped binary, dependency and font notices before public distribution. |
| Cross-window presenter synchronization | Exercise authenticated presenter and audience windows, reconnect and session expiry through the native Shell. |
| Accessibility | Complete keyboard, assistive technology and contrast qualification across editor and playback. |
| Sustained enterprise performance | Measure concurrent editing and opening, representative rich decks, long-running storage growth and recovery. |
| Production release | Complete the applicable recovery, security and release gates. |

The owner authorized the workspace correction and Increments 2 and 3. Review qualification is tracked in the [verification record](../../docs/verification-presentations.md#workspace-and-collaboration).

## Owner review acceptance

| Scope | Verification |
|---|---|
| Shell and library | Open a stable editor link in light and dark Shell themes, switch themes while editing, and switch applications and return. Verify navigation, organization and account controls remain visible, slide colors stay fixed, and the viewport has no horizontal overflow. Inspect both screenshots. |
| Sharing and review | Read and write as an owner, reader, commenter and editor. Verify individual, group and tenant boundaries, immediate withdrawal, stable slide and object anchors, replies, resolution and restoration after restart. |
| Collaboration | With multiple authenticated clients, edit separate slides and objects, reject overlapping changes safely, propagate presence and selections, and preserve per-user undo, reconnect and authorized offline recovery. Verify presenter and audience remain synchronized. |
| Release | Exercise these flows with signed applications in isolated Compose and Restricted K3s. Keep persistent owner-dev and local main outside the deployment. |

## Owner-approved Office interoperability

| Scope | Acceptance evidence |
|---|---|
| PPTX | Retain separate editable masters, layouts and objects. Verify native import, an edit, and subsequent export with independent client evidence. |
| ODP | Retain editable objects and supported chart data, notes, page settings and groups. Verify with an independent client and record fidelity changes. |
| PDF | Export selectable text, vector geometry and embedded picture objects at the slide dimensions. Report unsupported output features. |
| Preservation | Run archive and external-content regressions and existing native editor checks. Keep this work after the qualified dev.6 commit. |


## Controlled-development freeze

The owner approved integration of the combined dev.7 release into persistent
owner-dev. Additional Presentations feature development is frozen after
integration. The outstanding Office compatibility, licensing, dependency
advisory, accessibility and production checks remain open.
[Combined owner-dev verification](../../docs/verification-presentations.md#combined-owner-dev-integration)

## Files resource capability

Owner approved implementation on `aaf12b9`. Consume the common Office resource contract from `8f668ba` byte for byte and qualify against Files `3f2e9fa`. The existing Presentations application remains the authority for deck contents, sharing and revisions. Sharing through Files and data ownership are now subject to the [amendment](#amendment-2026-12-13-presentations-requires-files) and its open owner question.

| Acceptance | Verification |
| --- | --- |
| Discover, create, organize and open an authorized deck | Actual signed Files and native editor in Compose |
| Round-trip an editable presentation with formatting, notes and assets | Native fixture plus signed Files export and import |
| Enforce transfer bounds, checksums, tenant scope and current grants | Provider tests and signed requests before and after withdrawal |
| Attribute successful creates, imports and exports | Platform Audit ledger with the canonical member and deck ID |
| Preserve the native application and package contracts | Existing backend, frontend and signed manifest regression checks |

[Signed Compose evidence and remaining integration gates](../../docs/evidence/presentations-files-provider/README.md).

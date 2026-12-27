# Native Presentations

Status: **Done** (definition of done, 2026-12-13). Keeping presentations in Files is [PRD 0043](../Todo/0043-office-editors-require-files.md). This PRD holds the shared Presentations context and Increment 1. Done: [0016-2 workspace, sharing and review](0016-2-presentations-sharing-and-review.md), [0016-3 collaborative editing](0016-3-presentations-collaboration.md) and [0016-4 Office interoperability and the Files resource provider](0016-4-presentations-office-interoperability.md). The outstanding qualification below is release or manual work: production, licensing, advisories, performance and the presenter session-expiry check are in [PRD 0061](../Todo/0061-foundation-release-qualification.md); PowerPoint fidelity and screen-reader review are on the [owner checklist](../../docs/owner-checklist.md).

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

2. Sharing and review ([0016-2](0016-2-presentations-sharing-and-review.md)). Add individual and group grants with viewer, commenter and editor roles. Anchor comments to stable slide and object IDs. Verify grant withdrawal, redaction and audit.
3. Collaborative editing ([0016-3](0016-3-presentations-collaboration.md)). Add ordered incremental operations and conflict handling for simultaneous editors. Qualify reconnect, retry, replay and secure offline draft recovery. Keep application authorization authoritative.
4. Interoperability and Files ([0016-4](0016-4-presentations-office-interoperability.md)). Qualify documented PowerPoint and OpenDocument subsets in actual external clients. *Superseded (see [amendment](#amendment-2026-12-13-presentations-requires-files)):* ~~Bind presentations and versions through the agreed Files contracts when available. Keep personal workflows independent of Files.~~ Presentations are kept in Files and shared through it.

## Amendment (2026-12-13): Presentations requires Files

The owner decided on 2026-12-12 that Documents, Spreadsheets and Presentations keep their documents in Files and share through it, and that installing an editor installs Files ([decision register](../../docs/decisions.md#product-architecture-directive-answers-owner-directed-2026-12-12)). The statements marked *Superseded* in this PRD no longer apply. The manifest, cycle, installer and data-ownership work this needs for all three editors is [PRD 0043](../Todo/0043-office-editors-require-files.md).

## Outstanding qualification

| Obligation | Remaining evidence |
|---|---|
| Dependency vulnerability advisories | Reviewed on 2026-12-27 for `1.0.0-dev.14` (`655b810`) with Trivy, which matches a downloaded database locally: no npm finding. One Rust finding, CVE-2023-49092 in `rsa` 0.9.10, is only in `Cargo.lock`: `cargo tree --locked -i rsa --target all --all-features` shows that no build includes it. Repeat for each release. External metadata submission remains subject to approval. |
| PowerPoint and Impress fidelity | Qualify imported and exported files with the actual products across the documented subsets. |
| Public redistribution | Verify the adopted source license and shipped binary, dependency and font notices before public distribution. |
| Cross-window presenter synchronization | Exercise authenticated presenter and audience windows, reconnect and session expiry through the native Shell. |
| Accessibility | Complete keyboard, assistive technology and contrast qualification across editor and playback. |
| Sustained enterprise performance | Measure concurrent editing and opening, representative rich decks, long-running storage growth and recovery. |
| Production release | Complete the applicable recovery, security and release gates. |

The owner authorized the workspace correction and Increments 2 and 3. Review qualification is tracked in the [verification record](../../docs/verification-presentations.md#workspace-and-collaboration).

## Controlled-development freeze

The owner approved integration of the combined dev.7 release into persistent
owner-dev. Additional Presentations feature development is frozen after
integration. The outstanding Office compatibility, licensing, dependency
advisory, accessibility and production checks remain open.
[Combined owner-dev verification](../../docs/verification-presentations.md#combined-owner-dev-integration)

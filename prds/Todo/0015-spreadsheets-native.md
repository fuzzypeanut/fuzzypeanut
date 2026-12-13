# Native Spreadsheets

Baseline `e621a79`. Adopt the owner-supplied Svelte 5 and TypeScript editor, sparse workbook model and canvas grid. Keep the workbook computation engine separate from the UI. Increment 1 delivers private personal workbooks with independent Rust persistence. No external Office service, cross-app storage or production release. *Superseded (see [amendment](#amendment-2026-12-13-spreadsheets-requires-files)):* later increments keep workbooks in Files.

| Gate | Acceptance and verification |
| --- | --- |
| S1 Library | In the signed native Shell, the default route shows a searchable, paginated personal library. Create, open, rename, duplicate and delete via browser. Library navigation never auto-creates a workbook. Stable direct editor URLs reopen the same workbook. Verify light and dark themes against the Documents library pattern. |
| S2 Editing | Keep model and renderer, formatting, charts, validation, clipboard and undo/redo. Re-run prototype unit and browser coverage. Independently exercise finance, date systems, rounding, reference updates, cycles and errors. Reject unsupported or unqualified semantics explicitly. |
| S3 Durability | Rust and app-owned PostgreSQL persist versioned workbooks and attributed snapshots. Require revision preconditions. Make retries idempotent and recover conflicts without dropping local edits. Demonstrate persistence after workload restart. |
| S4 Authorization and audit | Require current Gateway delegation and Authorization decision. Owner/organization scope every operation including listing, history and replay. Exercise denied actor/org requests in the live deployment, and verify durable Audit attribution. |
| S5 Same-origin safety | Bound documents and computation, validate workbook structures, disallow active markup and unsafe CSS, harden clipboard and file IO against untrusted input, and avoid app globals and unowned browser state. Verify a representative malicious or oversized input fails safely. Track manual assistive technology and broader release obligations separately. |
| S6 Qualification | Record dependency and asset rights and notices. Stage the signed package via Registry, deploy it through the production-intended controller on Restricted K3s with the Helm Shell, and verify from authenticated Chromium. Record representative open, edit-to-save and resource measurements. Inspect the editor and library in both themes. No owner-dev changes or main integration before review. |

Increment 2 adds real server-enforced sharing, scoped groups, comments and review. Increment 3 adds transaction ordering, cursor presence, reconnect, conflict handling and real multi-user verification. Persist ordinary edits as versioned workbook mutations, independently of full workbook size. Create periodic snapshots and compact the mutation log after a verified, durable snapshot. Test deterministic reconstruction with replay, crash recovery across compaction, authorization checks and reconnect from an older revision. Measure transmitted bytes and sustained concurrent edits on populated enterprise-sized workbooks. Increment 4 adds broader Office fidelity and independent client fixtures. Foreign XLSX date systems, macro/external content, unsupported formula behavior and data loss reporting are explicit interoperability requirements.

The current 4 MiB Gateway request limit is accepted temporarily for private Increment 1. Verify the editor visibly reports an oversized snapshot, retains a complete local recovery copy, and leaves the previous server revision and history intact. Keep the shared Gateway limit in place. Coordinated integration, when authorized, will use the existing unified owner-contacts organization.

The [engineering assessment](../../docs/verification-spreadsheets.md) traces prototype checks to these gates.

## Amendment (2026-12-13): Spreadsheets requires Files

The owner decided on 2026-12-12 ([decision register](../../docs/decisions.md#product-architecture-directive-answers-owner-directed-2026-12-12)): "Documents, Spreadsheets and Presentations keep their documents in Files and share through it. Installing an editor installs Files. Files still works on its own." This reverses the direction this PRD was written with. Before, Spreadsheets worked with Files absent and Files optionally consumed Spreadsheets' resources ([Files capabilities](../Done/files-capabilities.md)). The statements marked *Superseded* in this PRD no longer apply.

From now on:

- Spreadsheets requires Files. Installing Spreadsheets installs Files first, or is refused with `DEPENDENCY_MISSING` when Files is unavailable. Files can't be removed while Spreadsheets is installed.
- Its files are kept in Files and shared through Files' sharing. Spreadsheets itself is the editor.
- Files keeps working with no editor installed.

Changes needed elsewhere. This amendment changes no code.

- **Manifest.** `components/spreadsheets/package.py` declares `"dependencies": []` and only provides `org.example.spreadsheets.resources`. It needs a required dependency on Files (`optional: false`). Its `navigation` parent stays Files.
- **Cycle.** The manifest contract adds an optional binding only where it is acyclic ([`DEPENDENCY_CYCLE`](../../contracts/plugin-manifest.md)). Once Spreadsheets requires Files, Files' optional consumption of `org.example.spreadsheets.resources` would close a cycle, which the contract resolves by dropping the optional binding, so Files would lose its Spreadsheets view. The Files-side entry points (create, open with) should become contributions from Spreadsheets to a Files extension point under [PRD 0032](0032-cross-app-contextual-actions.md). A contribution adds no dependency edge.
- **Installer.** `DEPENDENCIES` in `tools/installer/plan.py` lists Files as depending on the editors. It must be inverted, which falls under [PRD 0022](0022-ecosystem-follow-ons.md) INST-01 in the [gap analysis](../../docs/architecture-gap-analysis.md).
- **Open owner question.** What "keep their documents in Files" means for data ownership. [Files capabilities](../Done/files-capabilities.md) and [PRD 0013](0013-files-native.md) say Files never stores editable Office content and each application keeps its own data. Until the owner answers, Spreadsheets' existing storage and sharing evidence stands, and no data is moved.

## Approved Increments 2 and 3

| Gate | Acceptance | Verification |
| --- | --- | --- |
| S7 Sharing and discovery | Individual and existing Authorization group grants enforce owner, viewer, commenter and editor access. Shared with me, Recent and Starred filter records before returning metadata. Withdrawal changes all subsequent checks. | Two tenants and multiple authenticated sessions exercise visible lists, direct links, mutation denials and withdrawal. |
| S8 Review | Persist cell and range threads, replies and resolution. Restoring history creates a new attributed revision. | Open, comment, reply, resolve and restore from browser sessions, including persistence after restart. |
| S9 Incremental durability | Bounded revision-aware cell, range, format and worksheet operations have stable identifiers, snapshots and safe compaction. Resumable loading/import supports workbooks above 4 MiB through the existing Gateway. | Check request bytes, replay, restart, conflict recovery and import interruption. Confirm previously saved workbooks open and retain formulas. |
| S10 Collaboration | Live selections, concurrent edits, deterministic recalculation, explicit overlap/structural conflicts, reconnect, per-user undo/redo and account/organization-isolated draft recovery. | Verify with multiple authenticated browsers on isolated Compose and Restricted K3s. Measure sustained latency, calculation, memory and large-workbook loading. |
| S11 Visual and release | Align library with Documents and show actual previews where practical. Keep the accepted editor and existing Office and formula coverage. | Inspect both themes and narrow layout. Repeat calculation and XLSX suites and signed target checks. Integration and persistent owner-dev deployment require coordinated authorization. |

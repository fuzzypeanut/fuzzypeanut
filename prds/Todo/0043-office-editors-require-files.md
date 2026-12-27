# PRD 0043 — Office editors require Files

Status: **Not started.** This PRD gathers the identical amendments that were added on 2026-12-13 to the [Documents](https://github.com/fuzzypeanut/documents/blob/main/prds/Done/0014-documents-native.md#amendment-2026-12-13-documents-requires-files), [Spreadsheets](https://github.com/fuzzypeanut/spreadsheets/blob/main/prds/Done/0015-spreadsheets-native.md#amendment-2026-12-13-spreadsheets-requires-files) and [Presentations](https://github.com/fuzzypeanut/presentations/blob/main/prds/Done/0016-presentations-native.md#amendment-2026-12-13-presentations-requires-files) PRDs. It closes divergence D-3 of the [architecture gap analysis](../../docs/architecture-gap-analysis.md#2-divergences-verified).

## Decision

The owner decided on 2026-12-12 ([decision register](../../docs/decisions.md#product-architecture-directive-answers-owner-directed-2026-12-12)): "Documents, Spreadsheets and Presentations keep their documents in Files and share through it. Installing an editor installs Files. Files still works on its own." This reverses the direction the editor PRDs were written with. Before, each editor worked with Files absent and Files optionally consumed the editors' resources ([Files capabilities](../Done/files-capabilities.md)).

From now on, for each of the three editors:

- The editor requires Files. Installing it installs Files first, or is refused with `DEPENDENCY_MISSING` when Files is unavailable. Files can't be removed while an editor is installed.
- Its files are kept in Files and shared through Files' sharing. The application itself is the editor.
- Files keeps working with no editor installed.

## Changes needed

- **Manifests.** [Documents](https://github.com/fuzzypeanut/documents/blob/main/package.py), [Spreadsheets](https://github.com/fuzzypeanut/spreadsheets/blob/main/package.py) and [Presentations](https://github.com/fuzzypeanut/presentations/blob/main/package.py) declare `"dependencies": []` and only provide `org.fuzzypeanut.<editor>.resources`. Each needs a required dependency on Files (`optional: false`). The `navigation` parent stays Files.
- **Cycle.** The manifest contract adds an optional binding only where it is acyclic ([`DEPENDENCY_CYCLE`](../../contracts/plugin-manifest.md)). Once an editor requires Files, Files' optional consumption of that editor's resources would close a cycle, which the contract resolves by dropping the optional binding, so Files would lose that editor's view. The Files-side entry points (create, open with) should become contributions from each editor to a Files extension point under [PRD 0042](../Done/0042-cross-app-contextual-actions.md). A contribution adds no dependency edge.
- **Installer.** `DEPENDENCIES` in `tools/installer/plan.py` lists Files as depending on the editors. It must be inverted. The [gap analysis](../../docs/architecture-gap-analysis.md#5-proposed-prd-changes) places this under [PRD 0053](0053-ecosystem-follow-ons.md) INST-01, which replaces the hardcoded list with a selection resolved from manifests. Inverting the existing list is a small edit and lands with this PRD, so 0043 does not wait for INST-01.
- **Open owner question.** What "keep their documents in Files" means for data ownership. [Files capabilities](../Done/files-capabilities.md) and the [Files PRD](https://github.com/fuzzypeanut/files/blob/main/prds/Done/0013-files-native.md) say Files never stores editable Office content and each application keeps its own data. Until the owner answers, each editor's existing storage and sharing evidence stands, and no data is moved.

## Dependencies

- [PRD 0042](../Done/0042-cross-app-contextual-actions.md) for the Files-side entry points.
- The owner's answer to the data-ownership question above, before any data moves.

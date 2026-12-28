# PRD 0043 — Office editors require Files

Status: **Done** (2026-12-28, [definition of done](../README.md#conventions)). Implemented in Files, the three editors and this repository, with [hosted qualification](#hosted-qualification-at-8dfe05d-2026-12-27-amd64) on AMD64. The data-ownership answer is provisional; confirming it is on the [owner checklist](../../docs/owner-checklist.md). ARM64 qualification waits for stable 1.0 (issue #246). This PRD gathers the identical amendments that were added on 2026-12-13 to the [Documents](https://github.com/fuzzypeanut/documents/blob/main/prds/Done/0014-documents-native.md#amendment-2026-12-13-documents-requires-files), [Spreadsheets](https://github.com/fuzzypeanut/spreadsheets/blob/main/prds/Done/0015-spreadsheets-native.md#amendment-2026-12-13-spreadsheets-requires-files) and [Presentations](https://github.com/fuzzypeanut/presentations/blob/main/prds/Done/0016-presentations-native.md#amendment-2026-12-13-presentations-requires-files) PRDs. It closes divergence D-3 of the [architecture gap analysis](../../docs/architecture-gap-analysis.md#2-divergences-verified).

## Decision

The owner decided on 2026-12-12 ([decision register](../../docs/decisions.md#product-architecture-directive-answers-owner-directed-2026-12-12)): "Documents, Spreadsheets and Presentations keep their documents in Files and share through it. Installing an editor installs Files. Files still works on its own." This reverses the direction the editor PRDs were written with. Before, each editor worked with Files absent and Files optionally consumed the editors' resources ([Files capabilities](files-capabilities.md)).

From now on, for each of the three editors:

- The editor requires Files. Installing it installs Files first, or is refused with `DEPENDENCY_MISSING` when Files is unavailable. Files can't be removed while an editor is installed.
- Its files are kept in Files and shared through Files' sharing. The application itself is the editor.
- Files keeps working with no editor installed.

## Original gaps

This section describes the state before this PRD. The decision on data ownership at the end still applies.

- **Manifests.** [Documents](https://github.com/fuzzypeanut/documents/blob/main/package.py), [Spreadsheets](https://github.com/fuzzypeanut/spreadsheets/blob/main/package.py) and [Presentations](https://github.com/fuzzypeanut/presentations/blob/main/package.py) declared `"dependencies": []` and only provided `org.fuzzypeanut.<editor>.resources`. Each needed a required dependency on Files (`optional: false`). The `navigation` parent stays Files.
- **Cycle.** The manifest contract adds an optional binding only where it is acyclic ([`DEPENDENCY_CYCLE`](../../contracts/plugin-manifest.md)). Once an editor required Files, Files' optional consumption of that editor's resources would have closed a cycle, which the contract resolves by dropping the optional binding, so Files would have lost that editor's view. The Files-side entry points (create, open with) had to become contributions from each editor to a Files extension point under [PRD 0042](0042-cross-app-contextual-actions.md). A contribution adds no dependency edge.
- **Installer.** `DEPENDENCIES` in `tools/installer/plan.py` listed Files as depending on the editors. It had to be inverted. The [gap analysis](../../docs/architecture-gap-analysis.md#5-proposed-prd-changes) places this under [PRD 0053](../Todo/0053-ecosystem-follow-ons.md) INST-01, which replaces the hardcoded list with a selection resolved from manifests. Inverting the existing list was a small edit that landed with this PRD, so 0043 did not wait for INST-01.
- **Data ownership (provisional answer, 2026-12-27).** What "keep their documents in Files" means for data ownership was left open. [Files capabilities](files-capabilities.md) and the [Files PRD](https://github.com/fuzzypeanut/files/blob/main/prds/Done/0013-files-native.md) say Files never stores editable Office content and each application keeps its own data. Provisionally that rule stands. Each editor keeps its content, versions and grants. Files lists, creates and links those items through the editor's authorized resource interface, and stores only references. Sharing a Files folder grants no access to an editor item linked in it. This is the restrictive choice: no data moves and no grant widens. If the owner later wants content or grants to move into Files, that is a new PRD with its own migration.

## Dependencies

- [PRD 0042](0042-cross-app-contextual-actions.md) for the Files-side entry points.
- The owner may confirm or replace the provisional data-ownership answer above. No data moves before that.

## Qualification of the standalone editors

| Requirement | Acceptance | Evidence |
| --- | --- | --- |
| Editor prerequisite | Each independently signed Office release must require Files. No intent may be created for an editor before Files activates. A compatible Files release allows all three. | Signed package set, Registry dependency resolution and Files interoperability driver |
| Independent Files | Files works with no installed editor. Each activated editor contributes one action to the Files extension point without a reverse capability dependency. | Registry catalog snapshots before and after each activation, Files browser checks |
| Administration | An administrator sees the three required consumers before disabling Files. Source and admitted installation failures explain missing dependencies. Removal stays blocked while an editor remains installed. | Shell tests, administrative Chromium and Registry PostgreSQL lifecycle checks |
| Upgrade | Restore the unchanged editors after replacing Files and the unchanged Calendar after replacing Contacts. | PRD 0051 installer and controlled upgrade drivers on both targets |
| Ownership | Existing editor content and permissions are unchanged. Files stores references only. | No storage or grant migration in any of the five repositories |

## Local integration evidence

The standalone package inputs use Files `1.0.0-dev.16`, Documents `1.0.0-dev.22`, Spreadsheets `1.0.0-dev.18` and Presentations `1.0.0-dev.15`. The checks below ran locally with test signing keys and fixture artifacts. No production release was signed.

- `tools/installer/tests/check-office-packages.sh` passed on the four independent manifests and rejected the earlier Files package without the extension point. `check-suite-dependencies.sh` passed on both seven-package sets, including the replacement Files and Contacts releases with unchanged consumers. `packager-inputs.sh` passed.
- Registry with isolated PostgreSQL refused a signed consumer before provider activation with `DEPENDENCY_MISSING`. Its approval and intent remained absent and the generation stayed unchanged. After activation the same consumer installed and the signed route lookup returned HTTP 200 in 98.6 ms.
- A separate Registry source lifecycle run with ten mandatory consumers rejected an incompatible provider upgrade while retaining the live routes. Withdrawing the provider returned HTTP 404 on direct and indirect routes and HTTP 200 for the optional consumer. The five signed route lookups took 105.7–133.9 ms. Both uninstall interfaces blocked removal until the required consumers were uninstalled.
- All 27 Shell tests and the production build passed. Svelte reported three warnings. Chromium through the Gateway showed three required editor fixtures in the Files disable dialog and excluded an optional fixture. Cancellation and disable replay passed. This targeted run used temporary signed fixtures and a prebuilt Registry with migration 0040 applied separately to the test database.
- The deployed checks in `tools/distribution/files-interop.sh` and `tools/installer/tests/suite-browser.mjs` needed CI with the pinned workloads and both installer targets. See the hosted qualification below. Local fixtures do not establish end-to-end application compatibility.

### Refreshed pins (2026-12-27, AMD64)

`compat/suite.json` pinned Files `ecea9e3` from its main, and the `finish/0043-files-actions` commits Documents `ea55f9c`, Spreadsheets `a11ecf0` and Presentations `eb3a870`, the heads of their pull requests.

The results in this section and the hosted results below used the pins before these: Documents `f86c5e1`, Spreadsheets `2013656` and Presentations `e4d8c21`. The two commits since then in each editor move the platform SDK and `fp-office-provider` from `03cc213` to `8dfe05d` and correct links to this PRD. Each editor's hosted CI passed at the new pins. [Pull request #267](https://github.com/fuzzypeanut/fuzzypeanut/pull/267) lists the platform runs with them.

- Files: the pinned compatibility service and browser suites and the license inventory passed, as did hosted CI on [files#25](https://github.com/fuzzypeanut/files/pull/25), including installation of the signed dry-run release.
- Editors: every step of each repository's CI list passed locally at the pinned commits. That covers the signed manifest and native module, the settings and standalone editor Chromium suites, the Rust tests, the image and its crate inventory, the live service suites, and the LibreOffice exchange for Spreadsheets. In the standalone Chromium suite, Presentations skipped 3 of its 29 tests.
- `check-office-packages.sh` passed on the four signed manifests of the previous pins. `fp-registry resolve-dependencies` ordered Files before those editors and refused Documents alone with `DEPENDENCY_MISSING`. Neither was repeated at the current pins.
- The installer preflight and contract checks, and the Shell checks, tests and build passed.
- The Registry source suite passed, with the disable preview, premature-consumer refusal and ten-consumer checks. Two earlier local runs failed while the host was heavily loaded: one request got no answer within 5 seconds and another returned `CATALOG_UNAVAILABLE`. The cause was not established.

### Hosted qualification at `8dfe05d` (2026-12-27, AMD64)

- [Installer run](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/52168383085): the clean Compose and Helm installations activated Files and Documents before the interrupted Spreadsheets request. All three signed editors required Files and contributed their action, Files had no reverse edge, and the dialog for disabling Files named exactly the three editors.
- The same run's Helm job bumped only Contacts and Files. It restored Calendar and the three editors from unchanged packages with the seeded data intact, also after an interrupted update. Its Compose job updated from main at `fb51641`, before the editors required Files, and rolled back with the data intact. That update replaced the editor packages too, so it does not show unchanged editors on Compose.
- [Release dry run](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/52168383125): the signed suite installed and updated on Compose and Helm.
- [Dispatched qualification run](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/52168413462): in `signed-compose` the Registry refused each signed editor before Files was active, then Files received all three contributions without reverse bindings. The interoperability of Files, Mail and the editors passed.

The controlled upgrade on Compose ran at `0f0b69a`, which adds only that test (`tools/installer/tests/upgrade.sh providers`) and documentation. The [`upgrade (ubuntu-24.04, providers)` job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/52296284283/job/161731777824) replaced Contacts and Files, restored Calendar and the three editors from unchanged packages with the seeded data intact, recovered from a failed and an interrupted update, and rolled back.

## Follow-up

The dialog for disabling a plugin named only the approved plugins that require it. An editor that was already disabled was not named, although it still blocked uninstalling Files with `DEPENDENCY_IN_USE`. This is corrected with migration `0045_installed_dependents.sql`, which follows the same installation history as `0038_required_plugin_uninstall.sql`:

- The dialog for disabling a plugin also lists the disabled plugins that require it.
- The dialog for uninstalling a plugin lists every plugin that must be uninstalled first, and offers no confirmation while there is one.
- The Shell contract has the optional fields `disabledDependents` and `dependents` for them.

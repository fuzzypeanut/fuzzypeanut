# PRD — Application and provider components in their own repositories

Status: **Approved 2026-12-17; open decisions D-2 to D-5 answered ([decision register](../../docs/decisions.md#identity-contextual-actions-component-repositories-and-mail-hosting-owner-directed-2026-12-17)).** It depends on the plugin template (R-1) and on [one-click installation from configured sources](../Done/0031-installation-from-sources.md) (R-6).

**[Owner decision of 2026-12-24](https://github.com/fuzzypeanut/fuzzypeanut/issues/246).** Use signed standalone Linux AMD64 artifacts for extraction and integration. Keep the historical ARM64 results separate from current qualification. Resume native ARM64 builds after stable 1.0 and complete dual-architecture qualification before claiming ARM64 support.

## Decision

The owner directed on 2026-12-10 that each first-party application and the native credential provider move out of this repository into a repository of its own, built from the plugin template. In scope:

- **Applications:** Mail, Calendar, Contacts, Documents, Files, Spreadsheets and Presentations. On 2026-12-10 the owner confirmed that Contacts moves (formerly D-1) and that Files moves too.
- **Provider:** the native credential provider `fp-auth` ("auth").

The [repository map](../../docs/traceability.md#application-and-provider-repositories) identifies the application and credential provider owners. Identity, Authorization, Audit, Registry, Gateway, Shell, the deployment controller, SDKs, design system and installer tooling stay in the platform.

On 2026-12-10 the owner also directed that installing a plugin must not need a shell command, and that fuzzypeanut.org will publish what can be installed. Moved applications are therefore installed like any other plugin, through [PRD 0031](../Done/0031-installation-from-sources.md), not through an application-specific path in `suite.sh`.

### Owner clarification — 2026-12-23

Extraction is the priority. Each extracted application or provider repository is its sole authoritative implementation. New features, fixes, migrations, packaging and application-specific tests land there only. Existing internal copies are transitional, frozen and scheduled for deletion; never synchronize them with the standalone repositories. Platform changes may update contracts, compatibility pins, installer orchestration and integration tests, but must not reintroduce application implementations. The complete suite is a curated selection of normal plugins installed through the same signed source, admission, provisioning and activation mechanisms as third-party plugins. The verified provider bootstrap in R-6 retains its identity security requirements.

Official publication remains gated by PRD 0040 and D-3. Before publication, locally built, test-signed artifacts from exact standalone repository commits may demonstrate the same source-installation and lifecycle path in controlled development and CI. Once that path and applicable per-component qualification pass, remove the corresponding internal copy; do not wait for beta publication merely to delete duplicate source. This does not mark the official-release parts of R-5 or R-6 complete, authorize public distribution, weaken signature verification or relax production gates.

## Problem

The components are already independent at runtime: separate builds, data, migrations, signed packages and public contracts, with no cross-component imports or SQL. The repository does not enforce that boundary.

- Application Dockerfiles build from the repository root.
- Their Rust crates take path dependencies on `components/sdk-rust` (and `sdk-rust/office-provider` for the three office applications).
- Their frontends copy `components/design-system/src` at build time ([web.Dockerfile](../../tools/installer/web.Dockerfile)).

A third-party developer cannot reproduce how a first-party application is built, versioned, qualified and released, because no first-party application is built the way the specification requires plugins to be: from a template, against published SDKs, without editing platform code ([SPECIFICATION.md](../../SPECIFICATION.md), SDKs and plugin template). Shared CI, shared release timing and shared history also couple the application teams to one another and to the platform.

## Goal

Each in-scope component is built, tested, versioned, signed and released from its own repository, created from the plugin template. It depends only on published, versioned platform artifacts. The platform repository and the complete-suite installer consume those components' signed releases. Nothing they need is lost: history, licensing, DCO, branch protection, qualification evidence, or the one-command installation.

## Requirements

| ID | Requirement |
| --- | --- |
| R-1 | **Plugin template (prerequisite).** Templates in Python, TypeScript and Rust are being built separately. A template repository from which an application, and separately a capability provider, is created without editing platform code. It is the specification's plugin template. Its minimum contents: manifest and signing layout; Rust backend and Svelte/TypeScript frontend skeletons with migrations; a multi-stage scratch Dockerfile for AMD64 and ARM64 with Cargo limited to four jobs; CI with containerized tests, DCO and public-history checks; a conformance and browser-qualification harness against a released platform; a release workflow producing a signed package; Apache-2.0 licensing with license-inventory generation; and CONTRIBUTING, SECURITY and branch-protection settings. The template's own design, and whether a provider is a template variant or a second template, are decided under this PRD before R-3 starts. |
| R-2 | **Published platform artifacts.** Applications build only against versioned, published artifacts. Those artifacts are the Rust SDK (including `office-provider`), the TypeScript SDK, the design-system package, the manifest schema and the conformance fixtures, each published from this repository under a compatibility and deprecation policy. No path or relative-copy dependency on this repository remains. *Interim (owner decision 2026-12-13):* until the SDKs and design system are published (D-3), a moved component may depend on them pinned to an exact Git commit of this repository, as `plugin-template-rust` already does. Publishing them to crates.io and npm is the follow-up, and replaces the pins. |
| R-3 | **One repository per component.** Each in-scope component has its own repository in the `fuzzypeanut` organization, created from the template. Each contains that component's source, migrations, packaging, tests and documentation, with its Git history preserved (a subdirectory split, such as `git filter-repo`, not a fresh import). After extraction, that repository is the sole implementation source; no dual-write or synchronization of the former internal directory. |
| R-4 | **Independent CI on free hosted runners.** Each repository builds and tests itself on both architectures and qualifies the component against a released platform (Registry admission, controller reconcile, browser smoke test) without checking out this repository's source. The protections are the same as here: DCO sign-off, public-history checks, protected `main`, required checks and no bypass. |
| R-5 | **Independent signed releases.** Each repository publishes signed, digest-pinned releases (package, images, SBOM, license notices) under the release trust and gates of [official container distribution](0040-official-container-distribution.md). Version numbers stay independent; today's release map in `suite.sh` becomes a pinned list of component releases. Release key custody, `-dev.N` versioning and GHCR publication follow PRD 0040 D-A and D-B (2026-12-12). |
| R-6 | **Installer and suite qualification consume releases through sources.** Each moved application is published in the official source index ([PRD 0031](../Done/0031-installation-from-sources.md) S-1). `tools/installer/suite.sh` (Compose and `FP_TARGET=helm`) installs it from there through PRD 0031's fetch, provisioning and activation path, instead of building `components/*` source. When the installation selects fp_auth ([PRD 0041](../Done/0041-external-identity-provider.md)), `fp-auth` is needed before any administrator exists, so the installer installs it from its verified signed release during bootstrap. The complete-suite workflows (clean install, interruption, upgrade, small host, Helm) keep passing. A pinned suite manifest records the exact set qualified together. A contributor path still builds a local checkout of any component for development. The installer pulls finished releases by digest under PRD 0040 D-C (2026-12-12). |
| R-7 | **Platform repository cleanup.** Remove the moved directories, obsolete source-build workflow jobs and per-application owner-dev scripts when the component installs from its standalone signed artifact via the standard source path and its applicable R-6 qualification passes, including retained-data upgrade and relevant integration tests. Before beta, prove this using exact standalone commits and the local signed source; for fp-auth prove the verified bootstrap path. Do not wait for public publication or require mirror updates. Preserve qualification by moving application tests to their owning repository or testing installed artifacts from the platform. References in documentation, PRDs, STATUS.md and the traceability matrix point to the new repositories. Retire the old per-application platform worktrees in favor of [task branches in the owning repository](../../docs/developer-guide.md#git-worktree-development). |
| R-8 | **No regression in boundaries or security.** Still true afterwards: no cross-component internal imports, no cross-service SQL, no hardcoded application registration, signed admission and fenced workloads unchanged, and no credentials or private deployment artifacts in any repository or its history. Every new repository passes the public-history check from its first commit. |

### Remaining consumers before removal

For each component, satisfy R-7 before deleting its directory. Check these consumers against the exact standalone revision and retain the test evidence.

- Switch native provider image builds to the standalone pin and qualify verified bootstrap. Exercise the external OIDC selection independently.
- Update the Mail pin beyond `51808aba` to include 0063–0065. Verify the signed migration target and retained-data upgrade.
- Repoint `.github/workflows/qualification.yml` and `tools/distribution/qualify-ci.sh` to standalone artifacts and owning tests. Verify that the build contexts in `tools/distribution/images.tsv` and package mounts in `tools/installer/publish.py` resolve without the internal tree.
- Replace `components/deploy/owner-dev-*` source consumers and the signed Mail `files-interop.sh` fixture with standalone inputs. Exercise Mail with Files and the Office providers.
- Preserve `components/contacts-starter/tests/scaffold.sh` in the Contacts repository and run its isolated backend and frontend builds there.

## Non-goals

- Changing any public contract, data ownership, database schema or runtime behaviour of a component.
- Splitting the core platform services into separate repositories.
- The fuzzypeanut.org store website and third-party publishing service. Platform-side installation from sources is [PRD 0031](../Done/0031-installation-from-sources.md).
- Publishing official production releases; that stays gated by [official container distribution](0040-official-container-distribution.md) and owner authorization.

## Migration order

1. **R-1 and R-2.** Decide and build the template; publish the SDKs, design system, schema and fixtures.
2. **PRD 0031.** Installation from configured sources, so a moved application can be installed without `components/` source.
3. **Pilot: `fp-auth`.** It has no path dependency on this repository, so it isolates the template and release mechanics.
4. **Files, then Contacts, Mail and Calendar.** Single-crate applications on the Rust SDK only.
5. **Documents, Spreadsheets and Presentations.** These need the published `office-provider` crate; they move together.
6. **Cleanup (R-7)** for each component immediately once standalone artifact installation and applicable lifecycle/integration qualification pass; do not wait for unrelated components or public publication. Feature freezes apply to feature expansion, not extraction.

Each step is its own reviewable change set, and this repository stays releasable after each one.

## Acceptance

1. A new application created from the template passes its own CI and installs on a released platform without any edit to this repository.
2. For each in-scope component, its repository's history contains the commits that touched its former directory, and its CI passes on AMD64 and ARM64 with DCO, public-history checks and protected `main`.
3. No in-scope repository has a path, Git-submodule or relative-copy dependency on this repository; `cargo tree` and the npm lockfile resolve only published versions, or, until D-3 publication, a Git dependency pinned to an exact commit of this repository (owner decision 2026-12-13). Publication to crates.io and npm is the follow-up.
4. `suite.sh install` (Compose and Helm) installs all seven applications from the official source through PRD 0031, and `fp-auth` from its signed release. The clean-install, interruption, upgrade, small-host and Helm qualifications pass, and no application source remains under `components/`.
5. Each moved component's former directory and obsolete source-build jobs are gone; no platform build, installer or CI falls back to internal application source. Relevant application and integration checks still run against standalone artifacts; a link check over all tracked Markdown reports no broken links. For pre-beta cleanup, verify the locally signed source path without marking official-release acceptance as passed.

## Traceability

| Requirement | Implementation | Evidence |
| --- | --- | --- |
| R-1 | Template repositories (Python, TypeScript, Rust) | New application from template passes CI and installs (acceptance 1) |
| R-2 | SDK, design-system, schema and fixture publication workflows here | `cargo tree` / lockfile resolution in each component repository (acceptance 3) |
| R-3 | One repository per component, history split | History and CI per repository (acceptance 2) |
| R-4 | Template CI in each repository | Hosted-runner runs on both architectures (acceptance 2) |
| R-5 | Template release workflow | Signed release artifacts and verification |
| R-6 | Official source index entries; `suite.sh` installation through PRD 0031; pinned suite manifest | Complete-suite workflows (acceptance 4) |
| R-7 | Removal changes and link updates | Link check (acceptance 5) |
| R-8 | Public-history and boundary checks in every repository | CI on every repository |

## Open decisions

- **D-1 Contacts.** Resolved 2026-12-10: Contacts moves.
- **D-2 Template.** Resolved 2026-12-17: one template, with a provider option rather than a second template.
- **D-3 Package hosting.** Resolved 2026-12-17: crates.io, npm and PyPI, but only at the official beta release. Until then only container builds are published, and moved components keep exact-commit Git pins.
- **D-4 Repository creation and visibility.** Resolved 2026-12-17: the owner authorizes creating the component repositories in the `fuzzypeanut` organization and splitting their history into them.
- **D-5 Cross-repository qualification.** Resolved 2026-12-17: a pinned suite manifest, plus a scheduled run against the latest platform release. Each compatibility bug becomes a regression test in every repository involved.

## Dependencies

- [Reproducible installation of the complete suite](0051-installation-complete-suite.md) (I-4: verify published packages; I-10: Helm path).
- [Official container distribution](0040-official-container-distribution.md) (release trust, signing and publication gates).
- [SDK contract completion](../Done/0021-sdk-contract-completion.md) (publishable, versioned SDKs).
- [One-click installation from configured sources](../Done/0031-installation-from-sources.md) (R-6: moved applications install through sources).

## Progress

Dated entries record historical transitional states. Any prior requirement to mirror changes or retain internal copies until public publication is superseded by the 2026-12-23 clarification and R-7 above.

### 2026-12-17: template (R-1) and the `fp-auth` pilot repository (step 3)

Under the owner decisions of 2026-12-17 (D-2 one template with a provider option; D-3 nothing published to package or image registries before the beta, container builds only; D-4 repository creation authorized; D-5 pinned suite manifest plus a scheduled latest run, each compatibility bug a regression test in every repository involved).

- **R-1, Rust template** ([plugin-template-rust#3](https://github.com/fuzzypeanut/plugin-template-rust/pull/3)). The template already had the manifest and signing layout, Rust and Svelte skeletons with migrations, the multi-stage scratch Dockerfile with four Cargo jobs, CI on both architectures with DCO and history checks, the signed-release workflow, licensing with the inventory, CONTRIBUTING and SECURITY. Added:
  - a `kind` option: `provider` renders a `shared-capability-service` that provides a versioned capability on its route and has no frontend;
  - the D-5 harness: `compat/suite.json`, `tests/compat.sh` (manifest against the platform's schema, backend built and unit-tested against that platform's SDK, and `tests/compat/*.sh`), and a `Compatibility` workflow that runs pinned on every change and against the latest platform weekly;
  - `tools/protect-main.sh` for branch protection.

  Template CI renders both kinds and runs each generated suite on AMD64 and ARM64.
- **R-3/R-4/R-8, `fp-auth` pilot** ([fuzzypeanut/fp-auth](https://github.com/fuzzypeanut/fp-auth), public).
  - `main` is the `git filter-repo --subdirectory-filter components/fp-auth` split of this repository at `4a14be4`. It has 16 commits, and its single root is the publication snapshot.
  - Before the push, gitleaks 8.24.3 scanned every commit and every blob in the split history and found no leaks. The only commit addresses are the public noreply addresses. The only paths are fp_auth source, migrations, tests and packaging.
  - [fp-auth#1](https://github.com/fuzzypeanut/fp-auth/pull/1) adds the template layout:
    - CI: the scratch image on both architectures with an image-contents check, and the license inventory;
    - DCO and public-history checks pinned to the publication root;
    - the D-5 harness: conformance against Identity and the Compose PostgreSQL deployment at the pinned platform commit, on AMD64 and ARM64, plus a weekly run against the latest platform.
  - Branch protection on `main` is applied: pull requests, the seven required checks, enforced for administrators, no force pushes or deletion.

**CI evidence.**
- plugin-template-rust#3 at `7768a74`: `generated application` and `generated provider` passed on `ubuntu-24.04` and `ubuntu-24.04-arm`, each with "All tests passed". The license inventory and `tests/compat.sh` (pinned) also passed on AMD64, and `sign-off` and `public-history` passed. Run locally, `tests/compat.sh latest` on a generated provider also passed, against platform `main` at `4a14be4`.
- fp-auth#1 at `09bab3c`: `build` on both architectures, `licenses`, `sign-off`, `public-history`, `conformance (pinned, ubuntu-24.04)` (12m48s) and `conformance (pinned, ubuntu-24.04-arm)` (13m32s) all passed.
- This is the first ARM64 run of the fp_auth conformance suite. It needed the aarch64 wheel hashes in `tests/rust-requirements.lock`, because this repository runs that suite on AMD64 only.
- The weekly latest-platform workflow runs once fp-auth#1 is merged.

**Interim, until releases exist.** Identity and the deployment fixtures come from the platform source at the commit pinned in `compat/suite.json`, so R-4's "without checking out this repository's source" is not met yet. No release workflow exists in `fp-auth` yet. Signed releases (R-5) follow PRD 0040's release-trust setup, and nothing is pushed to GHCR or any package registry (D-3). At this checkpoint `components/fp-auth` and `fuzzypeanut/fp-auth` both existed. The standalone repository is authoritative; the internal copy is frozen pending R-7 cleanup.

**TypeScript and Python templates (R-1 complete).** The `kind` option and the D-5 harness are ported:
- [plugin-template-typescript#2](https://github.com/fuzzypeanut/plugin-template-typescript/pull/2), merged at `4d47cc1`. Nothing is published before the beta (D-3), so the template has no SDK package dependency. Instead, `tests/compat.sh` builds the platform's TypeScript SDK at the pinned commit and type-checks the template's `AuthorizationCheck` and `MountContext` (applications only) against it, in both directions.
- [plugin-template-python#2](https://github.com/fuzzypeanut/plugin-template-python/pull/2), merged at `8698a7c`. `tests/compat.sh` re-locks the Python SDK at the pinned commit and runs ruff and pytest. Pinned mode fails if the backend pins the SDK at a different commit from `compat/suite.json`.
- For each template, `generated application` and `generated provider` passed on `ubuntu-24.04` and `ubuntu-24.04-arm`, along with `sign-off` and `public-history`, with no reruns. On AMD64 the license inventory and the pinned compatibility check also passed. Both templates pin platform `c14193dd`.
- A generated project's weekly `compat (latest)` workflow has run only locally, against platform `main` at `b04251d`. It will first run on GitHub in a real plugin repository.

**Remaining.**
- R-2 publication at the beta (D-3).
- R-5: `fp-auth` signed releases once the PRD 0040 owner setup is done.
- R-6: the installer bootstraps `fp-auth` from its release.
- R-7: `components/fp-auth` stays here until R-6 passes.
- Steps 4 and 5 for the applications.

**Owner actions.**
- Merge the two PRs above.
- Optionally run `tools/protect-main.sh` on plugin-template-rust, whose `main` is unprotected.

### 2026-12-18: Files repository (step 4, first application)

- **R-3/R-4/R-8** ([fuzzypeanut/files](https://github.com/fuzzypeanut/files), public).
  - `main` is the `git filter-repo --subdirectory-filter components/files` split of this repository at `0f1edd6`, run in a container on a fresh clone. It has 40 commits and a single root, the publication snapshot.
  - Before the push, gitleaks 8.24.3 scanned every commit and all 214 blobs of the split history and found no leaks. The only commit addresses are `1096923+trollboy@users.noreply.github.com` and GitHub's `noreply@github.com` (merge committer). The only paths are Files source, migrations, contracts, packaging, tests and documentation.
  - [files#1](https://github.com/fuzzypeanut/files/pull/1) adds the template layout (application option), keeping Files' source layout:
    - the Rust SDK pinned to platform commit `0f1edd6` by Git instead of `../sdk-rust`;
    - the design system fetched by `Web.Dockerfile` from the platform at that same commit, so nothing is vendored and `Share.svelte` is unchanged. Files has no TypeScript SDK dependency;
    - CI: the backend and frontend scratch images on both architectures, each with an image-contents check, and the license inventory (crates and npm);
    - DCO and public-history checks pinned to the publication root;
    - the D-5 harness. `tests/compat.sh` fails unless the SDK pin, the design-system pin and `compat/suite.json` name the same commit. It builds Files and the platform's Authorization at that commit and runs two suites. `service` runs the Rust unit tests, the signed manifest against the platform schema and Office contract, and the service suite. `browser` runs Chromium under the Shell CSP. Both run pinned on every change and weekly against the latest platform.

**CI evidence.** files#1 at `3ebd6ac`, with no reruns:
- `build` on both architectures, `licenses`, `sign-off` and `public-history` passed (runs 50264046592, 50264046565 and 50264046644).
- In Compatibility run 50264046767, four jobs passed:
  - `service (pinned, ubuntu-24.04)` and `service (pinned, ubuntu-24.04-arm)`, 92 PASS lines each;
  - `browser (pinned, ubuntu-24.04)` and `browser (pinned, ubuntu-24.04-arm)`, 41 PASS lines each.
- These are the first ARM64 runs of the Files service and browser suites; this repository runs them on AMD64 only.
- The weekly latest-platform run starts once files#1 is merged.

**Interim, until releases exist.**
- The fp-auth limits apply. Authorization, the deployment fixtures, the design system and the Shell's browser fixture come from the platform source at the pinned commit. No release workflow exists yet (R-5). Nothing is pushed to any registry (D-3).
- `tests/signed/` and `tests/owner-dev.mjs` run only from `components/files` here. Mail's `files-interop.sh` also uses `components/files` here.
- The standalone Files repository is authoritative; the internal copy is frozen pending removal under R-7.

**Remaining.**
- R-5: Files signed releases, after the PRD 0040 owner setup.
- R-6: Files in the official source index, and `suite.sh` installing it from there.
- R-7: remove `components/files` and its `frontend`, `service`, `files-browser` and `unit` jobs and owner-dev paths once R-6 passes.

**Pattern for the remaining applications (Contacts, Mail, Calendar).** Where Files differs from the fp-auth pilot:
1. Keep the component's source layout. The template's `backend/` and `web/` directories are not adopted, to preserve existing history and layout during extraction; subsequent changes belong only in the standalone repository. Only the Dockerfiles, test entry points and documentation links change: platform links become absolute URLs.
2. Both Dockerfiles build from the repository root. Pin the Rust SDK by Git `rev`. `Web.Dockerfile` fetches `components/design-system/src` at the same commit (`ARG FP_PLATFORM_COMMIT`) into the platform layout, so relative design-system imports still resolve. `tests/compat.sh` checks that the three pins match and overrides them for the latest run.
3. The image-contents check covers two images: the backend binary with its license notices, and `dist/main.js` alone. The license inventory reads the root `package-lock.json` as well as the crates.
4. The test scripts take the platform checkout (`FP_PLATFORM_DIR`) and prebuilt images from `tests/compat.sh` instead of `components/...` paths and local image tags. The compose file, fixtures, contracts, Authorization and the Shell browser image come from that checkout.
5. Split Compatibility into a `service` and a `browser` matrix suite per architecture, each about 5 to 12 minutes. Upload the browser screenshots as an artifact.
6. Hash-locked Python test dependencies need ARM64 wheel hashes. The platform's `contracts/conformance/requirements.lock` has only AMD64 hashes for `rpds-py`, so keep a local lock with both.
7. Suites that need the signed platform (`tests/signed`, owner-dev) or another application stay in the platform repository until R-6. Record them as interim limits.

### 2026-12-18: Contacts repository (step 4)

- **R-3/R-4/R-8** ([fuzzypeanut/contacts](https://github.com/fuzzypeanut/contacts), public).
  - `main` is the `git filter-repo --subdirectory-filter components/contacts-starter` split of this repository at `6bb209c`, run in a container on a fresh clone. It has 31 commits and a single root, the publication snapshot. The crate and package names are unchanged.
  - Before the push, gitleaks 8.24.3 scanned every commit and all 126 blobs of the split history and found no leaks. The only commit addresses are `1096923+trollboy@users.noreply.github.com` and `noreply@github.com` (merge committer). The only paths are Contacts source, migrations, contracts, maintenance, tests and documentation.
  - [contacts#1](https://github.com/fuzzypeanut/contacts/pull/1) follows the Files pattern:
    - the Rust SDK pinned to `6bb209c` by Git, and the design system fetched by `Web.Dockerfile` at that commit. Contacts has no TypeScript SDK dependency. The frontend build now runs `svelte-check`, as the `frontend` job here does;
    - CI: both scratch images on both architectures with image-contents checks, the license inventory (crates and npm; `ical` 0.11.0 declares only a license file and is recorded as reviewed Apache-2.0, as in `docs/licenses/inventory.py`), DCO and public-history checks;
    - the D-5 harness. `tests/compat.sh` checks the three pins, builds Contacts, the platform's Authorization and the previous Contacts release (that repository's `main`), and runs the `service` suite: unit tests, the signed manifest against the platform schema, and `tests/run.sh` with the retained-data upgrade, as `service (contacts-starter)` does here. It runs pinned on every change and weekly against the latest platform.
  - `tests/scaffold.sh` is removed there: it archived the platform tree, and `docker build .` replaces it.

**Difference from the pattern.** Contacts has no browser suite that runs without the signed Shell. `tests/browser.mjs` and `tests/browser-sharing.mjs` drive an installed, signed Contacts through the Shell (owner-dev or signed Compose) and are not run by CI here either. So Compatibility has a `service` suite per architecture and no `browser` suite. A Files-style mount-host fixture would be new test work, not a move.

**CI evidence.** contacts#1 at `803bf75`, with no reruns:
- `build` on both architectures, `licenses`, `sign-off` and `public-history` passed (runs 50269667079, 50269666907 and 50269666892).
- In Compatibility run 50269666856, `service (pinned, ubuntu-24.04)` and `service (pinned, ubuntu-24.04-arm)` passed with 40 PASS lines each, including the retained-data upgrade from `main`. These are the first ARM64 runs of the Contacts service suite; this repository runs it on AMD64 only.
- The weekly latest-platform run starts once contacts#1 is merged.

**Interim, until releases exist.**
- The fp-auth and Files limits apply: Authorization, the deployment fixtures and the Identity sharing stub come from the platform source at the pinned commit. No release workflow exists yet (R-5). Nothing is pushed to any registry (D-3).
- The browser workflows above, the PRD 0042 contextual actions with Calendar and Mail, and the complete-suite installer browser tests still run only from this repository.
- The standalone Contacts repository is authoritative; the internal copy is frozen pending removal under R-7.

**Remaining.**
- R-5: Contacts signed releases, after the PRD 0040 owner setup.
- R-6: Contacts in the official source index, and `suite.sh` installing it from there. Calendar's required dependency on Contacts then resolves from that source.
- R-7: remove `components/contacts-starter` and its `frontend`, `service` and `unit` jobs once R-6 passes.

### 2026-12-18: Calendar repository (step 4)

- **R-3/R-4/R-8** ([fuzzypeanut/calendar](https://github.com/fuzzypeanut/calendar), public).
  - `main` is the `git filter-repo --subdirectory-filter components/calendar` split of this repository at `6bb209c`, run in a container on a fresh clone. It has 23 commits and a single root, the publication snapshot.
  - Before the push, gitleaks 8.24.3 scanned every commit and all 105 blobs of the split history and found no leaks. The only commit addresses are `1096923+trollboy@users.noreply.github.com` and `noreply@github.com` (merge committer). The only paths are Calendar source, migrations, contracts, packaging and tests.
  - [calendar#1](https://github.com/fuzzypeanut/calendar/pull/1) adds the template layout, following the Files pattern:
    - the Rust SDK pinned to `6bb209c` by Git, and the design system fetched by `Web.Dockerfile` at the same commit. Calendar has no TypeScript SDK dependency;
    - CI: the backend and module scratch images on both architectures with image-contents checks, and the license inventory. `ical` 0.11.0 declares only a license file (Apache-2.0); it is a reviewed exception there, as in this repository's inventory;
    - DCO and public-history checks;
    - the D-5 harness, pinned per change and weekly against the latest platform. `service` runs the Rust unit tests, the storage check, the signed manifest against the platform schema, and the full service suite against the platform's Authorization and Audit, with the same flags as this repository's CI. `browser` is `Web.Dockerfile`'s `browser` target: svelte-check, the build, and Chromium with the test-only Shell request fixture.
- **Differences from Files.**
  - The service suite also needs Audit, built from the pinned platform.
  - The browser suite keeps Calendar's own fixture, so it needs no Shell browser image and produces no screenshots.
  - **Contacts.** Calendar requires Contacts, but no suite runs it, so nothing is built from `components/contacts-starter`. The manifest check reads the Contacts lookup contract from the pinned checkout, and the service and browser suites use fixtures for Contacts and Mail.

**CI evidence.** calendar#1 at `2e4a54b`, with no reruns:
- `build` on both architectures, `licenses`, `sign-off` and `public-history` passed (runs 50269403357, 50269403367 and 50269403646).
- In Compatibility run 50269403683, four jobs passed:
  - `service (pinned, ubuntu-24.04)` and `service (pinned, ubuntu-24.04-arm)`, 34 PASS lines each, including the 25 service-suite phases;
  - `browser (pinned, ubuntu-24.04)` and `browser (pinned, ubuntu-24.04-arm)`, with zero svelte-check diagnostics.
- These are the first ARM64 runs of the Calendar service and browser suites; this repository runs them on AMD64 only, and the browser target not in CI at all.
- The weekly latest-platform run starts once calendar#1 is merged.

**Calendar R-7 candidate, 2026-12-23.** Calendar changes land only in [fuzzypeanut/calendar](https://github.com/fuzzypeanut/calendar). The dev.18 suite pin advances to `7929ccf` for the standalone Contacts lookup contract. This change leaves the dev.18 application source and manifest template unchanged from the previous suite pin. All 65 files from the removed directory have standalone counterparts, including the signed browser suites. All twelve migration files and the public contracts have identical Git blob IDs.

The platform runs frontend and service qualification against the standalone pin. Require complete-suite Compose and Helm, retained-data upgrades and both architectures before accepting removal. Official publication and installation from the official index remain open.

### 2026-12-18: Mail repository (step 4)

- **R-3/R-4/R-8** ([fuzzypeanut/mail](https://github.com/fuzzypeanut/mail), public).
  - `main` is the `git filter-repo --subdirectory-filter components/mail` split of this repository at `6bb209c`, run in a container on a fresh clone. It has 44 commits and a single root, the publication snapshot.
  - Before the push, gitleaks 8.24.3 scanned every commit and all 163 blobs of the split history and found no leaks. The only commit addresses are `1096923+trollboy@users.noreply.github.com` and GitHub's `noreply@github.com` (merge committer). The only paths are Mail source, migrations, contracts, packaging, tests and documentation.
  - [mail#1](https://github.com/fuzzypeanut/mail/pull/1) applies the Files pattern unchanged. The Rust SDK is pinned to `6bb209c` by Git. `Web.Dockerfile` fetches the design system at that same commit, so `Sharing.svelte` is unchanged. Mail has no TypeScript SDK dependency. The PR also adds both scratch images on both architectures with image-contents checks, the license inventory, DCO and public-history checks, and the D-5 harness.
  - One difference from Files: the harness runs three suites, not two. `service` runs the unit tests, the signed manifest and the service suite with the group-membership phases (`FP_TEST_GROUPS=1`, as this repository's `service (mail)` job does). `browser` runs Chromium under the Shell CSP. `performance` runs the Dovecot workload (this repository's `mail (mail-performance)` job). All three run pinned on every change and weekly against the latest platform.

**CI evidence.** mail#1 at `05532f3`, with no reruns:
- `build` on both architectures, `licenses`, `sign-off` and `public-history` passed (runs 50269666281, 50269666254 and 50269666354).
- In Compatibility run 50269666328, six jobs passed:
  - `service (pinned)` on `ubuntu-24.04` and `ubuntu-24.04-arm`, 63 PASS lines each, including the group phases;
  - `browser (pinned)` on both, 39 PASS lines each;
  - `performance (pinned)` on both, 14 PASS lines each. On ARM64, scrolling 10,000 Dovecot messages had a frame p95 of 16.7 ms, and Mail's peak memory was 8.8 MiB.
- These are the first ARM64 runs of all three Mail suites; this repository runs them on AMD64 only.
- The weekly latest-platform run starts once mail#1 is merged.

**Interim, until releases exist.**
- The Files limits apply. Authorization, the deployment fixtures, the design system and the Shell's browser fixture come from the platform source at the pinned commit. No release workflow exists yet (R-5). Nothing is pushed to any registry (D-3).
- `tests/signed/` runs only from `components/mail` here: the signed Compose and K3s qualification, `owner-dev.mjs`, and `files-interop.sh` (CI job `signed-compose`). `files-interop.sh` installs signed Files (from `components/files`), Documents, Spreadsheets and Presentations next to Mail, so it needs the full signed platform and other applications. It stays here until R-6, when it can install Files and the others from their releases.
- Mail checks its PRD 0042 "Compose email" contribution to Contacts only in the manifest. The run across applications stays in this repository's complete-suite browser test (`tools/installer/tests/suite-browser.mjs`).
- The standalone Mail repository is authoritative; the internal copy is frozen pending removal under R-7.
- The owner intends to design mail hosting (PRD 0058) in `fuzzypeanut/mail`. No PRD 0058 work has started.

**Remaining.**
- R-5: Mail signed releases, after the PRD 0040 owner setup.
- R-6: Mail in the official source index, and `suite.sh` installing it from there.
- R-7: remove `components/mail` and its `frontend`, `service`, `mail` and `signed-compose` jobs and owner-dev paths once R-6 passes. Remove `signed-compose` only after the interop qualification has moved.

### 2026-12-19: release workflows (R-5 dry run) and cargo-auditable

**Templates.** R-1 is complete for all three templates, with the expiring Trivy exceptions file (`tools/trivy-exceptions.txt`, checked for expiry, scanned with `--show-suppressed`):
- [plugin-template-rust#5](https://github.com/fuzzypeanut/plugin-template-rust/pull/5) (`95632e6`) adds the file with its header only, because the scratch image has no exception.
- [plugin-template-python#3](https://github.com/fuzzypeanut/plugin-template-python/pull/3) (`fbdeeec`) and [plugin-template-typescript#3](https://github.com/fuzzypeanut/plugin-template-typescript/pull/3) (`b3ed982`) carry the only approved entry. That entry is CVE-2026-146838 in glibc from the distroless `cc-debian13` base, and it expires on 2027-02-28. The TypeScript PR also converts the PKCS#8 v2 Ed25519 key to v1 in `readiness.ts`, because Bun's BoringSSL rejects v2.

**R-5 release workflows, as a dry run** (D-3: nothing is published). Each application repository copies the Rust template's release path and adapts it to its own images and manifest:

| Repository | Pull request |
|---|---|
| Files | [files#2](https://github.com/fuzzypeanut/files/pull/2) (`47b1636`) |
| Contacts | [contacts#2](https://github.com/fuzzypeanut/contacts/pull/2) (`4339db8`); it also adds the `plugin.json` release manifest |
| Calendar | [calendar#2](https://github.com/fuzzypeanut/calendar/pull/2) (squash-merged as `ead3aa0`) |
| Mail | [mail#2](https://github.com/fuzzypeanut/mail/pull/2) (`43b1bb2`) |

On every pull request and on `main`, the workflow does the following:
1. It builds the images for AMD64 and ARM64.
2. It scans them with Trivy. HIGH and CRITICAL findings fail the run, and none were found.
3. It writes a PRD 0040 release document and a sources v1 index, signs them with an ephemeral key generated in the job, and verifies the signature.
4. On both architectures, it installs that release into the pinned platform through the PRD 0031 sources path. The install test first uninstalls the platform's bundled copy of the application, keeping its data, because the Registry refuses an in-place change of a stateful release (`STATEFUL_RELEASE_CHANGE_REQUIRES_RECOVERY`). It then proves that the application mounts and that its API answers through the Gateway.

The application repositories are pinned to platform `1cddcf9`, which includes the reinstall fix for issue #124.

**cargo-auditable.** Every Rust binary is built with cargo-auditable 0.7.8, so Trivy (`--list-all-pkgs`, result type `rustbinary`) lists the crates linked into each scratch image. The release scan fails if Trivy finds no Rust packages.

| Repository | Pull request | Crates Trivy lists |
|---|---|---|
| Rust template | [plugin-template-rust#6](https://github.com/fuzzypeanut/plugin-template-rust/pull/6) (`6b28773`) | 184 |
| Files | [files#3](https://github.com/fuzzypeanut/files/pull/3) (`bc4b635`) | 200 |
| Contacts | [contacts#3](https://github.com/fuzzypeanut/contacts/pull/3) (`71e5ab8`) | 202 |
| Calendar | [calendar#3](https://github.com/fuzzypeanut/calendar/pull/3) (`3481c38`) | 196 |
| Mail | [mail#3](https://github.com/fuzzypeanut/mail/pull/3) (`d29f197`) | 231 |

The template binary grew by 3,280 bytes.

Every check passed on each of these pull requests before it was merged.

**Remaining.**
- R-5: real signed publication after the beta and the PRD 0040 owner setup.
- R-6: the applications in the official source index, with `suite.sh` installing them from there.
- Step 5: the Office applications.
- R-7: removing `components/*`.

### 2026-12-19: installer builds the moved applications from their repositories (R-6, first increment)

Nothing is published before the beta (D-3), so neither the official source index nor `fp-auth`'s signed release exists to install from. This increment does what works without publication. The complete-suite installer takes Contacts, Files, Mail and Calendar from their own repositories at pinned commits instead of from `components/*`, and still installs them through the PRD 0031 sources path.

**Pinned suite manifest.** [`compat/suite.json`](../../compat/suite.json) uses the D-5 format the application repositories already use (`components`, each with `id`, `repository`, `version` and `commit`). The application repositories use it to pin the platform. Here it pins the four applications at their `main` commits of 2026-12-19: Contacts `71e5ab8`, Files `bc4b635`, Mail `d29f197` and Calendar `3eb2799`. It also records the version each is published as in the local source. Those versions moved out of `suite.sh`'s release map, which keeps only the Office applications. PRD 0040's signed `suite.json` was not reused, because it pins published digests, and none exist yet.

**Acceptance criteria for this increment.**
1. `suite.sh install` and `build-images` build the four images and their frontends from their repositories' own `Dockerfile` and `Web.Dockerfile`, at the pinned commit. The commit is fetched alone (depth 1) and must equal the pin. Compose and `FP_TARGET=helm` both use this path. Each image is labelled with its repository and commit, and the `installer.yml` `images` job fails unless all four labels match `compat/suite.json` (log lines `PINNED fuzzypeanut-<app>:<tag> was built from <repository> at <commit>`).
2. Each package is signed by the packager (`package.py`) from that same commit, through the same local signed source, fetch, provisioning and activation path as before. Calendar is checked against the pinned Contacts contract.
3. `FP_COMPONENT_DIR_<APP>` (for example `FP_COMPONENT_DIR_FILES=~/src/files`) builds a contributor's local checkout instead. The release scripts never honour it.
4. The release workflow builds and signs the four applications from the same pinned commits: `build-image.sh` (notice bundle, SBOM, provenance), `build-frontend.sh` and `release.sh stage`. `describe_image.py` fails unless the image's revision label is the pinned commit. The bundle, `install.sh`, `mirror`, the release install and the update need no change, because a release builds nothing.
5. On hosted CI, AMD64 and ARM64, these pass: `installer.yml` (clean-install with the offline reinstall, upgrade from the base revision, helm, oidc and helm-oidc), `small-host.yml` (4 GiB, `FP_CARGO_JOBS=1`), `release.yml` and `container-candidates.yml`, plus a dispatched native qualification run. `components/*` stays until R-7.
6. A build limits Rust jobs to `FP_CARGO_JOBS` even though the repositories' Dockerfiles set `CARGO_BUILD_JOBS=4`. Otherwise the 4 GiB host would build with four jobs.

| Requirement | Change | Evidence |
| --- | --- | --- |
| R-6 pinned suite manifest | `compat/suite.json` | Criteria 1 and 4: label checks in `installer.yml` and `describe_image.py` |
| R-6 `suite.sh` without `components/*` source (Compose, Helm) | `tools/installer/components.sh`; `suite.sh` `build_images`, `publisher` and `source_version` | `installer.yml` clean-install, helm, oidc, helm-oidc and upgrade; `small-host.yml` |
| R-6 contributor path | `FP_COMPONENT_DIR_<APP>` in `components.sh` | Container check of the override and refusals (below) |
| R-6 release and offline paths | `build-image.sh`, `build-frontend.sh`, `release.sh`, `images.tsv` | `release.yml` dry run and `release-install` (Compose, K3s, mirror) |
| R-6 complete-suite workflows keep passing | the same | Criterion 5 |

**Remaining for R-6.** The official source index entries, and `suite.sh` installing from that index by digest under PRD 0040 D-C, both wait for real releases (R-5 after the beta and the PRD 0040 owner setup). So does `fp-auth` from its signed release during bootstrap. Until then `fp-auth` is built from `components/fp-auth`, and the moved applications are built locally from their pinned commits and signed with the installation's local publisher key. The Office applications follow at step 5. The pins move only in a pull request whose complete-suite workflows pass.


### 2026-12-23 Office history splits (R-3)

The [Documents](https://github.com/fuzzypeanut/documents), [Spreadsheets](https://github.com/fuzzypeanut/spreadsheets) and [Presentations](https://github.com/fuzzypeanut/presentations) repositories start with the public histories of their component directories at platform `8c82ea4`. Each initial tree matched its source Git tree and had one public snapshot root. The initial splits contained 14, 8 and 8 commits respectively.

The standalone build branches pin the SDK, Office provider and design system to that platform commit under the R-2 interim provision. Application PRDs belong in those repositories. The platform still builds the internal Office directories until suite input migration. Independent release qualification, signed installation, upgrades and R-7 removal remain open.

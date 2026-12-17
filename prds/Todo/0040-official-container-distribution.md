# PRD — Official container distribution: published development releases

Status: **In progress; owner decisions D-A to D-C approved 2026-12-12. Increments 1 and 2 are done: increment 1 in PR #94 (see [below](#increment-1-notice-bundles-and-sbom-coverage)) and increment 2 in PR #93 (see [below](#increment-2-notes-official-namespace)). Increment 3, the release workflow, is implemented in PR #96 and its pull-request dry-run passed (see [below](#increment-3-release-workflow)); the real publication has never run and cannot run until owner actions 1 to 5 are done. Increment 4, the released installer on Compose, is implemented (see [below](#increment-4-the-released-installer-installs-releases-on-compose)); its pull-request verification runs on the dry-run release, and its real smoke run on `main` is pending the same owner actions. Increments 5 and 6 are not started. Runs next** (owner decision 2026-12-13, [decision register](../../docs/decisions.md#definition-of-done-and-sequencing-owner-directed-2026-12-13)). Every increment can start: PRD 0031 increment 7 merged in PRs #83 (part A) and #88 (part B). The northstar is the owner's product architecture (12 Dec 2026), sections 04 and 05, which this plan follows without building beyond them.

## Decision (owner, 2026-12-12)

The owner's words: "Every module should be building a release for hosting on GH. The installer should just be grabbing finished releases." These decisions are recorded in the [decision register](../../docs/decisions.md). They replace the earlier gates D-1 to D-5, which R-1 to R-5 carry forward.

- **D-A Public development releases.** On each merge to `main`, CI publishes a signed development release of every first-party component to public GHCR packages under the `fuzzypeanut` organization, tagged `-dev.N`. That covers the platform service images, the seven native application packages and images, and the signed source index. SBOMs, license notices and vulnerability scan results are attached. Each release is marked not for production. Production release stays blocked by the [PRD 0061](0061-foundation-release-qualification.md) gates and owner production approval.
- **D-B Signing.** A dedicated release key, held as a GitHub Actions secret and usable only by a protected release job on `main` (a GitHub environment restricted to `main`). The owner can rotate or revoke it. Installations trust its public key. The release uses the existing scheme: publisher signing of packages, and `fp-registry sign-index` for the source index (PRD 0031), with a publisher key and an index key. No new scheme.
- **D-C The installer installs finished releases.** `suite.sh install` (Compose and Helm) installs from the published official source index and pulls images by digest instead of building. Building from source remains the contributor and offline path (the local directory source of PRD 0031 increment 7). This ends PRD 0031 Q7's interim.
- **D-D The installer ships inside each release.** Each release publishes its own installer next to the signed index and `suite.json`. Users download one file, or run a one-line `curl` for the latest release, with no clone and no checkout, so the installer always matches its release. `FP_SOURCE=local` stays the contributor and offline path. This replaces the exact revision match (former P-4).
- **D-E Official namespace.** First-party plugins use `org.fuzzypeanut`.

## Problem

Every installation builds all fifteen images from source and signs the applications with a key local to the installation (`org.example`). `container-candidates.yml` already builds the image inventory on AMD64 and ARM64 and scans it with Trivy. But nothing is published, no official key exists, images carry no per-artifact license notices, and PRD 0031 has no official source to configure. Installing needs a clone, a build toolchain and a checkout, which is slow, differs from host to host and is too heavy for Raspberry Pi-class hardware. The architecture requires the opposite: "Customer installer pulls verified artifacts; no local compilation."

## Goal

Each merge to `main` produces one signed, verifiable development release, including its own installer. A new installation downloads and verifies that installer, which installs the release by digest without a clone or build toolchain. A private or air-gapped installation does the same from a mirror.

## Requirements

| ID | Requirement |
| --- | --- |
| R-1 | **Build.** The release builds the `tools/distribution/images.tsv` inventory and the seven frontend bundles for AMD64 and ARM64. It builds from digest-pinned inputs and locked dependencies, with Cargo limited to four jobs, and both architectures have the same component set. Build jobs have `contents: read` only. |
| R-2 | **Versions.** N is the release workflow's `github.run_number`. Each component keeps its own base version and is released as `<base>-dev.N`. N is also the index `source.serial`, so it only increases. Images are pushed as multi-architecture image indexes to `ghcr.io/fuzzypeanut/<image>`, tagged `<base>-dev.N`. A tag that already exists is never overwritten. |
| R-3 | **Evidence.** Every image carries its BuildKit SPDX SBOM and provenance attestations, and the PRD 0061 N-1 to N-5 notice bundle inside the image. The notice bundle and the Trivy JSON are also attached to the image index digest as OCI referrers (`oras attach`). The release fails, and publishes nothing, when any of these is missing or the scan fails the existing `scan-image.sh` threshold. |
| R-4 | **Signing (D-B).** Each application package is signed by its existing packager with the official publisher key under the official namespace (R-12), and passes Registry admission through `verify-packages.sh`. The index is signed with `fp-registry sign-index` and the official index key. The platform pin list is signed with the publisher key, in the existing `sign-suite-candidate.sh` format. The pin list is the `assemble-suite.py` output: core and infrastructure image digests per architecture, the seven package versions and digests, the source revision, and the installer files' digests (R-14). The job verifies every signature against the public keys committed in the repository before anything is pushed. |
| R-5 | **Key custody (D-B).** There are two Ed25519 keys, because PRD 0031 D-5 requires an index key separate from publisher keys: `FP_RELEASE_PUBLISHER_KEY` and `FP_RELEASE_INDEX_KEY`. Both are secrets of the `release` environment, which deploys only from `main`. Only the publish job names that environment and holds `packages: write`. A key exists only as a mode-0600 file under `RUNNER_TEMP` during signing. It is removed in an `always()` step and never enters an artifact, log or OCI layout. |
| R-6 | **Publication.** The source tree is pushed as an OCI artifact, `ghcr.io/fuzzypeanut/source`, tagged `dev.N` and `dev`. The same tree is deployed unchanged to GitHub Pages at `https://fuzzypeanut.github.io/fuzzypeanut/`, the official HTTPS source. The tree holds `index.json`, `suite.json` and `suite.sig`, the installer files (R-14), and `blobs/sha256/` with manifests and frontend assets, as `contracts/sources/v1` requires. The index lists the latest release of each plugin and names its images by `ghcr.io` repository and digest. It lists `pkg-containers.githubusercontent.com` in `hosts` for GHCR blob redirects, and expires 30 days after signing. A weekly scheduled run re-signs the current index with a new serial, without rebuilding. |
| R-7 | **Not for production.** Image labels (`org.opencontainers.image.description`), the index `source.name`, `suite.json` (`"channel": "development"`) and the installer's output each say "development release, not for production". |
| R-8 | **Compose installer (D-C).** The released installer fetches `suite.json` and `suite.sig` from the official source and verifies them with the publisher key it carries, through the existing signed plan path (`fp.sh prepare`, `plan.py`). It pulls the core and infrastructure images by digest. It configures the official source with the index key fingerprint it carries and trusts the official publisher key for `org.fuzzypeanut`. It then installs the seven applications at the versions `suite.json` pins, through PRD 0031's fetch, provisioning and activation, and builds nothing. It refuses a `suite.json` whose installer digest differs from its own, so an installer never installs another release. `update` downloads and verifies the newer release's installer, then continues with it. |
| R-9 | **Helm (D-C).** `FP_TARGET=helm` takes the core image digests from the verified `suite.json`. Kubelet pulls application images by digest from GHCR or from an operator containerd mirror (PRD 0031 Q5). No image pull secret is needed, because the packages are public. |
| R-10 | **Source and offline path.** `FP_SOURCE=local` keeps PRD 0031 increment 7's behaviour. It builds from the checkout, signs with the installation's local publisher key and installs from the local directory source, without network access. That installation trusts its local key for the official namespace. PR CI keeps qualifying this path. |
| R-11 | **Rotation and revocation.** Each key has a documented, tested procedure. **Rotation:** store a new secret and commit the new public key beside the old one. Publish an overlap release in which installations trust both, then remove the old key. **Revocation:** delete the secret, remove the key from the committed trust, mark affected versions `revoked`, and apply ADR 008's emergency trust removal on installations. A new index key changes the source fingerprint, and `suite.sh update` updates it. |
| R-12 | **Official namespace (D-E).** First-party plugins move from `org.example.*` to `org.fuzzypeanut.*`. `org.example` stays for test fixtures only. Pre-release installations reinstall (PRD 0031 Q8). |
| R-14 | **Released installer (D-D).** Each release publishes `fuzzypeanut-installer.tar.gz`, which holds `suite.sh` and every file it reads (Compose files, Helm chart, helper scripts), and a small `install.sh` bootstrap. Each file has a detached signature (`.sig`) made with the publisher key, in the `sign-suite-candidate.sh` format, and `suite.json` records both digests. `install.sh` carries the publisher public key. It downloads the bundle, verifies its signature, unpacks it and runs `suite.sh install`, so `curl -fsSL https://fuzzypeanut.github.io/fuzzypeanut/install.sh \| bash` installs the latest release. Users who do not trust the `curl` path download either file and verify it with `openssl pkeyutl -verify -rawin -pubin` against the publisher key, whose fingerprint INSTALL.md and the repository publish. No checksum file and no new signing scheme. |
| R-15 | **Operation independent of the public site.** After installation, running applications and `start`, `stop`, `restore`, `reissue-certificates` and backups need neither GitHub Pages nor GHCR. Images stay in the local image store, and nothing re-pulls them. An expired official index only stops new installs and upgrades from it. On Helm, kubelet's pulls follow PRD 0031 Q5; operators who need independence there use a containerd mirror. |
| R-16 | **Mirrored and air-gapped installation.** `suite.sh mirror DIRECTORY` copies one release into a directory: the source tree unchanged, every image blob for the chosen architectures in its OCI layout, and the installer files. Installing with `FP_MIRROR=DIRECTORY`, or from an HTTPS copy of it, verifies everything against the same official keys and fetches nothing from the public site or GHCR. |
| R-13 | **Production stays blocked.** No step tags, labels or documents a release as production. PRD 0061 gates, [PRD 0051](0051-installation-complete-suite.md) criteria and owner production approval are unchanged. |

## Non-goals

- Production releases, release candidates and a stable channel.
- Cosign, Sigstore or any new signature format. Images are bound to signatures by digest, through the signed manifest or the signed `suite.json`.
- Publishing the Helm chart or the SDKs (PRD 0052 D-3) as separate artifacts. The chart ships in the installer bundle.
- **Declarative deployment manifest (follow-up).** The released installer will later accept a declarative, versioned deployment manifest with exact digests (architecture section 05, illustratively `fuzzypeanut install --manifest deployment.yaml --unattended`), together with the marketplace configurator, dependency resolution and managed infrastructure choices. Nothing here designs it. The installer bundle and the signed `suite.json` are what it will build on.
- Unikernel packaging (architecture section 04). Releases are minimal OCI images only.
- Installing any development release other than the latest from the HTTPS source. Earlier releases stay in GHCR by tag, and a mirror (R-16) can be made from any of them.
- Rebuilding only changed components. Every release rebuilds everything.
- fuzzypeanut.org hosting. A custom domain can replace the github.io URL later. If a custom domain is ever set on an organization site, the github.io URLs start redirecting and index fetches are refused (PRD 0031 I2-7). The configured URL must change at the same time.

## Plan decisions (routine; no owner approval needed)

- **P-1 Source location: GitHub Pages, not a GitHub Release asset.** The fetcher accepts only `https://host/path/` sources and never follows a redirect for an index (PRD 0031 I2-2, I2-7). Release asset downloads redirect to another host and cannot hold the `blobs/sha256/<hex>` paths the contract requires. A GHCR artifact alone is not an HTTPS source. Pages serves the tree as plain static files. The GHCR `source` artifact is the immutable per-release copy D-A asks for, and costs one `oras push`.
- **P-2 Superseded merges.** The release workflow uses one concurrency group and never cancels a running release. A merge whose pending release is superseded is covered by the next release.
- **P-3 The platform pin list is signed with the publisher key,** not a third key (D-B). Its bytes are not a manifest and fail manifest schema validation, so a pin-list signature cannot be passed off as a package.
- **P-4 Installer verification.** The bundle and `install.sh` are signed directly with the publisher key in the existing detached-signature format, rather than a signed checksum list. Verifying a file is then one `openssl` command, and `suite.json` still pins both digests. (The earlier exact revision match is withdrawn by D-D.)

## Owner actions (manual)

An agent must not do these. Run them in `bash` as `trollboy`. They are also on the [owner checklist](../../docs/owner-checklist.md#one-time-github-setup-for-prd-0040).

1. **Create the `release` environment, restricted to `main`, with yourself as required reviewer.**

   ```bash
   id=$(gh api users/trollboy --jq .id)
   jq -n --argjson id "$id" '{reviewers:[{type:"User",id:$id}],can_admins_bypass:false,
     deployment_branch_policy:{protected_branches:false,custom_branch_policies:true}}' \
     | gh api -X PUT repos/fuzzypeanut/fuzzypeanut/environments/release --input -
   gh api -X POST repos/fuzzypeanut/fuzzypeanut/environments/release/deployment-branch-policies \
     -f name=main -f type=branch
   ```

2. **Generate both keys straight into the environment's secrets.** The private key exists only in the pipe. Only the public half reaches the disk.

   ```bash
   set -o pipefail
   for name in publisher index; do
     secret=FP_RELEASE_$(tr a-z A-Z <<<"$name")_KEY
     openssl genpkey -algorithm ED25519 \
       | tee >(openssl pkey -pubout -out "release-$name.pub") \
       | gh secret set "$secret" --env release --repo fuzzypeanut/fuzzypeanut
   done
   sleep 1
   for name in publisher index; do     # print each public key's fingerprint
     printf '%s ' "$name"; openssl pkey -pubin -in "release-$name.pub" -outform DER | tail -c 32 | sha256sum
   done
   gh secret list --env release --repo fuzzypeanut/fuzzypeanut
   ```

   `release-publisher.pub` and `release-index.pub` are public. To rotate or revoke a key, follow [docs/release-keys.md](../../docs/release-keys.md) (R-11).
3. **Commit the public keys.** In a worktree on a new branch, write both public parts into `tools/installer/official-release.json`, then open a PR (an agent may do this step with the two `.pub` files, which are public):

   ```bash
   docker run --rm --network none --user "$(id -u):$(id -g)" -v "$PWD:/repo" -w /repo \
     python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7 \
     python -B tools/distribution/release-keys.py fill tools/installer/official-release.json release-publisher.pub release-index.pub
   ```

   The `publish` job refuses to sign until the committed public parts equal the secrets' (`release-keys.py check`).
4. **Enable Pages from GitHub Actions:** `gh api -X POST repos/fuzzypeanut/fuzzypeanut/pages -f build_type=workflow`. Then, under organization Settings → Packages, allow public packages.
5. **Turn the release path on** once the PR of action 3 has merged: `gh variable set FP_RELEASE_ENABLED --body true --repo fuzzypeanut/fuzzypeanut`. Until then, merges to `main` skip the release jobs instead of failing them. To pause releases, `gh variable delete FP_RELEASE_ENABLED --repo fuzzypeanut/fuzzypeanut`.
6. **Approve the first publish.** The next release run waits for your review: open the run in Actions and choose Review deployments.
7. **Make every GHCR package public.** New packages start private, and visibility can only be changed in the UI: organization → Packages → each package → Package settings → Change visibility → Public. There are 16 packages: 15 images and `source`. Afterwards, `docker logout ghcr.io && docker pull ghcr.io/fuzzypeanut/registry:<tag>` must succeed. A component added later needs the same step. Until it is done, that component's anonymous pull fails the release check.
8. **Optional, after the first publish:** remove yourself as required reviewer, so that each merge publishes unattended as D-A describes. If you keep the review, every release waits for you.

## Increments

Each increment is one PR from its own worktree, carries its own acceptance rows, and keeps `suite.sh install` working. No check is claimed until it has run.

1. **Notice bundles and SBOM coverage** (R-3; PRD 0061 N-1 to N-5). Each image and frontend bundle carries a notice bundle. The bundle is generated from the locked dependency graph and the built artifact by a mature generator such as `cargo-about`, not from hand lists. The candidate workflow fails without the bundle or with an unapproved license. The increment checks whether BuildKit SBOMs cover static Rust crates and bundled npm packages, and fills any gaps from the same inputs. Independent of PR #83; can start now.
2. **Official namespace** (R-12). Rename the first-party plugins to `org.fuzzypeanut.*` in manifests, packagers, installer policy, fixtures and documentation. PRD 0031 increment 7 has merged (PRs #83 and #88).
3. **Release workflow** (R-1 to R-7). `.github/workflows/release.yml` has three stages:
   - a read-only build matrix, reusing `build-image.sh` and `scan-image.sh`;
   - a `publish` job in the `release` environment, which creates the multi-architecture indexes and referrers, packages and indexes through a generalized `tools/installer/publish.py` (both architectures per entry), assembles the pin list with `assemble-suite.py`, then signs, verifies and pushes to GHCR;
   - a Pages deployment.

   The publish job also builds and signs the installer bundle and `install.sh` (R-14). The increment commits `tools/installer/official-release.json` with the official source URL, the namespace, the publisher public key and the index key fingerprint; the bundle carries that file. Owner actions 1 to 5 must be done before it can run, and 6 and 7 afterwards.
4. **The released installer installs releases on Compose** (R-8, R-10, R-15, R-16). The installer from the bundle takes the release path by default, and `FP_SOURCE=local` in a clone keeps the build path. `mirror` and `FP_MIRROR` are added. A `release-smoke` job in `release.yml` runs on AMD64 and ARM64 with no checkout: it downloads and verifies the just-pushed bundle, installs from the source tree as a local directory with images pulled anonymously from GHCR, then blocks egress and restarts. A second leg installs from a mirror with egress blocked throughout. Pages deploys only if both pass. INSTALL.md becomes the download-and-verify or `curl` instructions, and the PRD 0031 Q7 text is updated.
5. **Helm installs releases** (R-9). `FP_TARGET=helm` uses the same release, and `release-smoke` adds Restricted K3s on both architectures.
6. **Rotation and revocation** (R-11). The procedure is written in `docs/release-keys.md`. A CI test with test-only keys checks four cases:
   - during an overlap, installations trust both the old and the new key;
   - after the old key is removed, a package it signed is refused;
   - an index signed by a new index key is refused with `INDEX_KEY_MISMATCH` until `suite.sh update` changes the fingerprint;
   - a revoked version is refused with `VERSION_REVOKED`.

## Acceptance

| ID | Inc. | Criterion | Check |
| --- | --- | --- | --- |
| A-1 | 1 | Every image of the inventory, on both architectures, contains `/usr/share/licenses/fuzzypeanut/<image>/` with `LICENSE`, `NOTICE`, `THIRD-PARTY-NOTICES.txt` and `components.cdx.json` (Shell also keeps Gateway's). The notices list every third-party crate compiled for the target, which must equal `cargo tree -e normal --target <triple>`, the Rust standard library, musl, and every npm package and font rendered into the image's or application's frontend bundle, each with its license text. A crate or package under an unapproved or undeclared license, or with no license text, fails the build; a seeded GPL-3.0-only crate is refused. | `container-candidates.yml` `candidate` (`build-image.sh`, `describe_image.py`); `notice-policy` job |
| A-2 | 1 | For every image (more than the one Rust image and one frontend first planned), the Cargo and npm package set of the BuildKit SPDX SBOM equals the set in the image's notice bundles. | `describe_image.py` in every `candidate` job |
| A-16 | 1 | Each MPL-2.0 crate is listed with its source location; the seven OFL-1.1 font families of Presentations carry their license text and copyright. A dual-licensed component is used under its approved option. | Generator run per image; review of the bundles |
| A-17 | 1 | Each candidate job keeps `<image>.notices.tar`, the bundle in the image, next to its OCI archive and records its digest in the step summary, for increment 3 to attach as a referrer. | `container-candidates.yml` step summary |
| A-3 | 2 | `git grep org.example` matches only test fixtures and the recorded history in `docs/evidence`. The PR's installer qualifications pass. | `installer.yml`; review of the grep |
| A-4 | 3 | One run on `main` publishes all 15 images as two-platform indexes tagged `<base>-dev.N`, plus `source:dev.N`. Each index has, per platform, an SPDX SBOM, provenance, a notice-bundle referrer and a Trivy referrer. | `docker buildx imagetools inspect` and `oras discover` in the run's verify step |
| A-5 | 3 | The deployed `index.json` passes `fp-registry verify-index` against the committed fingerprint, with serial N. Every manifest verifies with the committed publisher key, and `suite.sig` verifies over `suite.json`. The Pages URL serves `index.json` with status 200 and no redirect. | Post-deploy verify step |
| A-6 | 3 | A pull request, or a run from any branch other than `main`, cannot reach the environment: the publish job is refused and no secret is exposed. A second run cannot overwrite an existing tag. | One dispatch from a branch, observed refused; unit check of the tag-exists guard |
| A-7 | 3 | No key material appears in the artifacts, the OCI layouts or the logs. | Search of the run's artifacts and the source tree for `PRIVATE KEY`; review |
| A-8 | 4 | On fresh Compose hosts (AMD64, ARM64) with no clone, the released installer, fetched by the `curl` line, verifies itself and installs the release. It runs no `docker build`, pulls each image by digest, and all seven applications open in Chromium. | `release-smoke` job; `suite-browser.mjs apps` |
| A-9 | 4 | A tampered bundle or `install.sh`, a tampered `suite.json`, a `suite.json` naming another installer digest, and an index signed by another key are each refused before any image is pulled. Each released file verifies with the documented `openssl` command. | `qualify.sh` refusal phases; the verify step runs the documented command |
| A-14 | 4 | With outbound traffic to public addresses blocked after installation, `stop`, `start` and `restore` succeed and the applications open (R-15). | `release-smoke` egress phase |
| A-15 | 4 | An install from a mirror directory with outbound traffic blocked throughout completes and contacts neither Pages nor GHCR (R-16). | `release-smoke` mirror leg |
| A-10 | 4 | `FP_SOURCE=local` installs offline (PRD 0031 I7-4) and passes the existing PR qualifications. | `installer.yml` |
| A-11 | 5 | `FP_TARGET=helm` from the release on Restricted K3s (AMD64, ARM64): the core pods run the `suite.json` digests, and the applications install from the official source. | `release-smoke` K3s legs |
| A-12 | 6 | Each rotation and revocation case of increment 6 yields its expected outcome. | Rotation test in CI |
| A-13 | all | No image label, tag or document calls a development release production-ready. | Review; label check in the verify step |
| A-18 | 2 | The first-party manifest sources (the six packagers and Calendar's template), the seven applications' sources, the capability contracts and the installer's policy files contain no `org.example`. Each generated Contacts, Calendar, Mail and Files manifest has publisher `org.fuzzypeanut` and an `org.fuzzypeanut.*` ID. A seeded `org.example` publisher fails the check. | `tools/distribution/check-namespace.sh` (`qualification.yml` `namespace`, `installer.yml` `preflight`); the four `tests/manifest.sh`; a negative run on a seeded copy |
| A-19 | 2 | The installer trusts its local publisher key for exactly `org.fuzzypeanut`. That trust covers `org.fuzzypeanut.*` plugins and nothing broader: not the bare namespace, `org.fuzzypeanutx.*`, `org.fuzzy.*` or `org.example.*`, and not another publisher name. | Registry unit test `the_official_publisher_key_covers_only_the_org_fuzzypeanut_namespace`; `check-namespace.sh` |
| A-20 | 2 | Every renamed application has a new release: Contacts `1.0.0-dev.25`, Calendar `1.0.0-dev.16`, Mail `1.0.0-dev.8`, Documents `1.0.0-dev.20`, Spreadsheets `1.0.0-dev.16`, Presentations `1.0.0-dev.13`, Files `1.0.0-dev.7`. A fresh Compose and Helm installation on AMD64 and ARM64 installs all seven under `org.fuzzypeanut`, passes the CardDAV phase and opens every application. | `installer.yml` `clean-install` and `helm`; `small-host.yml` `install-4gib` |
| A-22 | 3 | On a pull request, the build matrix builds all 15 images and the seven frontend bundles on AMD64 and ARM64 (the two architectures' bundles are byte-identical), and the dry-run with test-only keys generated in the job stages the complete release: 15 two-platform indexes tagged `<base>-dev.N` with, per platform, an SBOM, provenance, a notice-bundle referrer and a Trivy referrer; seven packages signed by their own packagers with the official key ID that pass Registry admission (`verify-packages.sh`) on both architectures; an index with serial N that verifies against the test fingerprint and lists every package; a `suite.json` with `"channel": "development"`, the revision and both installer digests, which `plan.sh` verifies and plans on both architectures; and the bundle, `install.sh` and `suite.json` signatures, each checked with the documented `openssl pkeyutl -verify -rawin -pubin` command. | `release.yml` `build` and `dry-run` (`release.sh stage`) |
| A-23 | 3 | A publish refuses, before signing anything, the committed `official-release.json` placeholders and any key whose public part differs from the committed one. | `release-keys.py check`; the dry-run's negative check against the committed file |
| A-24 | 3 | Publishing to a stand-in registry copies every image with its referrers and the source artifact (`dev.N`, `dev`), and checks each pushed digest. A second publish of the same release pushes nothing, and a release whose tag already exists with another digest is refused before any push. | `release.yml` `dry-run` (`release.sh publish` three times) |
| A-25 | 3 | The weekly path re-signs the published index with a higher serial and a new expiry, without rebuilding: `suite.json` and every blob stay unchanged. | `release.yml` `dry-run` (`release.sh resign`) |
| A-26 | 3 | The released `install.sh`, piped from `curl` against an HTTPS copy of the tree, prints the development-release notice, verifies the bundle, unpacks it (with the committed `official-release.json`) and runs its `suite.sh`. A bundle changed by one byte is refused and nothing is unpacked. | `release.yml` `dry-run` |
| A-27 | 4 | On a pull request, on AMD64 and ARM64 with no clone: the `install.sh` of the dry-run release (test-only keys), piped from `curl` against a local HTTPS copy of its tree, verifies and unpacks the bundle; its `suite.sh` verifies `suite.json` through `fp.sh prepare`, checks that it names this bundle's digest and version, verifies the index against the index key fingerprint `official-release.json` carries, loads every core and infrastructure image by its `suite.json` digest from the stand-in registry, builds nothing (each `fuzzypeanut-*` image has exactly the `suite.json` digest), installs the seven applications at the `suite.json` versions from the release's own tree as the `official` local directory source, trusting the release publisher key for `org.fuzzypeanut`, and all seven applications open in Chromium. | `release.yml` `release-install` (`tools/installer/tests/release-smoke.sh`) |
| A-28 | 4 | Each is refused and installs nothing: `suite.json` changed by one byte, a correctly signed `suite.json` naming another installer digest, and an index signed by another key. The first two are refused before any image is fetched; the index before any image except the release's own Registry image, its verifier, pinned by the verified `suite.json`. A tampered bundle stays refused by `install.sh` (A-26). | `release-install` refusal phase |
| A-29 | 4 | With every container's traffic to public addresses rejected after installation and no image pulled, `stop`, `start`, `backup` and `restore` succeed and the applications open (R-15 on a pull request). | `release-install` egress phase |
| A-30 | 4 | `suite.sh mirror DIRECTORY ARCH` copies the release (tree, installer files and every image blob of ARCH, the installer's helper image included). With the tree server and stand-in registry stopped, container egress rejected, the release's images and ORAS removed from the host, and `curl` unavailable to the installer, `FP_MIRROR=DIRECTORY bash DIRECTORY/install.sh` installs, pulls no image, and all seven applications open (R-16 on a pull request). | `release-install` mirror leg |
| A-31 | 4 | A clone still installs from source: `FP_SOURCE=local` is its default, and a clone refuses `FP_SOURCE=release`, a bundle `FP_SOURCE=local`. | `installer.yml`; `release-install` |
| A-21 | 2 | `suite.sh update` refuses an installation of `main`'s `org.example` applications before it changes anything, and that installation keeps running with every write. The rest of the upgrade qualification is rebaselined and reported `REBASELINED`, not `PASS`. | `installer.yml` `upgrade` (AMD64, ARM64): the namespace refusal phase and the `REBASELINED` line |
| A-40 | 6 | Publisher key rotation, overlap: the overlap release is still signed with the old key and commits the new key beside it. An installation's trust (`release.py trust`) then holds both keys active, packages signed with either are admitted, and the overlap revokes nothing. Without the overlap, a package signed with the new key is refused (`PUBLISHER_UNTRUSTED`). The publish job signs with whichever of the two publisher secrets holds the committed signing key, and refuses when neither does. | `release.yml` `dry-run`: `tools/distribution/tests/key-rotation.sh` (`write-keys.sh`, `release.sh stage` with `FP_PREVIOUS_SOURCE`) |
| A-41 | 6 | After the old key is removed from the committed trust, an updated installation's trust holds it revoked and a new installation's does not hold it at all. A package it signed is refused (`PUBLISHER_UNTRUSTED`) on both, while a package signed with the new key is admitted. The old key can no longer publish (`release-keys.py check`). | `key-rotation.sh` |
| A-42 | 6 | A release made with a new index key: its index is refused with `INDEX_KEY_MISMATCH` against the installed fingerprint, and verifies against the new fingerprint, which its installer bundle carries. | `key-rotation.sh` |
| A-43 | 6 | The first release after the publisher key is revoked lists, as revoked, every version of the previous release that the key signed. Selecting each one is refused with `VERSION_REVOKED`, and the release's own versions select. | `key-rotation.sh` |
| A-44 | 6 | An index signed with a new index key is refused with `INDEX_KEY_MISMATCH` against the fingerprint the installation configured, until `suite.sh update` changes it. The update records the new fingerprint, re-signs the index, removes the source and adds it back with the new fingerprint, and installs from it, keeping every write. | `installer.yml` `upgrade` (`upgrade.sh`, the installation's local source; AMD64, ARM64) |
| A-45 | 6 | The released installer names each refusal and installs nothing: `INDEX_KEY_MISMATCH` for an index signed by another key, and `VERSION_REVOKED` for an index, signed with the official index key, that revokes the pinned versions. | `release.yml` `release-install` refusal phase |
| A-46 | 6 | `docs/release-keys.md` gives, for the publisher key and the index key, the exact rotation and revocation commands, what installations do (update, and ADR 008 trust removal in the Shell), and what each step changes. | Review |

## Traceability

| Requirement | Increment | Implementation | Acceptance |
| --- | --- | --- | --- |
| R-1 Build | 3 | `release.yml` build matrix; `build-image.sh`, `build-frontend.sh` | A-4, A-22 |
| R-2 Versions | 3 | Version and serial from `run_number`; base versions in `images.tsv`; tag guard | A-4, A-6, A-22, A-24 |
| R-3 Evidence | 1, 3 | Notice generator; BuildKit attestations; `oras attach` | A-1, A-2, A-16, A-17, A-4, A-22 |
| R-4 Signing | 3 | Packagers through `publish.py`, `verify-packages.sh`, `sign-index`, `sign-suite-candidate.sh` format, `release-keys.py` | A-5, A-9, A-22, A-23 |
| R-5 Custody | 3 | `release` environment; job permissions; key files under `RUNNER_TEMP`; key search | A-6, A-7, A-23 |
| R-6 Publication | 3 | GHCR images and `source`; Pages; weekly re-sign | A-4, A-5, A-24, A-25 |
| R-7 Marking | 3 | Labels, index name, `suite.json` channel, installer output | A-13, A-22, A-26 |
| R-8 Compose | 4 | Released `suite.sh` release path (`tools/installer/release.sh`, `release.py`); `fp.sh prepare`; `release-keys.py` in the bundle | A-8, A-9, A-27, A-28 |
| R-9 Helm | 5 | Chart values from `suite.json` | A-11 |
| R-10 Local path | 4 | `FP_SOURCE=local` | A-10, A-31 |
| R-11 Keys | 6 | `docs/release-keys.md`; `release-keys.py` (overlap keys), `write-keys.sh`, `release.py trust`, revoked versions carried by `release.sh stage`, `suite.sh update` re-keys the source; `key-rotation.sh` | A-12, A-40 to A-46 |
| R-12 Namespace | 2 | Rename in manifests, packagers, sources, contracts, installer and tests; `check-namespace.sh`; `suite.sh update` refusal; `upgrade.sh` refusal phase | A-3, A-18 to A-21 |
| R-13 Production blocked | all | No production channel | A-13 |
| R-14 Released installer | 3, 4 | Bundle, `install.sh`, detached signatures, digests in `suite.json` | A-8, A-9, A-22, A-26 |
| R-15 Independent operation | 4 | No re-pull; local image store | A-14, A-29 |
| R-16 Mirrors | 4 (Compose), 5 (Helm via Q5) | `suite.sh mirror`, `FP_MIRROR` | A-15, A-30, A-11 |

## Increment 1: notice bundles and SBOM coverage

Status: implemented in PR #94. `Container candidates` run 49177199113 passed: all 28 image jobs (14 jobs on each of AMD64 and ARM64, with Gateway built in the Shell job) generated their bundles, passed `describe_image.py` (bundle present, SBOM crates and npm packages equal to the bundle) and passed the Trivy scan, which now also reads the embedded inventories. `notice-policy` passed. A-16 was checked by reviewing locally generated AMD64 bundles.

**Generator.** One script, `tools/distribution/notices.sh SOURCE COMPONENT ARCH OUTPUT [VITE_CONFIG...]`, serves every image; `build-image.sh` calls it with the image's row of `images.tsv`, whose new fourth column names the Vite builds whose output the image or its application package ships. Every step runs in a digest-pinned container.

- **Rust.** cargo-about 0.9.3 (release binary, SHA-256 pinned) resolves the crates compiled for `<arch>-unknown-linux-musl` from `Cargo.lock`, applies the policy in `tools/distribution/notices/about.toml` and supplies the license texts. `cargo tree -e normal --target` lists the same graph independently; the two must be equal. The Rust standard library notice (`COPYRIGHT-library.html`) comes from the toolchain image the Dockerfile builds with, and the musl copyright from that image's Debian `musl` package, at the version the Dockerfile pins.
- **npm.** The component's own Vite builds run from its lock file with one read-only plugin (`notices/vite-modules.mjs`) that records each module rendered into the bundle, stylesheets included, so the fonts that Presentations embeds are covered. A package that ships a pre-built bundle with its dependencies inside (exceljs, jszip, html2canvas) is recognized because none of its runtime dependencies is rendered separately; its runtime dependency closure from `package-lock.json` is listed as embedded in it. license-checker-rseidelsohn (locked in `notices/package-lock.json`) locates the license and NOTICE files. A package that ships no license file gets the SPDX standard text of its declared license from spdx-license-list, with its package.json author.
- **Assembly and policy.** `notices/assemble.py` applies the same `accepted` list to npm license expressions (one approved option of an `OR` suffices), writes `THIRD-PARTY-NOTICES.txt` (component list, MPL-2.0 source locations, license texts grouped by text, NOTICE files), copies `LICENSE` and `NOTICE`, and writes `components.cdx.json`, a CycloneDX inventory of the same components.
- **Image.** `build-image.sh` appends `COPY --from=fp-notices / /usr/share/licenses/fuzzypeanut/<image>/` to the final stage of a disposable Dockerfile copy. The runtime images stay `scratch`, with files added and no tooling. Application images carry the notices of their frontend module too, because the signed package's frontend is a single signed `main.js` that cannot hold another file; increment 3 also publishes the bundle next to the package and image.

**SBOM coverage finding.** The BuildKit SBOM scanner (`docker/buildkit-syft-scanner`, Syft 1.57.2) sees no Rust crate in a statically linked binary without `cargo auditable` data, and no npm package in a Vite bundle, which has no `package.json`. The existing runtime-image SBOMs confirm it: `docs/evidence/prd-0002/rust/*-runtime.spdx.json.gz`, `prd-0003/handoff/*.runtime.spdx.json.gz` and `prd-0004/runtime.spdx.json.gz` contain only the image itself, and crates appeared only when `Cargo.lock` was scanned separately. The scanner enables Syft's `sbom-cataloger`, which reads SBOM documents found in the image. The embedded `components.cdx.json` therefore fills the gap from the same inputs as the notices (N-3), and `describe_image.py` fails when the SBOM's Cargo and npm packages differ from the bundles'. Trivy also reads embedded CycloneDX files, so the candidate scan now covers those crates and packages.

**License findings.** No crate or bundled npm package is outside the policy apart from the documented MPL-2.0 exceptions (WebAuthn crates in fp-auth, `cssparser` and `dtoa-short` in Mail). Dual-licensed components use their approved option (`jszip`, `dompurify`, `rgbcolor`). `ical` 0.11.0 declares only a license file and is clarified by checksum. `isarray` 1.0.0 (inside the pre-built jszip and exceljs bundles) and `saxes` 5.0.1 (inside exceljs) ship no license file and receive the standard MIT and ISC texts.

| Requirement | Implementation | Acceptance |
| --- | --- | --- |
| N-1 Notice content | `notices.sh`, cargo-about, `vite-modules.mjs`, license-checker-rseidelsohn, `assemble.py` | A-1 |
| N-2 Inside the artifact, published next to it | `build-image.sh` `COPY` into `/usr/share/licenses/fuzzypeanut/<image>/`; `<image>.notices.tar` beside the OCI archive; referrer in increment 3 | A-1, A-17, A-4 |
| N-3 Locked graph and built artifact; SBOM from the same inputs | `Cargo.lock` with target filtering checked against `cargo tree`; modules rendered by the real Vite builds; `components.cdx.json` read by the BuildKit scanner | A-1, A-2 |
| N-4 MPL-2.0 and OFL notices | MPL-2.0 source locations in `THIRD-PARTY-NOTICES.txt`; Fontsource `LICENSE` files | A-16 |
| N-5 Fail on undeclared, unapproved or missing notice | `notices/about.toml`, cargo-about, `assemble.py`, `tests/notice-policy.sh` | A-1 |
| R-3 (increment 1 part) | All of the above in `container-candidates.yml` | A-1, A-2, A-16, A-17 |

## Increment 2 notes (official namespace)

- **Renamed.** The seven first-party plugin IDs and every capability, action, resource type, route prefix and URL under them (for example `org.example.contacts.lookup`, the Calendar attendee suggestions at `/api/v1/plugins/org.fuzzypeanut.contacts/suggestions`, and `org.fuzzypeanut.mail.scheduling`), in the packagers, Calendar's template, application sources, OpenAPI files, the capability contracts, the installer (`suite.sh`, `configure.py`, `publish.py`, `bundle.py`, `test-plan.py`), `verify-packages.sh`, the owner development tooling and the unit, service, signed and browser tests. The installer's publisher trust is `{"publisher": "org.fuzzypeanut", "namespace": "org.fuzzypeanut"}` under key ID `org.fuzzypeanut.fixture-key`. The synthetic contract fixtures (`contracts/fixtures/application.json`, `connector.json`, `ui-extension.json`) model the Calendar and Contacts applications, so they moved too, with publisher `org.fuzzypeanut`. The Shell harness's optional provider fixture became `org.fuzzypeanut.provider`, and the Registry conformance consumer `org.fuzzypeanut.reports`, because the harnesses sign them with the same key as the Calendar fixture.
- **Kept as `org.example` (third-party test fixtures).** Notes (`org.example.notes`, its source fixture and Gateway and Authorization unit tests), the Registry source fixtures (`components/registry/tests/sources.py` and `source_install.py`: Notes, Ledger, Forged, Withdrawn, Alpha, Beta, Other and their keys; `sources.py` maps the contract fixture back to `org.example`, because those tests exercise a third-party source), the signed source vectors (`contracts/fixtures/sources-vectors.json`, Notes and `index-test`), the deployment controller's `org.example.fixture` and `org.example.other`, `org.example.app` and `org.example.p{n}` in Registry unit tests, `org.example.addresses` in the provider selection test, and the generic `org.example.plugin.enable` action in the foundation contract example. Each stands for a plugin of another publisher, so it stays outside the official namespace on purpose. The Ledger installer fixture already uses `net.example`.
- **Migrations.** No migration hardcodes a first-party ID in SQL that runs. Mail's applied migration `0007_scheduling.sql` names `org.example.mail.scheduling` in its first comment only. It is left unchanged, because editing it would change its checksum, and nothing reads the comment. `components/contacts-starter/maintenance/purge.sql` is an operator maintenance script, not a migration, and now checks `org.fuzzypeanut.contacts`.
- **Upgrade path.** A plugin ID cannot change in place: its database, approval, permissions, grants and route prefix all belong to the ID, and renaming them would need migration tooling for an unreleased prototype, which AGENTS.md rules out. As R-12 and PRD 0031 Q8 say, pre-release installations reinstall. `suite.sh update` refuses an installation whose installed manifests are `org.example.*`, before it changes anything, and tells the operator to back up and reinstall (INSTALL.md section 10). Its application data does not carry over to the new IDs. The backup still restores with the earlier revision's installer. `upgrade.sh` installs the base revision, seeds data, checks the refusal and that the installation keeps serving every write, removes it, then runs the rebaselined update, failure, interruption and rollback qualification from this checkout (A-21).
- **Historical records** keep their IDs: `docs/evidence/`, `prds/Done/`, the `docs/verification-*.md` reports, `components/mail/VERIFICATION.md`, and the D-2 and D-5 findings in the gap analysis.

## Increment 3: release workflow

Status: implemented in PR #96. The pull-request build and dry-run are the verification: `Release` run 49212426779 (N = 1, revision `7393756`) passed all 28 build jobs and the `dry-run` job, which staged 16 artifacts (15 two-platform indexes and `source:dev.1`), admitted all seven packages on both architectures, published them to the stand-in registry, pushed nothing on the rerun, refused the conflicting tag, re-signed the index from serial 1 to 2, ran `install.sh` from `curl` and refused the tampered bundle. The real publication (A-4 to A-7 on `main`) has not run. It cannot run before owner actions 1 to 5, and nothing here claims it works: GHCR authentication, the environment's protection, package creation and visibility, and the Pages deployment are first exercised by the first real run.

**Workflow.** `.github/workflows/release.yml` has five jobs, with no permissions at the top level.

- `build` (`contents: read`), 28 jobs: AMD64 and ARM64 runners × 14 image jobs (Shell's also builds Gateway). Each runs `build-image.sh` (digest-pinned inputs, locked dependencies, four Cargo jobs, SBOM, provenance and the notice bundle), `build-frontend.sh` for an application (its `Web.Dockerfile`, or `tools/installer/web.Dockerfile` with the installer's pinned Node image), and `scan-image.sh` with the reviewed Trivy digest. Outputs go to a one-day artifact. It runs on pull requests that touch the release paths, and on `main` or a manual run once the release path is on.
- `dry-run` (`contents: read`), pull requests only: the same publish logic with test-only keys generated in the job and two throwaway local registries. See below.
- `publish` (`contents: read`, `packages: write`, environment `release`): on a push to `main` or a manual run, when the repository variable `FP_RELEASE_ENABLED` is `true`. It writes the two secrets to mode-0600 files under `RUNNER_TEMP`, runs `release.sh stage` with the committed `official-release.json`, then `release.sh publish` to `ghcr.io/fuzzypeanut`, and uploads the source tree as the Pages artifact. An `always()` step removes the keys and the GHCR credential.
- `resign` (same permissions and environment): the weekly schedule, `release.sh resign`.
- `pages` (`pages: write`, `id-token: write`, environment `github-pages`): deploys the tree, then fetches each top-level file from `https://fuzzypeanut.github.io/fuzzypeanut/` without following redirects and requires status 200 and the exact verified bytes (A-5). `actions/deploy-pages` authenticates with an OIDC token, so this job, not `publish`, holds `id-token: write`.

**Publish logic** (`tools/distribution/release.sh`, so the dry-run and the real run execute the same code).

1. `release-keys.py check` refuses to continue unless both keys' public parts equal those committed in `official-release.json`. The committed placeholders `UNSET-owner-actions-2-and-3` therefore stop a release before anything is signed (A-23).
2. Each image's two archives become one OCI image layout (`release-image.py merge`): an image index listing both platform manifests and their attestation manifests, annotated as a development release. The merge refuses an archive without exactly one Linux image of its architecture, without SBOM and provenance, or whose image lacks the development-release label. The layout is pushed to a local staging registry, and the notice bundle and Trivy report of each platform are attached to the index digest with ORAS, annotated `org.fuzzypeanut.platform`.
3. `publish.py`, generalized, runs each application's own packager with the official key and key ID (`FP_PUBLISHER_KEY_ID`; Contacts, Mail and Files now read it, and Calendar's version is set by `publish.py`), records index entries naming both platforms, and writes the unsigned index with the official source name, index key ID, `pkg-containers.githubusercontent.com` and a 30-day expiry. The just-built Registry signs it (`sign-index`) and verifies it against the committed fingerprint with serial N, selecting every package.
4. `verify-packages.sh` admits every package on both architectures against a trust file made from the committed public key. The Registry now runs natively and checks the target architecture's manifest in the index.
5. The installer bundle (`git archive` of `tools/installer` and `components/deploy` without tests, plus `LICENSE`, `NOTICE` and `INSTALL.md`; deterministic gzip) and `install.sh` (rendered from `tools/installer/install.sh.in` with the source URL, version and publisher key) are signed in the `sign-suite-candidate.sh` format and verified against the committed key.
6. `assemble-suite.py` adds `"channel": "development"`, the revision and both installer digests; the pin list is signed with the publisher key and verified by `plan.sh` for both architectures. `plan.py` accepts these three fields and validates them when present.
7. The output is searched for the keys' own text (A-7). The tree is pushed as `source:dev.N`, and every pushed digest and referrer set is checked.
8. `publish` checks every tag at the destination first. A tag that exists with another digest stops the run before any push; one with the same digest (a rerun) is skipped. It then copies each image with its referrers (`oras cp -r`), the source artifact, and moves `source:dev`.

**Keys.** The keys are generated by the owner straight into the environment's secrets (owner action 2); no key was generated or committed here. `official-release.json` holds the public parts only: the source URL, namespace, registry, publisher key ID `org.fuzzypeanut.release-1`, publisher public key and fingerprint, index key ID and index key fingerprint. Until owner action 3 replaces the placeholders, every publish is refused. This design was chosen over deriving the public parts at run time: the installer bundle must carry the trusted public key, so it has to be committed and reviewed, and a check is simpler and safer than a generated file. The bundle carries `official-release.json`; increment 4 makes the installer read it.

**Versions (R-2).** N is `github.run_number` of `release.yml`. Every run of the workflow increases it (pull requests and scheduled runs included), so releases on `main` have increasing, not consecutive, numbers. A rerun keeps N, which is why the tag guard accepts an identical digest. The base versions are the fifth column of `tools/distribution/images.tsv`: `0.1.0` for platform images, `1.0.0` for applications; the suite is `0.1.0-dev.N`. The weekly re-sign uses its own run number as the new serial, which is higher than the release it re-signs. Official versions are numbered independently of the locally built `1.0.0-dev.25` and similar; increment 4 must take that into account when an installation moves to the official source.

**What the dry-run proves** (A-22 to A-26): the build outputs of both architectures combine into valid two-platform indexes with all evidence; the packagers sign with an official key ID and the packages pass Registry admission on both architectures; the index, pin list, bundle and `install.sh` are signed and verify against the public parts recorded in an `official-release.json`; the committed placeholders are refused; ORAS publication with referrers, the tag guard, an idempotent rerun and the weekly re-sign work against a real OCI registry; the curl path of `install.sh` verifies and unpacks the bundle, and a tampered bundle is refused. It does not prove GHCR authentication or package creation, the `release` environment's branch restriction (A-6), anonymous pulls (owner action 7), or the Pages deployment (A-5).

**Limits.** At increment 3 the bundle's `suite.sh` still installed from a checkout; increment 4 adds the release path. Pull requests run the dry-run only when they change release paths (`release.yml`, `tools/distribution/`, `publish.py`, `plan.py`, `install.sh.in`, `official-release.json`, `web.Dockerfile`, the packagers).

| Requirement | Implementation | Acceptance |
| --- | --- | --- |
| R-1 | `build` matrix, `build-image.sh`, `build-frontend.sh`; frontend bundles compared across architectures | A-22; A-4 on `main` |
| R-2 | `run_number`, `images.tsv` base versions, `release.sh` tag guard | A-22, A-24; A-4, A-6 on `main` |
| R-3 | `release-image.py merge`, `oras attach`, `release-image.py referrers` | A-22; A-4 on `main` |
| R-4 | `publish.py`, packagers, `sign-index`, `verify-packages.sh`, `assemble-suite.py`, `sign-suite-candidate.sh`, `plan.sh`, `release-keys.py` | A-22, A-23; A-5 on `main` |
| R-5 | `release` environment, job permissions, key files and cleanup, key search | A-23; A-6, A-7 on `main` |
| R-6 | `oras cp -r`, `source:dev.N` and `dev`, `pages` job, `resign` job | A-24, A-25; A-5 on `main` |
| R-7 | Image labels and index annotation, `source.name`, `suite.json` channel, `install.sh` notice | A-22, A-26; A-13 |
| R-14 | Bundle, `install.sh.in`, detached signatures, digests in `suite.json` | A-22, A-26 |

## Increment 4: the released installer installs releases on Compose

Status: implemented in PR #105. Pull-request verification is the `release-install` job (A-27 to A-31): `Release` run 49617361544 passed it on AMD64 (installed in 129 s) and ARM64 (245 s) against the dry-run release `0.1.0-dev.40`, and the A-31 refusal also passed in `installer`. The real `release-smoke` on `main` (A-8, A-14, A-15) has never run: it needs owner actions 1 to 7.

**Release or source.** `release.sh` stage now puts `tools/installer/RELEASE` (the suite version) and the `official-release.json` the release is signed against into the bundle, and adds `tools/distribution/release-keys.py`. On `main` that file is the committed one; in the dry-run it is the test copy, so the dry-run's bundle installs the dry-run's release. A `suite.sh` with `RELEASE` takes the release path (`FP_SOURCE=release`); a clone takes the local path (`FP_SOURCE=local`), and each refuses the other. `install.sh` keeps the verified bundle next to the unpacked installer, so the installer can check that `suite.json` names its own bundle.

**Release path** (`tools/installer/release.sh`, sourced by `suite.sh`; `release.py`).

1. `suite.json` and `suite.sig` are verified with the publisher key from `official-release.json` by `plan.sh`. The version must be the installer's own, and the bundle digest its own bundle's; only then is the plan recorded with `fp.sh prepare`.
2. The index is fetched, and the release's Registry image, the first image fetched, verifies it with `verify-index` against the carried fingerprint (expiry enforced) and `--select` for each pinned version. This is the order behind A-28: the index check needs that one verifier image, pinned by the verified `suite.json`.
3. Images are fetched blob by blob by digest with ORAS (the release workflow's pinned image), from the tree when it has the blob and otherwise from the registry (`FP_IMAGE_REGISTRY`, default `ghcr.io/fuzzypeanut`), and every blob is checked against its digest. Each image is loaded with `docker load` from an OCI layout of exactly those blobs, named as the Compose files expect: `fuzzypeanut-<image>:<version>` for the platform, the controller's `repository:fp-<12 hex>` convention for PostgreSQL, VersityGW and the helper Python image. No `docker pull` and no build happens.
4. `release.py source` copies the verified index and every blob of the seven pinned versions for the host's architecture into `runtime/sources/official`, which is added as the local directory source `official` with the carried index fingerprint. `release.py trust` makes the Registry trust the release publisher key for exactly `org.fuzzypeanut`. The applications are then installed exactly as before, through PRD 0031's fetch, provisioning and activation.

**Mirrors** (R-16). `suite.sh mirror DIRECTORY [ARCH...]` writes the tree unchanged plus every image blob of each architecture, and Python's, into the tree's own `blobs/sha256`. A mirror is therefore itself a valid static tree. With `FP_MIRROR` (a directory or an HTTPS copy), the helper image is loaded from it first, everything else comes from it, and a missing blob fails instead of falling back to a registry. `install.sh` accepts `FP_MIRROR` too, so `FP_MIRROR=DIR bash DIR/install.sh` installs offline.

**Verification.** `release-install` (pull requests, AMD64 and ARM64) gets the dry-run's tree, refusal fixtures and the stand-in registry's storage as an artifact, and runs `tools/installer/tests/release-smoke.sh` from a sparse checkout that holds only the harness and the browser test. The installer under test is the one `install.sh` unpacks. `release-smoke` (main) runs the same script against the Pages artifact served locally, with images from GHCR, and `pages` now waits for it. The egress phases block containers with `DOCKER-USER`, as `qualify.sh` does, and check that no image was pulled. Host processes are not blocked, because the runner must keep its connection. Instead, the mirror leg stops the tree server and the stand-in registry, removes ORAS, so that using it would show up as a pull, and gives the installer a `curl` that records any call.

**Limits.** `update` and `rollback` of a release installation (R-8's "update downloads and verifies the newer release's installer") are not implemented. The released installer refuses them and changes nothing. That remains to do before this PRD is done, together with increments 5 and 6. `FP_TARGET=helm` from a release is increment 5.

| Requirement | Implementation | Acceptance |
| --- | --- | --- |
| R-8 | `release.sh` (installer), `release.py`, `plan.sh`, `fp.sh prepare`, bundle `RELEASE` and `official-release.json`; update not yet | A-27, A-28; A-8, A-9 on `main` |
| R-10 | `FP_SOURCE`; the local path unchanged | A-10, A-31 |
| R-14 | `install.sh` keeps the verified bundle and reads `FP_MIRROR` | A-26, A-27, A-30 |
| R-15 | Images loaded once into the local image store; official source under `runtime` | A-29; A-14 on `main` |
| R-16 | `suite.sh mirror`, `FP_MIRROR` in `suite.sh` and `install.sh` | A-30; A-15 on `main` |

## Increment 6: rotation and revocation

Status: implemented on branch `prd/0040-6-key-rotation`; verified in CI on PR #110 at `a559143`: Release run 49996355649 (`dry-run` A-40 to A-43; `release-install` A-45 on AMD64 and ARM64) and Complete-suite installer run 49996355743 (`upgrade` A-44 on AMD64 and ARM64). A-46 is a review item. Updating a published-release installation remains with the release update work (see Limits). No real key, secret or environment was created or changed.

The procedure for each key is [docs/release-keys.md](../../docs/release-keys.md). It reuses the existing mechanisms: the Registry's publisher trust, which only grows or revokes and withdraws approvals of packages a revoked key signed (ADR 008); the index `revoked` flag and `VERSION_REVOKED`; the source fingerprint and `INDEX_KEY_MISMATCH`; and source removal and re-adding.

- **Overlap keys.** `official-release.json` gains `overlapPublishers`: committed keys installations trust beside the signing key `publisher`. `release-keys.py` adds `add-publisher`, `sign-with`, `remove-publisher` and `index-key`, and `trust` covers every committed key. A key ID is never reused.
- **The overlap is signed with the old key.** An installation can verify a newer release only with a key it already trusts, so a rotation takes three releases: commit the new key (still signed with the old key), sign with it, then remove the old key. While it waits, the new private key is kept in a second environment secret, `FP_RELEASE_PUBLISHER_KEY_NEXT`, so it never sits outside the environment. `write-keys.sh` gives the publish and re-sign jobs the secret that holds the committed signing key.
- **Installer trust.** `release.py trust` writes every committed key as active. A key the installation trusted before and the release no longer commits stays in the file, revoked, because the Registry accepts no other transition.
- **Revoked versions.** The publish job's `stage` reads the previous published release (`FP_PREVIOUS_SOURCE`) and verifies its index against the committed index key. It carries its revoked versions forward, and marks revoked every version it lists that a key no longer committed signed (`release-image.py revoked`). The installer, `release.py source` and `mirror` skip revoked versions, whose blobs the release no longer carries.
- **New index key.** `suite.sh update` records the fingerprint the installer trusts (`index_fingerprint`) and re-signs the local index when its key changed. When the platform's configured fingerprint differs, `configure_source` removes the source and adds it back with the new fingerprint. The released installer's refusals now name the Registry's code.

**Verification.** In the pull-request `dry-run`, `key-rotation.sh` follows the documented steps with test-only keys. It stages four further releases with `release.sh stage`, as the publish job does, with keys written by `write-keys.sh`: the overlap release, one signed with the new key, one with a new index key, and the release that revokes the old key (A-40 to A-43). `release-install` refuses the revoking release's index with `VERSION_REVOKED` (A-45). The `upgrade` qualification replaces an installation's index key before its update (A-44).

**Limits.** `update` of an installation made from a published release is being added separately. That update must verify a newer release with any committed publisher key, apply `release.py trust` to the Registry, and run the shared `index_fingerprint` and `configure_source` steps (docs/release-keys.md, "Dependencies on the release update"). Until then, A-44 is verified on the installation's local source, which runs the same steps. The publish job's read of `ghcr.io/fuzzypeanut/source:dev` first runs on `main`, like the rest of the real publication (owner actions 1 to 7).

| Requirement | Implementation | Acceptance |
| --- | --- | --- |
| R-11 rotation | `overlapPublishers`, `release-keys.py`, `write-keys.sh`, `release.py trust` | A-40, A-41, A-46 |
| R-11 revocation | `release-keys.py`, `release.sh stage` (`FP_PREVIOUS_SOURCE`), `release-image.py revoked`, Shell publisher revocation (ADR 008) | A-41, A-43, A-45, A-46 |
| R-11 index key | `release-keys.py index-key`, `suite.sh` `index_fingerprint`, `publish`, `configure_source` | A-42, A-44, A-45 |

## Dependencies

- [PRD 0031](../Done/0031-installation-from-sources.md) increment 7 (PRs #83 and #88, merged): the local source, `publish.py`, and the installer's install-from-source path.
- [PRD 0061](0061-foundation-release-qualification.md): notice gates N-1 to N-5, and the production gates, which stay open.
- [PRD 0052](0052-component-repositories.md) R-5 and R-6: moved components later publish through this same scheme from their own repositories.
- ADR 008: key custody, overlap rotation and emergency trust removal.

# PRD — Stable releases: version 1.0 and the stable channel

Status: **In progress. The owner confirmed [decisions S-1 to S-9](#owner-decisions) on 2026-12-28; S-10 and S-11 are still provisional. Nothing may be tagged or published under it yet.** Work that publishes nothing may proceed. Creating keys and environments, publishing and approving 1.0 for production stay with the owner.

## Problem

[PRD 0040](0040-official-container-distribution.md) publishes `-dev.N` builds marked "not for production" and excludes a stable channel. The code enforces that:

- `tools/installer/plan.py` refuses any `channel` other than `development`, and accepts an AMD64-only release only as `0.Y.Z-dev.N`. `assemble-suite.py` has the same AMD64-only rule. An AMD64-only 1.0.0 therefore cannot be assembled or installed.
- `release-image.py merge` requires the label "development release, not for production" inside every image. Removing it later would change the image digest, so today's images cannot be promoted without a rebuild.
- The four application repositories Files, Contacts, Calendar and Mail have a second release path (see [below](#one-release-path)).

On 2026-12-28 the platform repository and those four had no tag, GitHub release, environment or Actions variable. The formats can therefore still change without breaking a published installation.

## Goal

The owner promotes one qualified development build to `1.0.0`. Users install exactly the image and frontend bytes that were qualified, update to later stable releases, and can return to the release before an update.

## One release path

| | Platform `release.yml` | Files, Contacts, Calendar, Mail `release.yml` |
| --- | --- | --- |
| Trigger | Merge to `main`, once `FP_RELEASE_ENABLED` is set | A `v*` tag; the `publish` job does not check `FP_RELEASE_ENABLED` |
| Image | `ghcr.io/fuzzypeanut/<app>:1.0.0-dev.N`, N from the platform's run number | The same repository, `ghcr.io/fuzzypeanut/<app>:<tag>` |
| Package | `org.fuzzypeanut.<app>`, key ID `org.fuzzypeanut.release-1` | The same plugin ID and, by default, the same key ID |
| Keys | The `release` environment | Repository secrets, in no protected environment |
| Source index | The platform's Pages site | Each repository's own Pages site |

So one version can name two different builds. The tag guard only stops the second push. The publisher key would need a copy in four more repositories, and an installation could see two official sources for one application. Documents, Spreadsheets, Presentations and `fp-auth` have no publishing workflow.

**Only the platform publishes** (decision S-1). It already builds every application from the exact commit in `compat/suite.json` and qualifies the suite together. Application repositories keep their build, scan and dry-run with test keys. This amends [PRD 0052](0052-component-repositories.md) R-5, which had each repository publish its own signed releases.

## Requirements

| ID | Requirement |
| --- | --- |
| R-1 | **One publisher.** Only the platform repository publishes `org.fuzzypeanut.*` packages, `ghcr.io/fuzzypeanut/*` images and an official index. The application repositories lose their `publish`, `resign` and `pages` jobs and keep the dry-run and installation test. |
| R-2 | **Versions.** A stable version is `X.Y.Z` without a suffix. The suite and all platform images, `fp-auth` included, share the suite version, first `1.0.0`. Each of the seven applications has its own version, first `1.0.0`. `images.tsv` holds the base versions. A published version never gets other content, so an application whose package or image digest changed needs a higher version. |
| R-3 | **Development builds after a stable release.** The base versions move past the last stable ones before the next development publish. The Registry matches a prerelease only when the range names that same `X.Y.Z`, so `>=1.0.0-dev.1 <2.0.0`, which the packagers use today, refuses `1.0.1-dev.N`. **Decision (coordinator, 2026-12-28), for the first development release after 1.0.0:** the Registry changes, not the packagers. A range that names a prerelease anywhere then accepts every prerelease between its bounds, except prereleases of an excluded upper bound (`<2.0.0` refuses `2.0.0-dev.1`); a range without one accepts stable versions only, as today. The packagers cannot solve this, because comparators are only joined with AND and an application cannot know the next base of one it depends on. `release.sh` must then also derive the suite's development version from the new base instead of the fixed `0.1.0`. `plan.py` and `assemble-suite.py` also accept an AMD64-only development release only as `0.Y.Z-dev.N`; if #246 has not ended by then, that rule must admit the next base too. |
| R-4 | **Channels.** `suite.json` has `"channel": "stable"` or `"development"`. A stable suite has a stable version and names its candidate (version and `suite.json` digest). Mixed combinations are refused. Stable has its own description file beside `official-release.json`, source name, GHCR source tags (`source:X.Y.Z`, `source:stable`) and URL `https://fuzzypeanut.github.io/fuzzypeanut/stable/`. Development moves from the site root to `/dev/`. |
| R-5 | **Signed stable index.** It uses the existing format and `fp-registry sign-index`. It lists the current stable version of each application, carries revocations forward, expires after 30 days and is re-signed weekly without a rebuild. A daily check of the public site, `index-expiry.yml`, fails when an index has less than 20 days left, so a signing that failed or still waits for an approval is noticed in time. Its serial is the signing time in UTC seconds, which exceeds every development serial (run numbers) and never goes back, so the Registry does not answer `INDEX_ROLLBACK`. |
| R-6 | **One Pages site, two trees.** A Pages deployment replaces the whole site. Every deployment therefore assembles both trees from the published `source:dev` and `source:stable` and verifies both. |
| R-7 | **Neutral images.** Image labels stop stating a channel. They say that a build is for production only when a signed stable `suite.json` names its digest. Index, `suite.json`, `install.sh` and installer output of a development release still say "not for production". This amends PRD 0040 R-7. |
| R-8 | **Promotion without rebuilding.** `release.sh promote CANDIDATE VERSION` reads a published `dev.N` by digest, verifies its signatures and evidence, and tags the same image index digests with the stable versions. It re-creates only signed metadata, from the candidate's revision: the seven manifests, the index, the installer bundle, `install.sh` and `suite.json`. The image index keeps its `-dev.N` version annotation, because changing it would change the digest. |
| R-9 | **Fresh evidence.** Promotion repeats the vulnerability scan on the candidate's digests with current data, and refuses a candidate older than 30 days. |
| R-10 | **Stable keys.** Stable has its own publisher and index key. The publisher key is in a `stable` environment restricted to `main`, with the owner as required reviewer. The index key is also in a second environment, `stable-index`, restricted to `main`, without a reviewer, for the weekly re-signing: an index key cannot sign packages. `release.sh resign` must work with the index key alone. After a change of a signing or index key, the release description names the last release made with the old keys by the digests of its `suite.json` and `index.json`. Only these are still read with their own keys; otherwise every command stops, so that no revocation is lost. A stable index older than the one that Pages serves is refused. Development releases publish unattended on each merge and must not hold a key that signs stable. |
| R-11 | **Development to stable.** The last development release before 1.0.0 accepts the stable channel and commits the stable publisher key in `overlapPublishers`. `FP_RELEASE_URL=<stable URL> suite.sh update` then moves it to stable with its data. The stable installer does not commit the development key, so this depends on R-17. Each committed key verifies only a suite of its own channel. The stable installer goes on only if the installation's Registry trusts the stable key. An installation newer than the stable release's candidate is refused, because older code would run on newer data; it waits for a stable release made from its version or later. The development installer accepts a stable release only from an address given for it, not from its own development address. In every other case each channel's installer refuses the other's releases and installations, so nothing but a rollback leads from stable to development. |
| R-12 | **Stable to stable.** `suite.sh update` follows the stable URL that the installer carries. It works from the previous stable release and from the oldest supported one. It never moves an installation to a development release. |
| R-13 | **Rollback.** `suite.sh rollback` returns to the release before the last update from the pre-update backup, offline, also from stable to development. Writes made after the update are lost, and the command and INSTALL.md say so. The channel itself never goes back: a bad release is marked revoked (`release.sh revoke`, run by the stable workflow) and replaced by a higher version. A promotion that lists a revoked version is refused, so the applications need higher versions too. |
| R-14 | **Gates.** Promotion needs a committed record, `docs/releases/X.Y.Z.json`, naming the candidate, its `suite.json` digest, and an outcome and evidence link for each [gate](#gates-that-block-100). It refuses a missing or open gate, or evidence for another candidate. |
| R-15 | **Owner approval.** The owner approves twice: G-9 in the release record, in a pull request that the owner merges, and the `stable` environment review of that promotion run. No agent or workflow may supply either. |
| R-16 | **AMD64 only.** The signed `platforms` map of a stable release holds exactly `amd64` until [#246](https://github.com/fuzzypeanut/fuzzypeanut/issues/246) ends the pause. README, INSTALL.md, the release notes and `install.sh` state "Linux AMD64 (x86-64) only; ARM64 is not supported yet". On another architecture `install.sh` stops with that text before it downloads the bundle. |
| R-17 | **Trust order in `update`.** Today `update` revokes a publisher key that the new release no longer commits before it replaces the applications, so the running applications lose their trusted publisher in the middle of the update. It must first trust the new keys beside the old ones, then replace the applications, and only then revoke the dropped keys. An interrupted update must leave either the old or the new trust, never neither. This affects any key rotation, not only the move to stable. |
| R-18 | **Update after an emergency revocation.** Revoking a stolen publisher key in the Administrative Shell withdraws every application it signed. The new release's `install.sh update`, whose key the operator has checked, must then replace those applications, keep their data, and never trust the revoked key again. This also holds if an administrator had disabled one of them (R-20). `update` must not accept a release signed with a key that the installation has revoked, and must refuse a new release that would leave an application withdrawn for that reason. An application that does not run for another reason is not replaced silently. |
| R-19 | **Revocations outlive a rollback.** The pre-update backup holds the publisher trust of that time. A rollback may trust a key again that the update only dropped, because the earlier release needs it. A key revoked in the Shell stays revoked, in this and every later rollback. So does a key that the update revoked and the newer release names in `revokedPublishers` of its signed `official-release.json`. If the update failed before it revoked a named key, the rollback names the key and points to the Shell. A rollback on request to a release signed with such a key is refused and changes nothing. The automatic rollback of a failed update proceeds, warns and leaves those applications withdrawn. If the revocations cannot be read, rollback stops unless the operator passes `--ignore-revocations`. `restore` of a named backup refuses to trust a key again that was revoked for good, unless the operator passes the same option. It also refuses while the current data exists but the database does not answer. Without an installation or its data, or after a restore that did not finish, it goes on and warns. A refused rollback or restore changes nothing. |
| R-20 | **Applications that do not run.** An update neither fails because an application is disabled, uninstalled or was never installed, nor switches one on. A disabled application keeps its data and is enabled afterwards at the new release, with a fresh permission review. The review shows the network access and secrets that the new release declares for the first time, and enabling is refused (`INPUTS_UNAPPROVED`) until the administrator approves exactly those. If the new release of an application requires one that does not run, it becomes disabled as well, and `update` lists all such applications before it stops the first one. An application that is enabled but does not run for another reason still stops the update. |

## Gates that block 1.0.0

From [PRD 0061](0061-foundation-release-qualification.md), all on AMD64 and on the candidate itself:

| Gate | Content | Cleared by |
| --- | --- | --- |
| G-1 | Notices N-1 to N-5 in every published artifact | CI |
| G-2 | No open critical or high finding without a reviewed exception, infrastructure images included; VersityGW and Presentations advisories | CI; owner for exceptions |
| G-3 | Automated accessibility checks, and the manual screen-reader reviews | CI; owner |
| G-4 | Recovery and revocation with several replicas; production failure and recovery; supported workload credential provisioning | Engineering |
| G-5 | Sustained collaboration in Documents, Spreadsheets and Presentations at full load, on Compose and Restricted K3s. It runs outside GitHub, whose runner is too small, and its output is part of the record ([how](../../docs/releases/README.md#the-office-test-at-full-load-g-5)) | Engineering |
| G-6 | Shared-calendar CalDAV writes on signed Compose and K3s; the security and operational qualification of Contacts, Calendar and Files | Engineering |
| G-7 | OIDC browser cases and seven-application replacement parity on Restricted K3s | Engineering |
| G-8 | The other items marked *release* on the [owner checklist](../../docs/owner-checklist.md) | Owner |
| G-9 | Production approval | Owner |

PRD 0061's ARM64 gates do not block 1.0.0 (decision S-6). The first real development publication (PRD 0040 owner actions) comes first, and with it PRD 0051 I-4 and PRD 0052 R-6.

## Acceptance

| ID | Req. | Criterion |
| --- | --- | --- |
| A-1 | R-1 | No workflow in the seven application repositories or `fp-auth` has `packages: write`, a Pages deployment or a publisher secret. Their dry-runs still pass. |
| A-2 | R-2, R-3 | A promotion that reuses a published version with another digest is refused before any push. A development publish whose base version is not above the last stable one is refused. A Registry test accepts updates from `1.0.0` to `1.0.1-dev.1`, to `1.0.1-dev.2`, to `1.0.1`, including Calendar's dependency on Contacts. |
| A-3 | R-4, R-16 | `plan.py` tests: AMD64-only `1.0.0` stable is accepted. Refused are stable with `-dev.N`, development with `1.0.0`, stable without a candidate, an unknown channel, and any request for `arm64`. |
| A-4 | R-5, R-6 | After a development publish the served stable tree is byte-identical to the one before it, and the reverse. A re-signed stable index has a higher serial, and `suite.json` and every blob are unchanged. |
| A-5 | R-7, R-8 | For all 15 images, the digest under the stable tag equals the candidate's. Each stable manifest differs from the candidate's only in version, key ID and signature, and the frontend digests are equal. The promotion log shows no image or frontend build. |
| A-6 | R-9, R-14 | Promotion is refused for an open gate, a missing gate, evidence for another candidate, a candidate older than 30 days, and a seeded high vulnerability. Each refusal happens before a key is read. |
| A-7 | R-10, R-15 | A pull request or another branch cannot reach either stable environment. The development jobs cannot read a stable key. Without the owner's review nothing is signed. |
| A-8 | R-11 to R-13 | On Compose and on Restricted K3s, with seeded data in each application: the last development release updates to `1.0.0`, `1.0.0` to `1.0.1`, and each rolls back with egress blocked. After every step the versions, digests and Registry trust are the expected ones (on stable, the development key is not active), the seeded data is intact and all seven applications open. |
| A-9 | R-12, R-13 | A stable installation offered a development tree or an older stable release refuses it and changes nothing. A revoked stable version is refused with `VERSION_REVOKED`. |
| A-10 | R-16 | `install.sh` on a simulated `aarch64` host prints the AMD64-only text, exits non-zero and downloads nothing. A search finds no ARM64 support claim in the user documents. |
| A-11 | all | After the real 1.0.0 promotion, a fresh Compose host and a fresh Restricted K3s host install from the public stable tree by the documented command, before Pages serves it. |
| A-12 | R-17 | An update to a release that drops the installation's publisher key replaces all seven applications while both keys are active, and afterwards the dropped key is revoked. Interrupted before the last replacement, it can be resumed or rolled back with every application trusted. |
| A-13 | R-18 | On Compose, with seeded data: after the installed release's publisher key is revoked, no application is active. `install.sh update` of a release signed with another key brings back all seven with their data, and the revoked key stays revoked. A Registry test with real packages covers the replacement plan, and refuses a quarantined application. The older installer refuses a release signed with the revoked key. |
| A-14 | R-19 | Against a real PostgreSQL: a dropped key is active again after a rollback. A key revoked in the Shell or named by the newer release is not, also when the rollback was interrupted and run again, and after a later update. A named key that is still trusted is reported. `restore` of a backup that trusts a revoked key is refused before anything stops. A requested rollback to a release signed with a revoked key changes nothing. |
| A-15 | R-5, R-10 | For each channel, with a key directory that has no publisher key: `release.sh resign` re-signs a published index with a higher serial and a new expiry, and `suite.json`, its signature and every blob are byte-identical. A serial that does not rise and another index key are refused, and the published tag does not move. The same directory cannot stage a release, and the weekly job reads no publisher secret. |
| A-16 | R-12 | The oldest supported stable release updates directly to the newest one, skipping those between. Test-key releases check that its installer verifies the new release and hands over to the new installer, and that it refuses, without a change, a release signed with a key it does not carry. From the second stable release on, promotion repeats this with the published releases and seeded data on Compose and Restricted K3s. |
| A-17 | R-20 | A Registry test with real packages: with a disabled consumer, its provider is replaced. The consumer stays disabled and is then enabled at the new release through the Shell's interface, also when the earlier publisher key was revoked after the disablement. Without the exact approval of its newly declared secret it is refused, and nothing is approved. An older or untrusted release, an uninstalled and a never installed application are refused as replacements. On Compose, a whole update with Contacts disabled succeeds, leaves Contacts and Calendar disabled at the new packages, both are then enabled in the Shell and run with their data, and the rollback returns to Contacts disabled and Calendar enabled. On Restricted K3s, Contacts is updated while disabled and enabled afterwards. |

**How A-8, A-9 and A-11 are rehearsed.** The pull-request job `release-install` runs `release-smoke.sh` on Compose and Restricted K3s with releases signed by test keys: the development release N moves to `1.0.0` and back, `1.0.0` is installed anew from its mirror with no network, is withdrawn while it runs, moves to `1.0.1` and back. On Compose, `install.sh` of `1.0.0` also installs it from its address. Limits:

- All releases come from one build, so their platform images are equal (PRD 0040 increment 7).
- Until the ranges of R-3 accept later prereleases, no development release can carry application versions above `1.0.0`. `tests/next-stable.sh` therefore raises them during the promotion of `1.0.1`, in a throwaway checkout.
- That nothing uses the network during a rollback or the installation from a mirror is proven only by the hosted job, which blocks the containers' public traffic with a firewall rule.
- The real keys, environments, GHCR and Pages are not involved. A-11 stays open until the real 1.0.0.

## Implementation order

Each piece is one pull request per repository. Pieces 1 to 6 publish nothing.

1. **Formats that accept stable** (R-4, R-7, R-16; A-3, A-10): `plan.py`, `assemble-suite.py`, neutral labels in `build-image.sh` and `release-image.py`, channel text and architecture check in `install.sh.in`, and the `/dev/` URL. Merge this before the first development publication, so that every published image can be promoted and no published address moves. Each channel's installer refuses the other channel; piece 5 opens the one step of R-11.
2. **One release path** (R-1; A-1): Files, Contacts, Calendar and Mail, one small pull request each, and the PRD 0052 R-5 text.
3. **Versions and ranges** (R-2, R-3; A-2).
4. **`release.sh promote`** with test keys in the pull-request dry-run (R-5, R-8, R-9; A-5).
5. **Trust order in `update`, then update and rollback qualification** with the dry-run releases (R-11 to R-13, R-17 to R-20; A-8, A-9, A-12 to A-14, A-16, A-17).
6. **Stable workflow, gate record and documents** (R-6, R-10, R-14, R-15; A-4, A-6, A-7, A-15): the workflow, the shared Pages job, INSTALL.md, SECURITY.md (supported versions), `docs/release-keys.md` and the owner checklist.
7. **Owner:** create the stable environments and keys, publish the last development release, clear the gates and approve 1.0.0 (A-11).
8. **After 1.0.0, before the first development release that follows it** (R-3): pull request #305, with which a version range that names a prerelease accepts later ones too, and higher base versions of all seven applications and of the eight platform images, from which the suite then takes its own version. It must not merge before 1.0.0 is published. Without it no development release after 1.0.0 can be made, and so no candidate for `1.0.1`.

## Owner decisions

The owner confirmed the recommended answers to S-1 to S-9 on 2026-12-28. S-10 and S-11 were added later. They are implemented, and **provisional** until the owner confirms them.

| ID | Question | Answer |
| --- | --- | --- |
| S-1 | Which repository publishes the applications? | Only the platform. Amend PRD 0052 R-5. |
| S-2 | What do the first stable versions look like? | `1.0.0` for the suite, the platform images and all seven applications. Applications are numbered separately afterwards. The SDKs stay at 0.x and outside this promise until PRD 0052 D-3 publishes them. |
| S-3 | Promote or rebuild? | Promote the qualified digests and re-sign the metadata. |
| S-4 | Separate keys for stable? | Yes, a publisher and an index key. The alternative, one pair for both channels, is simpler, but every unattended development publish would then hold the key that signs stable. |
| S-5 | Where does each channel live? | `/stable/` and `/dev/` on the existing Pages site. |
| S-6 | May 1.0.0 ship while the ARM64 gates are open? | Yes, as AMD64 only. #246 resumes ARM64 after stable 1.0. |
| S-7 | Which open PRDs must be done before 1.0.0? | Sections A and B of the [execution order](../README.md#execution-order), plus the settings PRDs 0069 and 0071. PRD 0053 is not among them: it moved to section F. Office fidelity (0049, 0050), mail hosting and section F can follow. *Added by the owner on 2026-12-29:* 1.0.0 ships with mail hosting switched off, and it comes as soon as possible after 1.0.0. *Added by the owner on 2026-12-30:* publishing the SDKs ([PRD 0052](0052-component-repositories.md#open-decisions) D-3) may follow after 1.0.0. |
| S-8 | Which stable releases get fixes? | Only the latest stable release. Updates are tested from the previous and the oldest 1.x release. |
| S-9 | Who approves production, and how? | The owner alone, per release, with both steps of R-15. |
| S-10 | What does a rollback do with a revoked publisher key? | *Provisional.* It stays revoked, and a requested rollback to a release signed with it is refused (R-19). |
| S-11 | What does an update do with an application whose required application is disabled? | *Provisional.* It disables it too, and says so. The new release cannot start without its requirement (R-20). This is not only Calendar without Contacts: if a new release of Documents, Spreadsheets and Presentations is the first to require Files, an installation with Files disabled or uninstalled loses its three running Office editors with that update. The alternative is to refuse such an update until the administrator enables or installs the required application. |

## Non-goals

- Release candidates, long-term support, several stable lines at once, and automatic updates.
- ARM64, new signature formats, and publishing the SDKs or the Helm chart separately.
- Changing any PRD 0061 gate.

## Dependencies

[PRD 0040](0040-official-container-distribution.md) (release workflow, keys, update and rollback), [PRD 0051](0051-installation-complete-suite.md) (installer), [PRD 0052](0052-component-repositories.md) (component pins and repositories), [PRD 0061](0061-foundation-release-qualification.md) (gates).

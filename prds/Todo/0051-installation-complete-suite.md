# PRD — Reproducible installation of the complete native suite

Status **Implemented except I-4's published packages.** `suite.sh` installs and operates the complete suite on Compose and Helm through the local source of PRD 0031, from the standalone repositories pinned in `compat/suite.json` ([PRD 0052](0052-component-repositories.md)). The installer already refuses a release whose packages, images or dependencies differ from its signed plan. I-4 still requires verification of published packages under [PRD 0040](0040-official-container-distribution.md) (R-8, A-8).

**[Owner decision of 2026-12-24](https://github.com/fuzzypeanut/fuzzypeanut/issues/246).** Run complete installation, upgrade, recovery and removal on both Compose and Helm on Linux AMD64. Resume native ARM64 builds after stable 1.0 and complete dual-architecture qualification before claiming ARM64 support.

## Problem

Today, installing the seven first-party applications means bootstrapping the development platform and then performing per-application signed operator procedures by hand. Those procedures include packaging, signing, staging, approval, install intents, fence credentials, egress approvals and a coordinated Registry generation. Only Contacts, Mail and Files have partial scripts, and each depends on earlier manual state ([INSTALL.md](../../INSTALL.md)). A person who wants groupware should not need to understand the plugin architecture to install the default product.

## Goal

One documented, reproducible command installs the complete default product on a supported machine. The product consists of the platform, Contacts, Calendar, Mail, Documents, Spreadsheets, Presentations and Files. The command finishes at administrator enrollment in the browser. This is the first concrete slice of [ADR 014](../../docs/install-experience-adr.md): a single execution path that later sits behind the website blueprint and the CLI.

The default suite is a curated selection of independently released plugins, not bundled application source. Apply [PRD 0052](0052-component-repositories.md): install extracted applications through the same signed source, admission, dependency resolution, provisioning and activation path as other plugins. For controlled pre-beta development, use pinned, locally signed standalone artifacts without requiring or falling back to internal application copies. Official publication and verification requirements below remain unchanged.

## Requirements

| ID | Requirement |
| --- | --- |
| I-1 | **Single entry point.** One command with an optional small configuration (hostname, data directory, ports). There is no per-application step. |
| I-2 | **Infrastructure provisioning.** It creates the networks, persistent volumes and services for PostgreSQL and the default object storage, generates TLS material, and needs no host ports except the HTTPS ingress. |
| I-3 | **Database initialization.** It creates each service's and application's database and its migration and runtime roles, then runs migrations in order. |
| I-4 | **Packaging and signing.** It verifies published first-party packages and installs them by digest. Locally built packages are signed with a locally generated publisher key whose trust is admitted automatically. Neither path requires operator commands. |
| I-5 | **Activation.** It approves all seven applications for the default organization, delivers their scoped secrets and egress approvals, and activates them at one Registry generation, with capability providers before consumers. |
| I-6 | **Administrator enrollment.** It prints a one-time enrollment link and invitation. The administrator sets a password, an authenticator and recovery codes in the browser. No generated owner password is written to disk. |
| I-7 | **Idempotent and resumable.** A rerun completes an interrupted installation without duplicating data. A completed installation is detected and left unchanged. |
| I-8 | **Secure defaults.** Every existing boundary is preserved: per-service credentials, fenced workloads, operator-approved egress and loopback exposure unless configured otherwise. The installation produces no telemetry. Secrets are created with private permissions and never printed except the enrollment invitation. |
| I-9 | **Lifecycle commands.** Start, stop, status, health, update, backup and removal operate on the whole product, with data retained by default. |
| I-10 | **Both targets.** Docker Compose first. The Helm path must use the same blueprint, inputs and activation logic, not a parallel implementation. |

## Non-goals

- The hosted blueprint website, appliance images and bring-your-own-infrastructure profiles. ADR 014 covers these in follow-on increments.
- Real mail provider onboarding beyond what Mail supports.
- Production release, which stays gated by Phase 6.

## Acceptance

1. On a clean supported Linux AMD64 host with only Docker and Compose installed, the documented command completes without manual intervention.
2. The administrator enrolls in the browser, and one session opens all seven applications, each loading its live API.
3. A rerun after an interruption at each major stage (infrastructure, databases, packages, activation) completes successfully. A rerun on a finished installation changes nothing.
4. Stop, start and update preserve accounts, data and permissions.
5. An automated test performs steps 1–4 in a disposable environment. The same test runs on Restricted K3s for the Helm path.
6. INSTALL.md replaces the development procedure with the new command. The development fixture remains only for contributors.

## Dependencies

- The existing Registry, controller, signing and generation contracts. The installer orchestrates them and does not bypass them.
- A release signing identity and published trust roots, for installing published packages.
- A Valkey default, if the cache is enabled at installation.

## Implementation traceability

The owner approved implementation on 2026-12-09. The first change adds a read-only plan command for I-1, I-4 and I-5. It verifies an Ed25519 signature with a separately established release key, checks both architectures and the full image and package inventory, then lists the provider-first order. It does not provision or activate. The distribution PRD track the independent qualification and publication requirements. The source-build installer below implements the remaining Compose requirements.

The Compose preview also commits image overrides and the verified plan to a local checkpoint, reports project health inventory and Docker capacity, and initializes private TLS and application database credentials without starting workloads. Identical preparation and credential initialization can be retried. Existing runtime data remains out of reach of the planning stages. A disposable synthetic-signature test exercised the shell entry point, 0700 runtime permissions, unchanged credentials on rerun, and Docker Compose's interpretation of pinned images. These results cover input validation and local preparation only.

### Source-build installer (`tools/installer/suite.sh`)

| Requirement | Implementation | Evidence |
| --- | --- | --- |
| I-1 | `suite.sh install`, with optional host names, ports, bind address, data directory and organization | `installer.yml` clean-install job |
| I-2 | Compose project with internal networks, persistent PostgreSQL and object-storage volumes, local CA and certificates; only the two HTTPS ports are published | Same job; `status` |
| I-3 | Per-service and per-application databases and roles, migrations in order | Same job |
| I-4 | Locally built packages signed with a per-installation publisher key whose trust is admitted automatically. **Open:** verifying published packages needs a release trust root, which [PRD 0040](0040-official-container-distribution.md) supplies. | Same job |
| I-5 | All seven applications approved, given secrets and egress approvals, and activated with providers before consumers; sharing directory admitted | Browser phase `apps` opens all seven |
| I-6 | One-time invitation printed; browser enrollment sets password, authenticator and recovery codes; `renew-enrollment` | Browser phases `enroll` and `signin` |
| I-7 | Stage markers under `FP_HOME/state`; per-fence admission; rerun leaves a finished installation unchanged | `qualify.sh` rerun check, and `interrupt_install`: SIGKILL while each stage is observed in progress (PostgreSQL start, database provisioning and migration, object storage and platform start, package staging, activation), then a resumed install that passes every check ([#45](https://github.com/fuzzypeanut/fuzzypeanut/pull/45); AMD64 [job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48507259925/job/149016338564), ARM64 [job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48507259925/job/149016339123)). |
| I-8 | Per-service credentials, fenced workloads, approved egress only, loopback by default, 0700/0600 private files, no telemetry | Code review; `qualify.sh` permission checks |
| I-9 | start, stop, status, health, update with automatic rollback, backup, restore, remove, reissue-certificates | `qualify.sh`: stop/start, Docker daemon restart, backup, delete, restore, all with seeded data verified; `upgrade` job: update, interrupted update and rollback ([#46](https://github.com/fuzzypeanut/fuzzypeanut/pull/46)) |
| I-10 | `FP_TARGET=helm` installs the same suite through the same local source on Restricted K3s (PRD 0031 increment 7, PR #88) | `installer.yml` `helm` (AMD64 and ARM64) covers interrupted install and resume, enrollment, all seven applications in Chromium, interrupted update, update and rollback, backup, removal and restore |

Acceptance 1, 2 and 6 are met for Compose on Linux AMD64 and ARM64. Acceptance 3 is met on Compose for AMD64 and ARM64: the installation resumes after interruption at each major stage, and a rerun on a finished installation changes nothing. The complete-suite installer starts no RabbitMQ, so there is no RabbitMQ stage to interrupt. Acceptance 4 is met on Compose for AMD64 and ARM64: stop, start, update with automatic rollback on failure, recovery from an interrupted update, and manual rollback ([#46](https://github.com/fuzzypeanut/fuzzypeanut/pull/46)). Acceptance 5 is met for Compose. The Restricted K3s jobs on [AMD64](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/51548425273/job/159327275001) and [ARM64](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/51548425273/job/159327274962) also cover steps 1–5. Each resumed all five interrupted installation stages, reused the submitted Spreadsheets request and recovered an interrupted update.

## Customer-zero inputs

| Evidence | Requirement carried forward |
| --- | --- |
| [Missing conformance image](https://github.com/fuzzypeanut/fuzzypeanut/issues/9) and [unreproducible application procedures](https://github.com/fuzzypeanut/fuzzypeanut/issues/10) | I-4 and I-5 must use the verified application package set and real controller. No conformance workload belongs in customer installation. |
| [Late and silent failures](https://github.com/fuzzypeanut/fuzzypeanut/issues/11) | I-1 and I-7 validate all prerequisites before image work, backup or persistent state changes. Development commands now report their missing prerequisites before builds. |
| [Remote access and measurements](https://github.com/fuzzypeanut/fuzzypeanut/issues/12) | I-2 and I-8 keep both HTTPS origins usable without opening public ports. The reported source-build measurement is a platform-only baseline. Run the complete prebuilt suite at 4 GiB under [qualification issue #2](https://github.com/fuzzypeanut/fuzzypeanut/issues/2). |
| [Expired enrollment](https://github.com/fuzzypeanut/fuzzypeanut/issues/13) and [certificate renewal](https://github.com/fuzzypeanut/fuzzypeanut/issues/14) | I-6 and I-9 need a recoverable first invitation and durable HTTPS rotation. Reuse the audited Identity bootstrap operation and maintain the existing CA trust boundary. |

- The candidate preflight checks all seven manifests and uses the Registry's existing offline verifier with approved publisher trust. It checks native architecture and exact local image availability before changes. The initial credential stage now creates and verifies the Gateway's client-auth certificate independently of the unpublished conformance image. Full default-suite activation and browser qualification remain open under [issue #2](https://github.com/fuzzypeanut/fuzzypeanut/issues/2).
- [Private archive modes](https://github.com/fuzzypeanut/fuzzypeanut/issues/16) are part of I-8. [Administrator-facing defaults](https://github.com/fuzzypeanut/fuzzypeanut/issues/17) belong to I-1 and I-6. [Coordinated backup and restoration](https://github.com/fuzzypeanut/fuzzypeanut/issues/15) belong to I-9, including PostgreSQL, the installation-private runtime and Files object storage.

- [Initial administrator credential compromise and recovery](https://github.com/fuzzypeanut/fuzzypeanut/issues/19) requires a documented, qualified operator recovery path under I-6 and I-9. The Identity and fp_auth requirements and implementation are tracked independently in [PR #21](https://github.com/fuzzypeanut/fuzzypeanut/pull/21). This is a production release gate. P0 clean-install qualification can proceed independently.
- PR #4 head `a886a96` passed the GitHub-hosted installer preflight test, including signature and tamper checks, candidate inventory, ordering and rejection of missing or mismatched package metadata. The definitive offline Registry verification and clean activation of all seven applications still require a complete signed local artifact set.


### I-7 and I-10 recovery qualification

The Compose and Helm jobs share [the interruption driver](../../tools/installer/tests/interrupt-install.sh). Helm observes PostgreSQL startup after chart installation, partial database migration, platform rollout, Documents staging and a submitted Spreadsheets installation. Each run must exit from SIGKILL before the stage completes. The final rerun must reuse the recorded request and pass enrollment, all seven application checks and the existing completed-install rerun check. This exercises interruptions between Helm operations. It does not certify recovery from an interrupted Helm release transaction.

Docker process fixtures verified the signal handling at each observation point. The hosted `helm` job runs the interruptions on real Restricted K3s; it passed on AMD64 on 2026-12-29 ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/52614193395/job/162814687658)). ARM64 waits until after 1.0.

### Verified package selection and provider order

| Requirement | Acceptance | Verification |
| --- | --- | --- |
| I-4, I-8 | Before installation or update, compare each Registry-verified package candidate and its Linux platform image with the corresponding signed suite entries. Reject a mismatch even when both signed inputs agree on the version. | Offline fixture checks and the release refusal scenarios for both targets |
| I-5, I-7, I-10 | Install Files before all three editors and Contacts before Calendar. The release builder, plan and both targets agree. An interrupted Spreadsheets submission leaves Files and Documents active. | Plan and order checks, shared interruption driver |

The installer checks the raw manifest blob against the verified index, then uses the pinned Registry image and the release publisher trust to verify its canonical candidate. It compares the declared service image to the index and the architecture-specific image to the signed plan. Both Compose and Helm use this path for installation and update. Registry still verifies the complete artifacts before admission.

Local AMD64 evidence from the pinned containers in `.github/workflows/installer.yml` includes `test-plan.py` (9), `test-publish.py` (1), `test-identity.py` (8), `bash tools/installer/test-settings-policy.sh`, namespace checks and strict suite chart lint. The interruption driver passed both target paths with the disposable process in `bash tools/installer/tests/provider-order.sh`. A separately signed Calendar fixture using the Registry executable passed its exact canonical candidate and rejected a changed candidate, platform image and version.

The release workflow builds signed same-version mismatch fixtures for `release-smoke.sh` on both targets. The hosted dry run and the lifecycle on clean hosts passed at `32b383b8` on 2026-12-29 (AMD64) with test keys: [Compose](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/52614193365/job/162829344936) and [Helm](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/52614193365/job/162829345014). Published verification needs the owner's publisher key and source-index fingerprint in `official-release.json`. The fixture checks do not qualify an official installation.

Before activating any application, Registry must resolve all seven manifests together for the selected suite. Reject a missing provider, incompatible range, or required provider ordered after its consumer. Optional edges may point forward. Run the same check for local publication and the signed release, including updates.

`bash tools/installer/tests/check-suite-dependencies.sh REGISTRY_IMAGE OPERATOR_DIRECTORY` passed with two sets of seven locally signed manifests from the standalone packagers. The second set included all three Office releases requiring Files 1.0.0-dev.16. Registry also refused a substitution of Files 1.0.0-dev.7 and the order check refused Documents ahead of Files. Both sets used synthetic frontend and OCI descriptors to exercise manifest handling. These checks do not claim workload activation.

### Standalone integration rehearsal

This integration worktree combines the pending Files and Office dependency revisions from PRD 0043 with the current platform's Calendar 1.0.0-dev.22 and Contacts 1.0.0-dev.28. It uses the standalone packaging inputs from PRD 0052 and preserves the AMD64-only development release path. These pins are for joint verification before release. All seven locally signed declarations passed Registry signature validation and the published-package comparison with synthetic frontend and image descriptors. The isolated packager test passed for Calendar and Documents. No hosted release, live migration, or deployed workload is implied.

The controlled upgrade drivers now bump Contacts and Files together. Both require the original Calendar and all three Office package digests, replacements of only the six affected applications and the unchanged Mail fence. A local fixture resolved the same consumers with signed Contacts 1.0.0-dev.29 and Files 1.0.0-dev.17, and the shared checker rejected a changed consumer and a seventh replacement in synthetic logs. The hosted `upgrade` job runs the real interruption and rollback. It passed at `32b383b8` on 2026-12-29 ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/52614193395/job/162812064199)).

# PRD — One-click installation from configured sources

Status: **Approved by the owner on 2026-12-10, with every recommended decision accepted.** Not started.

## Decision

The owner directed on 2026-12-10:

- Installing a plugin must not need a shell command. An administrator installs it from the Shell with one confirmation.
- fuzzypeanut.org will offer an app store. It publishes what can be installed, the way a Debian `sources.list` entry tells `apt` which packages exist. An installation reads that list; the site never drives the installation.
- Mail, Calendar, Contacts, Documents, Spreadsheets and Presentations move out of this repository ([component repositories](0030-component-repositories.md)). They are then installed the same way as any other plugin.

This PRD covers the platform side: sources, fetching, verification, provisioning and the Shell flow. The fuzzypeanut.org store website is separate work.

## Problem

The platform can already run a plugin's lifecycle once the plugin is staged:

- The admin Shell admits a signed manifest and confirms installation after showing requested permissions and frontend consent.
- Registry and the deployment controller approve, activate, upgrade, disable, uninstall and purge on Compose and Restricted Kubernetes.

Everything before admission is done on the host by [`tools/installer/suite.sh`](../../tools/installer/suite.sh), and only for the seven applications it knows by name (`apps=(…)`):

- It builds each application's images from `components/` and signs the package with a publisher key local to the installation.
- It runs `provision-db.sh` with the PostgreSQL administrator password to create each application's database and its migration and runtime roles. It then runs each application's migrations.
- It writes operator approvals for secret references and egress profiles (`configure.py approvals`), and creates the Docker networks that back those profiles.
- It stages image blobs into the Registry's package store.

A plugin that is not in that list cannot be installed without repeating those steps by hand. Moving the first-party applications into their own repositories would put them in the same position.

## Goal

An administrator adds a source, sees the plugins it offers, and installs, upgrades or removes one from the Shell with one confirmation, on Compose and Helm and on AMD64 and ARM64. The platform fetches and verifies the signed package and provisions what the manifest declares. It then runs the existing admission and lifecycle. Trust stays with the operator ([ADR 008](../../docs/decisions.md)), and the source learns nothing about the installation.

## Requirements

| ID | Requirement |
| --- | --- |
| S-1 | **Source index contract.** A versioned, signed index (`contracts/sources/v1`) listing, for each plugin version: plugin ID, publisher, version, manifest digest, OCI image index digest per architecture, frontend asset digests, a revoked flag, and where each artifact is fetched from. The signature uses JCS and Ed25519, like manifests. The index is a static file that any HTTPS host, or a local directory, can serve without server-side logic. Size, entry count and field limits are fixed in the schema. |
| S-2 | **Source configuration.** An authorized administrator adds a source as a URL plus the fingerprint of the key that signs its index, and can disable or remove it. A local directory or offline mirror is a valid source. New installations come with the official fuzzypeanut.org source configured; its key is shown during installation. |
| S-3 | **Trust stays separate from sources.** An index lists packages but grants no trust. A package is admitted only when its publisher key and namespace binding are in the installation's trust metadata, as today. Adding a third-party publisher is a separate, explicit administrator action that names the namespace and shows the key fingerprint. Removing trust follows ADR 008's emergency path. |
| S-4 | **Fetch and verify.** The platform downloads the manifest, images and frontend assets for the selected version and architecture. Before staging anything, it verifies sizes, digests, the index signature, the manifest signature and the architecture. Network access is limited to the configured source hosts and the registries they name. Staging is atomic and resumable: an interrupted fetch leaves no partial blob under a digest, and a retry continues. Admission and staging use the same error codes. |
| S-5 | **Provisioning from the manifest.** The platform creates what the signed manifest declares, without operator shell access:<br>• the application's database, with separate migration and runtime roles; then it runs migrations<br>• generated application secrets<br>• bindings from each requested egress profile to an operator-defined profile<br>Secret references the platform cannot generate are requested from the administrator in the install flow. Provisioning is idempotent, works on Compose and Helm, and never gives an application's credentials access to another application's data. |
| S-6 | **One-click Shell flow.** The admin Shell lists plugins available from enabled sources, showing publisher, version, architecture support and whether the publisher is trusted. Installing shows the existing review (requested permissions, frontend consent, egress, secrets). One confirmation then runs fetch, provision, admit, approve and activate. Progress and failures are shown, and a reload resumes the request. Available upgrades appear in the same view and use the existing upgrade, rollback and uninstall paths. Nothing updates automatically. |
| S-7 | **Privacy.** Fetching sends no installation, organization or user identifiers, cookies or inventory, and reports nothing back to the source. A source sees only which artifacts were downloaded. |
| S-8 | **Revocation.** An index can mark a version revoked. Revoked versions cannot be installed, and installed revoked versions are flagged in the Shell. Platform behavior for compromised publisher keys stays under ADR 008. |
| S-9 | **Installer uses the same path.** `suite.sh install` (Compose and `FP_TARGET=helm`) installs the core platform, configures the official source and installs the default application set through S-4 to S-6, unattended. It no longer builds and self-signs applications that have moved to their own repositories. A contributor option still builds a local checkout of a component and installs it from a local directory source. |
| S-10 | **Boundaries unchanged.** No web-facing service gets the Docker socket, the PostgreSQL administrator credential or cluster-wide rights. Signed admission, namespaces, workload fencing and per-application data ownership are unchanged. Every new step fails closed. |

## Non-goals

- The fuzzypeanut.org store website: browsing UI, publisher accounts, review and moderation, and publishing workflows.
- Payments, ratings or telemetry.
- Automatic updates.
- Isolation for untrusted frontend code ([ADR 003](../../docs/decisions.md)). Installed plugins remain fully trusted, so the Shell must say so when trusting a new publisher.
- Running two versions of one plugin in the same organization.

## Acceptance

1. **One-click install.** On fresh Compose and Helm installations, on AMD64 and ARM64, an administrator installs a fixture plugin from a configured static source with one confirmation in the Shell, with no shell command. The plugin's page then opens. Chromium verifies this.
2. **Refusals leave no state.** Each of the following is refused with its stable error code, and nothing is staged or activated:
   - a tampered index, manifest, image or asset
   - an unknown publisher or a namespace mismatch
   - a revoked version
   - an unsupported architecture
   - an oversized index or artifact
   - a source host outside the allowed set
3. **Provisioning.** A provisioned database and roles exist for the plugin, its migrations ran, and its runtime credential is refused by every other application's database.
4. **Interruption.** Killing the platform during fetch, and again during provisioning, then retrying completes the installation with no partial blobs, duplicate roles or orphaned records.
5. **Privacy.** Requests captured at a test source carry no installation, organization or user identifiers and no cookies.
6. **Installer.** `suite.sh install` installs the default applications through a local fixture source in CI. The clean-install, interruption, upgrade, small-host and Helm qualifications still pass.
7. **Offline.** Installation from a local directory source succeeds with outbound network disabled.

## Traceability

| Requirement | Implementation | Evidence |
| --- | --- | --- |
| S-1 | `contracts/sources/v1` schema, signing vectors | Schema and vector tests; refusal cases (acceptance 2) |
| S-2 | Source configuration in Registry and Shell | Browser flow (acceptance 1); offline source (acceptance 7) |
| S-3 | Publisher trust flow on existing trust metadata | Unknown-publisher refusal (acceptance 2) |
| S-4 | Fetch, verify and atomic staging | Refusals (acceptance 2), interruption (acceptance 4) |
| S-5 | Manifest-driven provisioning (D-1) | Provisioning and isolation (acceptance 3), interruption (acceptance 4) |
| S-6 | Admin Shell available, install and upgrade views | Chromium flow (acceptance 1) |
| S-7 | Fetch client without identifiers | Captured requests (acceptance 5) |
| S-8 | Revoked flag handling | Revoked-version refusal (acceptance 2) |
| S-9 | `suite.sh` default-app installation through sources | Complete-suite workflows (acceptance 6) |
| S-10 | Privilege review; existing boundary checks | Security review record; CI |

## Decisions

The owner accepted every recommendation below on 2026-12-10.

- **D-1 Where provisioning runs.** Decided: extend the deployment controller, which already holds workload privileges and fencing. Give it a PostgreSQL role limited to creating databases and roles, instead of the administrator credential. That is fewer moving parts than a new provisioner service. A separate provisioner workload was rejected.
- **D-2 Who may add sources and trust publishers.** ADR 008 provisions trust "out of band" by the operator. One-click installation needs an administrator to do this in the Shell. Decided: treat a platform administrator with a dedicated, separately granted permission as the operator for this purpose. The Shell shows key fingerprints, and every change is audited. The owner approved this change to how ADR 008 is applied; it is recorded in the [decision register](../../docs/decisions.md).
- **D-3 Official trust bundle.** Decided: a new installation trusts the FuzzyPeanut publisher key for its own namespace (today the installer signs under `org.example`; the official namespace is chosen with PRD 0010), shown at installation. Every other publisher needs explicit administrator acceptance.
- **D-4 Artifact hosting.** Decided: images in an OCI registry referenced by digest, as [official container distribution](0010-official-container-distribution.md) plans, and the static signed index on fuzzypeanut.org. Mirrors copy both.
- **D-5 Index signing key.** Decided: a dedicated index key, separate from publisher keys and from the release-signing key in PRD 0010, so compromising the index key cannot forge a package.

## Dependencies

- [Registry, routing and lifecycle](../Done/0003-registry-routing-lifecycle.md): admission, approvals and lifecycle this PRD calls.
- [Reproducible installation of the complete suite](0007-installation-complete-suite.md): the Compose and Helm installer, including the merged Helm path.
- [Official container distribution](0010-official-container-distribution.md): release signing, digest-indexed artifacts and the official source's contents.
- ADR 008 (provenance, TLS and revocation), as applied under D-2.

Required by [component repositories](0030-component-repositories.md): moved applications are installed through this path.

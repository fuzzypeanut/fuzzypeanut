# PRD — One-click installation from configured sources

Status: **Approved; implementation in progress (increments 2 and 3 of 7 in review; increment 1 merged).** The owner approved the PRD and its decisions D-1 to D-5 on 2026-12-10, and the implementation plan with decisions Q1 to Q9 the same day.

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

## Increments

Each increment is one pull request from its own worktree, carries its own acceptance and traceability rows, and keeps `suite.sh install` working.

1. **Source index contract, signing vectors and offline verifier.** `contracts/sources/v1`, the vectors, `components/registry/src/source.rs`, and `fp-registry verify-index` and `sign-index`.
2. **Registry sources, fetcher and atomic staging (CLI only).** A separate `fetcher` process from the Registry image, source tables, HTTPS, OCI and local-directory clients, and job-directory staging into the package store.
3. **Workload enrollment and runtime delivery by the controller** (Q1). Per-fence credentials from a controller-held workload intermediate CA, readiness and audit key admission, dynamic Gateway routing, the `administrator-approved` ceiling mode, and image delivery on Compose and Helm.
4. **Manifest-driven provisioning in the controller** (D-1). Databases, roles, migrations, generated secrets and egress bindings.
5. **Source and publisher-trust administration** (D-2, D-3). `platform.sources.manage`, the admin API and Shell views, audited.
6. **One-click Shell flow.** Available plugins, the install review, one confirmation, progress and resume, upgrades, and administrator-entered secrets.
7. **`suite.sh` through a local source.** The installer, contributor path and CI qualify through sources.

Increment 5 depends only on increment 2.

## Plan decisions (2026-12-10)

The owner approved the implementation plan and accepted these recommendations on 2026-12-10.

- **Q1 Workload enrollment is in scope** as increment 3, under D-1's controller: a controller-held workload intermediate CA issues per-fence TLS credentials, readiness and audit keys are admitted through a pattern-restricted, scope-restricted signed API, the Gateway routes workloads dynamically, and Authorization supports an `applicationActions: administrator-approved` ceiling mode. This amends `docs/security.md`'s out-of-band rule for `fp.workload.*` keys only; it is recorded in the [decision register](../../docs/decisions.md).
- **Q2 Two optional manifest fields**, additive in the pre-public 1.0.0 schema: `generatedSecrets` (a subset of `secretRefs`) and a service-level `audit: true`. Both are shown in the install review.
- **Q3 Sharing directory and group-check admissions stay operator-only** (PRD 0018). The installer registers them for default applications; a sharing provider installed from the Shell says that sharing needs the operator. A follow-up handles it.
- **Q5 Helm images** are pulled by kubelet by digest from the signed repository or an operator containerd mirror. Acceptance 7 is qualified on Compose, and on Helm through installer-imported images. A Shell-started offline install on Helm needs a mirror. A Registry-served `/v2/` endpoint was rejected.
- **Q6 Index freshness.** A monotonic `serial` is always required. `expiresAt` is enforced for HTTPS sources. A local directory source may serve an expired index, accepted with a visible warning.
- **Q7 No placeholder official source.** `suite.sh` configures and trusts the official source and key only once PRD 0010 supplies them. Until then it uses the local source and the `org.example` key, and the documentation says so.
- **Q8 Upgrade qualification at the switch PR** is rebaselined at the switch commit and reported as rebaselined, not passed. Pre-0031 installations upgrade by backup and reinstall.
- **Q9 The first administrator holds `platform.sources.manage`** at installation. Every other administrator needs an explicit grant.

## Increment 1 acceptance

Each item is checked by the named command; none is claimed until it has run.

| ID | Criterion | Check |
| --- | --- | --- |
| I1-1 | `contracts/sources/v1.schema.json` is a valid draft 2020-12 schema, and every vector document is accepted by it exactly when its expected outcome is not `INDEX_INVALID`. | `contracts/conformance/validate.py` |
| I1-2 | The vectors cover valid, first use, equal serial, tampered (digest, revocation flag, serial), wrong key, wrong signer, oversized, rollback, revoked, unknown version and plugin, duplicate member, unknown member, missing signature, expired HTTPS and expired local cases, and every case yields its expected code from the Rust verifier. | `cargo test` in `components/registry` (`every_vector_has_its_outcome`) |
| I1-3 | Both vector keys are marked test-only, and their published public keys and fingerprints match their seeds. | `test_keys_match_their_published_halves`; `validate.py` |
| I1-4 | Input over 4,194,304 bytes is refused with `INDEX_TOO_LARGE` before parsing; 2,000 plugins and 32 versions per plugin are accepted, and 2,001 plugins, 33 versions, more than 10,000 versions in total, 9 hosts or a string over 256 bytes are refused with `INDEX_TOO_LARGE`. | `oversized` vector; `entry_and_string_limits_are_index_too_large` |
| I1-5 | The fingerprint is the SHA-256 of the raw 32-byte key, and a mismatch is refused with `INDEX_KEY_MISMATCH` before the signature is checked. | `wrong-key` vector; `test_keys_match_their_published_halves` |
| I1-6 | A lower serial than the last accepted is refused with `INDEX_ROLLBACK`; an equal serial and first use are accepted. | `serial_may_repeat_but_not_go_back`; vectors |
| I1-7 | An expired index is refused with `INDEX_EXPIRED` from an HTTPS source and accepted with `expired = true` from a local source (Q6). | `expired-https` and `expired-local` vectors |
| I1-8 | `fp-registry sign-index` reproduces the valid vector byte for byte from its unsigned form with the same RFC 8785 canonicalizer the manifest verifier uses, and refuses an index that breaks the schema. | `signing_reproduces_the_valid_vector`; `signing_refuses_an_invalid_index` |
| I1-9 | The verifier takes no trust store and returns only the verified document; nothing from an index reaches publisher trust. | `source.rs` signature (`verify(bytes, expected)`); review |
| I1-10 | `registry` runs in the qualification `unit` matrix. | `tools/distribution/qualify-ci.sh unit registry`; the `unit (registry)` CI job |

## Increment 2 acceptance

Registry sources, the fetcher and atomic staging, operated through the CLI. Each item is checked by the named test; the service checks run in the `sources` CI job (`tools/distribution/qualify-ci.sh sources`, which runs `components/registry/tests/run-sources.sh`), and none is claimed until it has run.

| ID | Criterion | Check |
| --- | --- | --- |
| I2-1 | Migration `0026_sources.sql` adds `registry_source`, `registry_source_index` and `registry_fetch_job`. The Registry runtime role cannot read them; the fetcher reaches them only through its `SECURITY DEFINER` functions, fenced by the claim's attempt number. | `sources.py` (runtime role refused); the fetcher runs as the runtime role throughout |
| I2-2 | `catalog source add` accepts only `https://host[:port]/path/` with a host name, or `file:///sources/<name>/` directly under the sources root, and a 64-hex fingerprint. An identical add is accepted again, a different one is `SOURCE_CONFLICT`. `enable`, `disable`, `remove` and `list` work; a disabled source can be neither refreshed nor fetched from (`SOURCE_DISABLED`). Removal is refused while a fetch is queued or running (`SOURCE_BUSY`). | `source_locations_are_https_hosts_or_directories_under_the_root`; `sources.py`. `SOURCE_BUSY`: review only |
| I2-3 | `catalog source refresh` verifies the index (I1 rules, with the stored serial and Q6 expiry) and keeps it as the last verified index. A tampered, oversized, expired HTTPS, redirected or rolled-back index is refused with its code and the previous index is kept. | `sources.py` |
| I2-4 | A fetch verifies the stored index, the selection (`VERSION_UNKNOWN`, `VERSION_REVOKED`, and `WORKLOAD_POLICY` for an architecture the index does not list), then the manifest against current publisher trust (`SIGNATURE_INVALID`, `PUBLISHER_UNTRUSTED`, `NAMESPACE_VIOLATION`) and against the index entry (`ARTIFACT_MISMATCH`), before downloading any image. | `refusals_leave_nothing_under_a_digest`, `a_tampered_index_or_manifest_is_refused_before_downloading`; `sources.py` |
| I2-5 | Downloads go to `.incoming.fetch-<job>` in the package store. Every artifact must match its digest (`ARTIFACT_MISMATCH`) and stay within its declared size (`ARTIFACT_TOO_LARGE`); the package must fit 2 GiB and the free space. The existing `artifact::verify` runs on the job directory; only then are the blobs renamed into the store and the candidate recorded through `registry_stage_verified_package`, giving the same candidate as `catalog stage`. | `a_verified_package_is_renamed_into_the_store`, `bytes_past_the_declared_size_are_refused`; `sources.py` |
| I2-6 | Acceptance 2 at the fetch layer: every refusal above, and a source host outside the allowed set, leaves no new file under any digest, no candidate and no job directory. | `sources.py` (`fetch()` asserts this for each case); `refusals_leave_nothing_under_a_digest` |
| I2-7 | Egress in code: only the source's host, the registries its index names and its signed `hosts` are resolved; loopback, link-local, multicast and reserved addresses are always refused and private ones unless the source is marked private; the checked addresses are the ones connected to; at most three redirects, only to allowed hosts; an index request is never redirected; no proxy, no cookie store. | `addresses_outside_public_ranges_are_refused`, `redirects_and_requests_stay_on_allowed_https_hosts`, `the_resolver_refuses_hosts_outside_the_allowed_set`; `sources.py` (CDN redirect, unlisted host, fourth redirect, moved index, private address of a non-private source) |
| I2-8 | Images a static source does not hold are fetched by digest from the OCI registry named in the index, including registries that require an anonymous bearer token. | `bearer_challenges_are_parsed_strictly`; `sources.py` (pinned CNCF Distribution; fixture token registry) |
| I2-9 | Acceptance 4, fetch half: the fetcher is killed mid-blob; after restart the job is claimed again when its lease expires, resumes with `Range: bytes=<partial length>-` after re-hashing the partial file, and completes with no partial file left. | `a_partial_download_resumes_after_rehashing_its_prefix`, `a_tampered_prefix_fails_the_digest_and_is_discarded`, `a_local_source_resumes_and_stays_inside_its_directory`; `sources.py` |
| I2-10 | Acceptance 5: every request the test source captured carries only `Host`, `User-Agent: FuzzyPeanut`, `Accept`, `Range` and (token registry only) the anonymous token; no cookie, referer or added query parameter; no job ID, database role, host name or organization identifier. | `sources.py` |
| I2-11 | Acceptance 7 on Compose: with only the PostgreSQL network, as the Compose fetcher has without its `sources` network, a local directory source is refreshed and fetched and the package staged. An expired local index is accepted with `"warning": "INDEX_EXPIRED"` and `expired` in `source list`. | `sources.py offline` |
| I2-12 | Compose runs `fetcher` (`watch-fetches`) from the Registry image on `postgres` and a non-internal `sources` network no other service joins, with the store writable and `${FP_SECRETS_DIR}/sources` read-only. Helm renders a `fetcher` Deployment, an optional `sources` claim and a `fetcher-egress` NetworkPolicy when `sources.enabled` is set; the default rendering is unchanged. Neither has a Docker socket or administrator credential. | `docker compose config`; `helm lint --strict` and `helm template` with sources off and on |
| I2-13 | CI runs the service suite (`sources` job) and `contracts/conformance/validate.py` (in the `sdk` job). | The `sources` and `sdk` CI jobs |

Increment 2 notes:

- `catalog source refresh` fetches in the CLI process, so the operator runs it where the fetcher's network is (the `fetcher` service). Shell-driven refresh belongs to increment 5.
- `catalog source-fetch` takes `SOURCE PLUGIN VERSION ARCH REQUEST`. Candidates are installation-wide, so it names the source and an idempotency key instead of an organization.
- `suite.sh` does not start the Compose fetcher and the Helm fetcher is off by default until increment 7 installs through sources.
- Documents the manifest references but the index does not size (contracts) are fetched with the 256 KiB manifest limit as their maximum.
- Where the store refuses a hard link to an existing blob, the fetcher copies it into the job directory; the copy is verified like a download.

## Increment 3 acceptance

Workload enrollment and runtime delivery by the controller (Q1, Q2, Q5). Unit checks run in the `unit` CI matrix; Identity and Audit service checks in the `platform-identity` and `platform-audit` jobs; the live enrollment mode in the `enrollment (compose)` and `enrollment (k3s)` jobs (`tools/distribution/qualify-ci.sh enrollment compose|k3s`), which build every image and the synthetic workload's OCI blobs. None of these is claimed until it has run.

| ID | Criterion | Check |
| --- | --- | --- |
| I3-1 | Identity migration `0022` and Audit migration `0006` add `admitted_via` and `scopes` (and Audit `organization_id`). Controller rows must have an `fp.workload.<64 hex>` issuer and exactly the readiness or `audit:write` scope. The runtime role changes rows only through `SECURITY DEFINER` admit and withdraw functions. | `identity/tests/workload_admission.py`, `audit/tests/workload_admission.py` (runtime-role privilege checks) |
| I3-2 | `POST /internal/v1/workload-keys` admits and withdraws only for `fp.workload.<64 hex>` issuers and only the readiness or `audit:write` scope. The caller must hold `identity:workload-admission` or `audit:workload-admission` alone, sign as itself and bind the body digest. Platform issuers, other scopes, workload callers, unbound bodies and replays (Identity) are refused. Withdrawal leaves a tombstone that blocks re-admission of that key, and operator rows are never changed. | `workload_admission.py` in both services |
| I3-3 | A proof from an `fp.workload.*` issuer with no bundle entry and no key ID verifies against its current controller row and the row's scopes; Audit also requires the row's organization. Platform principals keep bundle-plus-row. | `workload_admission.py` (readiness through the row only) |
| I3-4 | The controller issues the TLS certificate from the workload CA (common name the identity digest, the workload name, serverAuth, 90 days), generates fresh readiness and, for `audit: true`, writer keys, and writes the five-file bundle. Only workload identities are issued. | `enroll::tests` (chain verified against test CAs generated per run, bundle files, audit key, Kubernetes names, identity pattern) |
| I3-4a | RFC 5280 path length holds along the whole chain: the installer's installation CA (`owner-dev-secrets.py`, the CA renewal in `certificates.py`, and the live test fixture CA) is `pathlen:1`, the workload CA `pathlen:0`. The controller refuses to enroll unless the workload CA is a `pathlen:0` CA issued and signed by the installation CA and the installation CA allows an intermediate, because rustls-webpki ignores a trust anchor's own limit. An installation CA with `pathlen:0` is refused. | `the_installation_ca_must_allow_the_workload_intermediate`, `the_workload_ca_must_be_a_path_length_zero_ca_of_the_installation`; `tools/installer/tests/workload-ca-chain.sh` (OpenSSL `-x509_strict`, in the installer `clean-install` and `helm` jobs); `openssl verify -x509_strict` of each enrolled bundle in both enrollment jobs |
| I3-5 | Compose: a missing bundle is generated into a `.partial` directory, admitted, then renamed into place with a marker, under a lock. An existing bundle, whoever wrote it, is used unchanged. A directory holding only `application.json` is not a bundle: its settings are kept and merged with the enrollment's keys. Removing the workload withdraws the keys and deletes a marked bundle only. | `enrollment (compose)` CI job; `existing_settings_survive_enrollment`, `a_settings_only_directory_is_not_a_bundle`; review |
| I3-6 | Kubernetes: the controller creates its `fp-workload-*` Secret, tells its own from an operator's with a JSON Patch `test` of its label (no `get` or `list`), re-keys its own, records the outcome in annotations, and adds the `fp-platform-*` egress policy. The admission policy limits it to its labelled Secrets and that policy shape; Helm grants Secrets `create, patch, delete` only. Re-keying patches the bundle's entries one by one, so other entries stay. | `helm lint --strict`, `helm template`; `enrollment (k3s)` CI job (labelled Secret, strict chain, admitted key, platform egress, refused unlabelled Secret, no `get`/`list`, Secret deleted and key withdrawn at cleanup); review |
| I3-7 | Registry route resolution returns `host` (the shared workload name, with the vector in `handoff-v1.md`) and `port`. The Gateway's workload table is optional: with `workloadCaFile` and `workloadClientIdentityFile` it builds the origin itself, still checking candidate and image, with no restart. | `workload_names_follow_the_shared_handoff_vector`; gateway `dynamic_tests`; live Compose enrollment mode |
| I3-8 | Compose image delivery: when the engine lacks the approved image, the controller streams an OCI layout of exactly the approved blobs from the package store to `POST /images/load`, then applies the unchanged approval check. | `image_load::tests` (layout and refusals); `RepoDigests` proven by hand on Docker 29.1.3 with the containerd store; live Compose enrollment mode |
| I3-9 | Manifest `audit: true` (only `true`) validates; the snapshot lists `workloadAudit`; the install review shows "Writes to the organization audit log" (Registry migration `0027`). | `audit_declaration_tests`; `svelte-check`; SDK generator `--check` |

Increment 3 notes:

- Enrollment is off unless the controller is given the workload CA, so `suite.sh` and installer-written bundles keep working. Creating the workload CA in the installer and turning enrollment on is increment 7.
- The `applicationActions: administrator-approved` ceiling mode named in Q1 moves to increment 6, which first needs it.
- No Registry migration was needed for destinations: resolution computes `host` and `port` in Rust. Migration `0027` only adds the review's `audit` flag.
- The installation CA is now `pathlen:1` (it was `pathlen:0`, which RFC 5280 forbids under an intermediate). An earlier installation's CA gets `pathlen:1` when `certificates.py` next renews it; until then the controller refuses to enroll with it (see `docs/security.md`).
- The K3s enrollment run uses the live fixture's own Restricted K3s node and runs the reconciler as `fp-control:controller`, so the fixture applies the admission policy with that account in place of the Helm chart's `fuzzypeanut-system:controller` and adds the chart's Secret rule to the fixture Role. K3s image delivery stays with kubelet (Q5); the fixture imports the image.

## Error codes

| Code | Raised by | Increment |
| --- | --- | --- |
| `INDEX_INVALID` | Not strict JSON, a duplicate member, schema or structural rule broken | 1 |
| `INDEX_TOO_LARGE` | Index over 4 MiB, or an entry-count or string limit exceeded | 1 |
| `INDEX_KEY_MISMATCH` | The index key's fingerprint differs from the configured one | 1 |
| `INDEX_SIGNATURE_INVALID` | The index signature does not verify | 1 |
| `INDEX_ROLLBACK` | Serial lower than the last accepted for the source | 1 |
| `INDEX_EXPIRED` | An HTTPS source's index is past `expiresAt` | 1 |
| `VERSION_UNKNOWN` | The plugin version is not listed | 1 |
| `VERSION_REVOKED` | The plugin version is revoked | 1 |
| `SOURCE_UNAVAILABLE` | The source or an artifact cannot be fetched | 2 |
| `SOURCE_HOST_DENIED` | A host, address or redirect outside the allowed set | 2 |
| `ARTIFACT_TOO_LARGE` | An artifact over its declared size or the package limit | 2 |
| `STORAGE_INSUFFICIENT` | The package store lacks the free space for the package's missing blobs | 2 |
| `INVALID_SOURCE` | A source location that is not an HTTPS host URL or a directory directly under the sources root | 2 |
| `SOURCE_UNKNOWN`, `SOURCE_CONFLICT`, `SOURCE_DISABLED`, `SOURCE_BUSY` | No such source; a different source with that name or URL exists; the source is disabled; a fetch from it is queued or running | 2 |
| `ARTIFACT_MISMATCH`, `SIGNATURE_INVALID`, `PUBLISHER_UNTRUSTED`, `NAMESPACE_VIOLATION`, `WORKLOAD_POLICY`, `VERSION_CONFLICT` | Existing admission codes, shared by staging | 2 |
| `WORKLOAD_KEY_REFUSED`, `WORKLOAD_KEY_WITHDRAWN`, `WORKLOAD_KEY_OPERATOR_OWNED` | The workload-key API refused an issuer or scope; the key is a tombstone; an operator row holds the key | 3 |
| `ENROLLMENT_DENIED`, `ENROLLMENT_UNAVAILABLE`, `ENROLLMENT_CONFIGURATION`, `ENROLLMENT_STORAGE`, `ENROLLMENT_FAILED` | Controller: admission refused; Identity or Audit unreachable; enrollment settings invalid; the bundle could not be written; issuance or the Secret write failed | 3 |

## Traceability

| Requirement | Increment | Implementation | Evidence |
| --- | --- | --- | --- |
| S-1 | 1 | `contracts/sources/v1.md` and schema, `fp-registry` `source.rs`, `verify-index`, `sign-index` | I1-1 to I1-8; refusal cases (acceptance 2) |
| S-2 | 2, 5, 7 | Source tables and CLI (`0026_sources.sql`, `staging.rs`); Shell source administration; local and official source configuration (Q7) | I2-1 to I2-3; `sources-trust.mjs`; offline source (acceptance 7, I2-11) |
| S-3 | 1, 5 | The index never feeds trust (I1-9); publisher trust with namespace and fingerprint, ADR 008 revocation | Unknown-publisher and namespace refusals (acceptance 2); Chromium and Audit record |
| S-4 | 2 | `fetch.rs` (HTTPS, OCI, local), `staging.rs` (verify, job-directory staging, resume, shared codes), `watch-fetches` | I2-4 to I2-9; `sources.py` refusals (acceptance 2), fetch kill (acceptance 4) |
| S-5 | 3, 4, 6 | Credentials (`enroll.rs`, `image_load.rs`, workload-key APIs, dynamic Gateway routing); database, roles, migrations, generated secrets and bindings (D-1); administrator-entered secrets | I3-1 to I3-9 (with I3-4a); `enrollment (compose)` and `enrollment (k3s)` CI jobs; `live_provisioning.sh` (acceptance 3, 4) |
| S-6 | 6 | Available view, review, one confirmation, progress and resume, upgrade | `source-install.mjs` on Compose and K3s, AMD64 and ARM64 (acceptance 1) |
| S-7 | 2 | `fetch.rs` client without identifiers, cookies or proxy | I2-10; captured requests (acceptance 5) |
| S-8 | 1, 2, 6 | `revoked` field and `VERSION_REVOKED` (I1-2); fetch refusal (I2-4); installed-revoked flag | `revoked` vector; `sources.py`; `source-install.mjs` |
| S-9 | 7 | `suite.sh` default-app installation through a local source | `installer.yml` and `small-host.yml` (acceptance 6) |
| S-10 | 2, 3, 4 | Fetcher as its own service with the Registry runtime role, no socket or administrator credential, the only egress (I2-1, I2-12); restricted key admission and RBAC without `get`; non-superuser provisioner | Refusal tests; review record in `docs/verification-prd-0031.md` |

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

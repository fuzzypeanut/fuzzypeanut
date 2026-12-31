# Registry

The initial Rust implementation provides an offline manifest and dependency validator. It embeds the canonical Manifest 1.0.0 schema and disables external schema retrieval. It verifies strict JSON, local references, namespaces, method-aware routes and the selected package dependency graph. Use the CLI from a container with read-only manifest mounts.

- `validate-local MANIFEST` validates structural constraints and cross-references within one manifest, and refuses a missing settings declaration, the withdrawn configuration contract and personal settings of a provider, as admission does.
- `version-matches RANGE VERSION` applies the manifest comparator grammar.
- `resolve-dependencies MANIFEST...` accepts a bounded set of locally validated manifests and emits deterministic provider-before-consumer order for declared package dependencies, with unavailable optional dependencies.
- `verify-signature MANIFEST TRUST_STORE` verifies canonical detached Ed25519 and prints the SHA-256 candidate identity. The operator trust store maps key IDs to publisher, namespace, status and raw base64url public key. Mount it from an independently controlled source.


- `verify-package MANIFEST TRUST_STORE BLOBS ARCH` additionally checks digest-bound artifact bytes and the selected Linux OCI image from a local content-addressed staging directory. Each blob is named by its lowercase SHA-256 hex digest. Supply an operator-staged immutable read-only directory.

The commands operate on caller-supplied local files and do not change a catalog. Publisher trust lifecycle, OCI repository and deployment policy approval, organization approval, capability-provider bindings and live registry state are separate activation checks under [PRD 0003](../../prds/Done/0003-registry-routing-lifecycle.md).

Build with `docker build -f components/registry/Dockerfile -t fuzzypeanut-registry:prd0003 .`. The runtime is scratch with a single musl executable and a non-root user.

## Durable operator catalog

Provision `fp_registry` with the existing deployment database provisioner. Set `FP_DATABASE_URL_FILE` to the service-owned PostgreSQL operator URL with its trusted CA, and run `fp-registry catalog migrate`. Use the protected operator credential for these commands. The registry runtime role has no table privileges in this slice. `migrate` applies every migration that the database lacks, also one with a lower number than the last applied.

| Command after `fp-registry catalog` | Behavior |
|---|---|
| `trust EXPECTED_GENERATION TRUST_JSON` | Replace the publisher trust policy as an atomic generation change. Retain revoked entries and their original public keys. |
| `stage MANIFEST BLOBS ARCH` | Verify against registry trust and immutable staged bytes. Store the signed candidate and exact `repository@sha256` child references. Reject an artifact replacing an existing plugin release at the same SemVer precedence. |
| `approve ORG CANDIDATE ARCH EXPECTED_GENERATION APPROVAL_JSON` | Record an organization approval tied to the candidate and current publisher trust. The input has `grants` and `frontend` fields. |
| `revoke-approval ORG PLUGIN EXPECTED_GENERATION` | Remove the approval and invalidate pending intents at the committed generation. |
| `intent ORG CANDIDATE ARCH EXPECTED_GENERATION REQUEST_ID` | Evaluate approvals, grants and dependencies in one transaction. Persist a pending intent with the pinned workload and capability provider digests. Replays with identical inputs return the same pending snapshot while its generations remain current. |
| `inspect-intent ORG REQUEST_ID` | Read a pending intent from the writable authority if both its trust and organization generations remain current. |

PostgreSQL owns publisher and organization generations, approval, namespace version reservation and the operator journal. A pending intent and an inspection response have no authority to run workloads. The deployment controller must consume an authenticated, fenced operation, verify the staged bytes against the pinned digests immediately before use, and require a fresh generation check before activation. Pending snapshots must never be used as gateway routes. Capability identities captured here are provisional selections. Provider interface conformance and operator selection policies remain activation prerequisites.

Catalog mutations take the publisher-authority lock before any organization lock. Artifact hashing runs before the lock and the trust generation is rechecked under lock before candidate insertion. Approval and intent commit hold the locks through the writes. The journal records the authenticated PostgreSQL operator login in the same transaction. This initial implementation serializes catalog mutations and does not introduce a distributed lock service.

`catalog prepare-execution ORG REQUEST_ID BLOBS` revalidates the publisher's signature and staged bytes, including the approved OCI child digests. It then takes the authority and organization locks and verifies that both generations are still current before persisting the fence. Concurrent preparations of the same request reuse one UUID.

`catalog inspect-execution ORG REQUEST_ID FENCE` checks the exact organization, request and fence against the writable authority and both current generations. A fence is a correlation and stale-work check. It cannot execute a workload, authorize an adapter credential, change capability activation or publish a route. A future executor must check and verify at the point of use, then submit authenticated observations for fresh activation checks.

`catalog observe-execution ORG REQUEST_ID FENCE TARGET STATE` records operator observations for Compose or Kubernetes. A running observation requires a current fence and matching generations. An exact stale fence may still be used to record quarantine or cleanup. A quarantined target cannot return to running under the same fence, and cleanup is terminal. Repeating the same state is idempotent. Journal entries identify the authenticated database operator and scope. This manual operator path does not perform adapter operations or activate capabilities.

### Private controller transport

The serving Registry keeps its four database connections open and runs the reads that a Shell waits for on each of them every 30 seconds, for an organization that does not exist. PostgreSQL then has their plans ready. Planning them takes about 0.3 seconds on each new connection, and more than the limit of a request on a small busy host. When PostgreSQL does not answer them within 15 seconds, the Registry closes that connection and opens another one. In `pg_stat_activity` such a connection has the application name `serving reads planned` from the first time on. Its latest statement is always `BEGIN; ROLLBACK`: the pool sends that when a connection comes back, to end a transaction that a cancelled request left open.

The Registry reads its database credential only when it starts. After a change of the password, restart it. A connection lives for up to 30 minutes, so without a restart the Registry fails only when it opens the next one.

Run `fp-registry serve-handoff` with the service runtime PostgreSQL credential, its TLS certificate and key at `/run/fp/tls.crt` and `/run/fp/tls.key`, and a private listener. In the protected operator context run `catalog controller-key admit ISSUER ORG KEY_ID PUBLIC_PEM` after migrations. Withdraw the exact binding with `catalog controller-key withdraw ISSUER ORG KEY_ID`. The runtime role can read current admission and fence state. Operator deployment and revocation remain separate. [Handoff contract](../../contracts/registry/handoff-v1.md)

`catalog approve-upgrade` and `catalog approve-rollback` accept the same
parameters as `approve`. For stateless workloads, an upgrade requires a
newer compatible release that declares the installed version in its
`upgrade.from` range. A rollback requires the exact digest and architecture
from the organization's activation history. Both require fresh grants and
publisher trust. Approval immediately withdraws the current route and
capability eligibility. Reconcile the predecessor to confirmed cleanup
before activating the replacement with a new fence and fresh proofs. The
current process entails downtime. Stateful or maintenance changes need a
qualified recovery procedure and are rejected by these commands.

After disabling an admitted plugin, use
`catalog uninstall-retain ORG PLUGIN REQUEST TARGET EXPECTED_GENERATION`.
Use the installation's deployment target. The operator path records a
durable request and reports `cleanupPending` until fenced runtimes have
reported cleanup. Repeating the same request after interruption returns
the recorded result. A conflicting request or reapproval while cleanup
is pending is rejected. The operation retains service-owned data and
records no authorization to purge it. A provider that another plugin
requires cannot be uninstalled, even if that plugin is disabled. An
installer that installs the provider again in the same update passes
`--replacing`; the Shell cannot.

`catalog replace-disabled ORG PLUGIN CANDIDATE ARCHITECTURE` makes a
staged, trusted release that is not older the one that enabling the
disabled PLUGIN starts. It approves nothing.

`catalog carried-permissions ORG PLUGIN CANDIDATE ARCHITECTURE` says what a suite
update may carry over from the approved release to a staged one that replaces a
permission ([PRD 0102](../../prds/Todo/0102-plugin-permissions.md#updates-by-the-installer)).
`carried-permissions RUNNING GRANTS_JSON RELEASE` answers the same from two
manifest files. Both change nothing. `catalog check-replacement` returns as
`grants` what the installation then approves: what was approved before, and a
permission that replaces such a one and that the approved release does not
define.

An enabled plugin whose required provider is disabled or uninstalled stays
enabled without serving, and serves again when the provider returns. It
does not stop the installation of other plugins. A plugin that requires the
missing one, directly or through another plugin, is refused with
`DEPENDENCY_MISSING`. So is every installation while an enabled plugin's
provider is present in a version outside its range.
`catalog check-replacement-requirements ORG ARCHITECTURE EXPECTED_GENERATION
PLUGIN=CANDIDATE...` applies the same rule to a whole update, in installation
order, before the installer retires anything. `PLUGIN=` names one that the
update switches off.

#### Uninstall after moving between Compose and Kubernetes

Every execution fence of the plugin needs a cleanup report from the uninstall
target. A fence that only ever ran on the other adapter has none, so the
uninstall stays `cleanupPending`. This is deliberate. A controller may have
created a workload before it could report it, and only a check on that adapter
proves that none is left. Run the check once for each such fence with the
controller of the uninstall target, then repeat the uninstall request:

```sh
fp-deployment-controller reconcile-connected kubernetes ORG REQUEST FENCE
```

The Registry denies the withdrawn fence, so the controller starts nothing. It
removes what it finds under that fence and reports the cleanup. The command
exits with `HANDOFF_DENIED`, which is expected here. Use `compose` for the
opposite direction. A supported installation uses one adapter for its life, so
only an operator who moved an organization by hand meets this case.

### Permission events

Access to a plugin's permissions belongs to Authorization. The Registry reports there when a plugin was uninstalled, purged, upgraded or rolled back ([contract](../../contracts/registry/handoff-v1.md#permission-events)). Set all four or none of `FP_AUTHORIZATION_ORIGIN`, `FP_AUTHORIZATION_CA_FILE`, `FP_AUTHORIZATION_ISSUER` and `FP_AUTHORIZATION_KEY_FILE`. The key needs the scope `authorization:permission-lifecycle` and no other.

Reports are kept and repeated until Authorization confirms them. Until then an uninstalled plugin cannot be approved again (`PERMISSIONS_PENDING`), so nobody gets old access without a question. Without this configuration the Registry says so when it starts, and an uninstalled plugin stays blocked. An answer about earlier access or replaced permissions gets `409` for as long as a report about that plugin waits. If this lasts, the Registry's log names the cause.

An uninstallation that an operator made with `catalog uninstall-retain` before this version is not reported afterwards. If that plugin is installed again, its earlier access works again without a question. Withdraw it in the Shell under Application access first.

### Native disablement

Admit a dedicated administrative Gateway key with `catalog controller-key admit-admin ISSUER ORG KEY_ID PUBLIC_PEM`. Configure it as `registryCatalogKey` on the administrative Gateway. Authorization must grant `platform.plugins.disable` on the organization resource. The native workflow and `catalog revoke-approval` use the same generation-locked Registry transition. The native path additionally verifies its Registry key and records an actor-attributed idempotency receipt. Disablement withdraws approval and publication and leaves the separate data owner responsible for retention.

Set `registryUninstallTarget` to the deployment's `compose` or `kubernetes` adapter and grant `platform.plugins.uninstall` on the organization resource to expose retained uninstall. Registry keeps the request and actor so the same administrator can check cleanup after reopening the Shell. The protected command and native path share the Registry transition. The administrative listings name the plugins that still require another one and so block its uninstallation, including disabled ones. Every fenced workload needs an explicit cleanup observation for the nominated target and any other recorded target. The operation preserves the data owner's application data and the separate purge authorization boundary.

Native signed admission uses the same signature, OCI-byte validation and version reservation as `catalog stage`. Mount the operator-staged digest-addressed artifact directory read-only on Registry and configure its absolute path as `FP_REGISTRY_PACKAGE_BLOBS` and the deployment architecture as `FP_REGISTRY_PACKAGE_ARCH`. On the administrative Gateway enable `registryPackageAdmission` and grant `platform.plugins.admit` on the organization resource. The Shell accepts a signed manifest and Registry records a verified candidate for that organization. Approval and activation are separate lifecycle operations.

Grant `platform.plugins.install` on the organization resource for the Shell's installation review. Registry verifies the selected grants, explicit frontend consent, dependency graph, current publisher trust and staged OCI bytes before atomically creating approval, intent, fence and an attributed receipt. The protected Registry lane lists accepted work with `catalog pending-native-installs ORG`. Use the returned exact request and fence with the deployment controller's existing inspection, credential projection, reconciliation and readiness operations. The browser receives an installation request identifier and read-only status. Publication requires the existing authenticated activation.

For unattended execution, set `FP_REGISTRY_NATIVE_INSTALL_TARGET` to the deployment adapter, `compose` or `kubernetes`. Registry records that choice with new requests. Existing protected controller and activator credentials can then poll their respective target-scoped queues. Requests created before target selection remain available through the protected manual handoff.

The release actions require separate organization grants `platform.plugins.upgrade`, `platform.plugins.rollback` and `platform.plugins.enable`. Upgrades require an admitted compatible signed release. Rollback requires the organization's activation history. Both operations use the protected operator's stateless release checks and the existing activation fence, which waits for predecessor cleanup. Re-enablement uses the last activated release after disablement, or the one that a platform update recorded for the disabled plugin (`catalog replace-disabled`), with a fresh permission review and installation fence.

SDK admission compares each declared range with the SDK package release versions embedded at Registry build time from the corresponding npm, Cargo and Python package metadata. The SDK versions are independent of manifest schema, platform and mount API versions. An incompatible package fails with `SDK_INCOMPATIBLE` before staging or a new installation intent. Range agreement checks the declaration. Package build provenance and SDK conformance evidence remain separate obligations under the manifest contract.

## Sources and the fetcher (PRD 0031)

A source is an HTTPS base URL or a local directory publishing a signed index ([sources/v1](../../contracts/sources/v1.md)). The operator configures sources and requests fetches with the operator credential:

| Command after `fp-registry catalog` | Behavior |
|---|---|
| `source add NAME URL FINGERPRINT [--private]` | `URL` is `https://host[:port]/path/` or `file:///sources/<name>/` (a directory directly under `FP_SOURCES_ROOT`, default `/sources`). `FINGERPRINT` is the SHA-256 of the raw index key. `--private` lets the source and the hosts its index names resolve to private addresses (RFC 1918, shared, unique local). Repeating an identical add is accepted. |
| `source enable NAME`, `source disable NAME`, `source remove NAME`, `source list` | Removal is refused while a fetch from the source is queued or running. |
| `source refresh NAME` | Fetches and verifies the index now and keeps it as the source's last verified index. Run it where the fetcher's network is available. An expired local index is kept with `"warning": "INDEX_EXPIRED"`. |
| `source-fetch SOURCE PLUGIN VERSION ARCH REQUEST` | Queues a fetch of one version from the last verified index, or reports the state of job `REQUEST` (a UUID). A version the index does not offer, revokes or does not build for `ARCH` is refused at once. |

`fp-registry watch-fetches` is the fetcher. It runs from the Registry image as its own service, with the Registry runtime credential, the package store mounted writable at `FP_REGISTRY_PACKAGE_BLOBS` and local sources read-only at `FP_SOURCES_ROOT`; `FP_SOURCES_CA_FILE` optionally adds a CA for private mirrors. It has no Docker socket and no database administrator credential, and is the only service with outbound access. For each job it verifies the stored index and then the manifest against current publisher trust before downloading any image, downloads into `.incoming.fetch-<job>` in the package store with resumable range requests, runs the same artifact checks as `verify-package`, and only then renames the blobs into the store and records the candidate through the `stage` path. A refused job leaves no file under a digest and no candidate; an unreachable source is retried five times, keeping partial downloads.

The fetcher resolves only the source's host, the registries its index names and the index's `hosts`. It refuses loopback, link-local, multicast and reserved addresses, and private ones unless the source is marked private, then connects only to the checked address. It follows at most three redirects, only to those hosts, never redirects an index request, and uses no proxy and no cookies. Each request carries only `Host`, `User-Agent: FuzzyPeanut`, `Accept`, `Range` and, for registries that ask, an anonymous bearer token.

### Administration from the Shell (PRD 0031 increment 5)

An administrator the operator granted `platform.sources.manage` on the organization resource manages sources and publisher trust in the administrative Shell (decision D-2). No other permission implies it; the installer grants it to the first administrator only. The administrative Gateway checks the grant with Authorization and then calls `/internal/v1/registry/sources/administration` or `/internal/v1/registry/publishers/administration` with its `registryCatalogKey` proof, bound to the exact command. Registry checks the key's catalog-administration admission again in the database.

- **Sources.** Adding one takes the same location and fingerprint checks as `catalog source add`. Enabling, disabling and removing one require the index key fingerprint the administrator was shown. Removal is refused while a fetch is queued or running (`SOURCE_BUSY`). Every change to a source, from the Shell or the CLI, moves the source revision the Shell's `If-Match` names.
- **Publishers.** Trusting a key names its publisher and namespace and requires the fingerprint the administrator confirmed (`KEY_FINGERPRINT_MISMATCH` otherwise). Revocation marks the key `revoked` and is final. Both follow the `catalog trust` transition rules. Nothing in a source index is ever added to trust.
- **Approvals across trust changes.** A trust change moves approvals and installation intents whose package is signed by a key that stays active to the new trust generation, from the Shell and from `catalog trust` alike. Packages signed by a revoked key keep the old generation, so they lose eligibility and are withdrawn (ADR 008).

Each change writes a `registry_journal` row naming the administrator's account and the fingerprint, and an Audit event (`fp.registry.source.add|enable|disable|remove`, `fp.registry.publisher.trust|revoke`) in the administrator's organization. The serving Registry delivers those events when `FP_AUDIT_ORIGIN`, `FP_AUDIT_CA_FILE`, `FP_AUDIT_ISSUER` and `FP_AUDIT_KEY_FILE` (an Ed25519 PKCS#8 PEM writer key Audit trusts with `audit:write`) are set; until then they wait in the outbox. The installers provision the `owner-registry-audit` writer key.

### Capability provider administration (PRD 0054)

An administrator the operator granted `platform.providers.manage` on the organization resource tests and selects capability providers in the administrative Shell. No other permission implies it. A new installation grants it to the first administrator. An existing installation needs an explicit operator grant, as `platform.sources.manage` did.

- **Selection.** `registry_provider_selection` holds at most one provider release per organization and capability. Another release of that provider binds nothing until it is tested and selected. `registry_bound_offers` applies it to optional bindings, installation plans and capability-addressed calls alike. The [manifest contract](../../contracts/plugin-manifest.md#implementing-another-packages-capability) lists the conditions.
- **Consumers.** A change writes no consumer approval, intent or activation. A plugin that requires the capability is pinned to its provider when it is installed, so the change is refused with `PROVIDER_IN_USE` while such a plugin is approved.
- **Evidence.** Each test, selection and reset writes a `registry_provider_event` row and an Audit event (`fp.registry.provider.testpassed|testfailed|select|reset`) in the administrator's organization. A failed test is an event too. The Audit target of a test or selection is `CAPABILITY:PLUGIN`, and of a reset `CAPABILITY`. Audit accepts 128 characters, so a longer pair is recorded as two events with one request ID, one for each name.
- **Suite updates.** `catalog check-replacement-selections ORG ARCH GENERATION PLUGIN=DIGEST...` checks all staged packages of an update together. An empty `DIGEST` is a plugin that the update switches off. It fails with `PROVIDER_RESELECTION_REQUIRED` when an application would require a capability whose provider was selected in another release, and with `CONSUMER_INCOMPATIBLE` when the selected release offers a version outside the application's range. The installer runs it before it retires anything.

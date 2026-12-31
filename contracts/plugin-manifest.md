# Plugin manifest 1.0.0

The manifest is strict JSON, UTF-8 without a BOM, at most 256 KiB. Reject duplicate object members before validation, unknown schema versions, numeric values outside the interoperable JSON range and invalid Unicode. The draft 2020-12 schema establishes shapes and field limits. Platform, SDK, mount API and plugin/capability versions are independent.

Versions use full SemVer 2.0.0. Ranges consist of one to eight space-separated comparators, ANDed, each using a full version and an optional =, <, <=, > or >= operator. Bare versions mean equality. No wildcards, OR, or abbreviated versions. Ignore build metadata for precedence and comparator equality. A prerelease can match only if a comparator explicitly names a prerelease of the same major/minor/patch and all comparisons pass. A different signed artifact with the same plugin ID and SemVer precedence cannot replace a registered artifact. Licenses use SPDX expressions validated against the registry's pinned SPDX identifier list.

A package has one or more services, a frontend bundle, or both. Connectors and platform services require services. UI extensions require a frontend. The services array describes independent workload identities within one plugin version. The controller selects all deployment templates, volumes, namespaces, credentials, policies and service endpoints. It derives the OCI reference from repository and digest and rejects tags, implicit registries and any unapproved repository or resolved platform image. Liveness indicates process health; readiness gates activation. Database-owning services declare migration targets, with controller-owned migration invocation and separate credentials. Object allocations use the storage API. Secret and egress entries name administrator-approved profiles, never values or destinations. The deployment controller delivers an approved connected service's inputs read-only: each secret reference at `/run/fp/application/secrets/<name>` and each egress profile's operator-written destination document at `/run/fp/application/egress/<name>.json`. A name the operator has not approved for that organization and plugin, or an input that is not provisioned, stops execution. Declaring a profile grants no network access by itself. A service that writes to the organization audit log declares `audit: true`; the install review shows it, and a controller that enrolls workload credentials then gives the service an Audit writer key for that organization (`application.json` `audit`). Any other value is invalid.

## Provisioning and migration invocation

When an administrator installs a plugin from a source (PRD 0031), the deployment controller provisions what the manifest declares before the installation can reconcile. It acts as `fp_provisioner`, a PostgreSQL role with CREATEDB and CREATEROLE that is not a superuser, so it cannot reach platform databases or roles. A plugin whose service declares `database` gets one database `fp_a<16 hex>` (the first 64 bits of the SHA-256 of the plugin ID), owned by the login role `<database>_m`, with the runtime role `<database>_r`. Only these roles and the provisioner may connect. Each step is idempotent under an advisory lock, so an interrupted run converges when it repeats.

Each service with a `migration` target is migrated once per installation fence, before the runtime starts:

- The controller runs the service's approved image digest with argument vector `["migrate"]` and one environment variable, `FP_DATABASE_URL_FILE`. That variable names a read-only file holding a `postgresql://` URL for the migration role, with a fresh password and an `sslrootcert` parameter naming the PostgreSQL CA beside it. Connect with full certificate verification.
- The run uses the workload's hardened profile: non-root, a read-only root filesystem, no capabilities and its declared CPU and memory limits. Its network reaches PostgreSQL and nothing else, and no other credential is mounted.
- Exit status 0 means success. Any other status, or a run longer than 15 minutes, fails the installation with `MIGRATION_FAILED`. The migration must be idempotent: the controller repeats it after an interruption, and it may already have been applied.
- After the run, the controller disables the migration role's password and removes the run, whatever the outcome. A failure is recorded by its code.

After the migrations, the controller delivers `databaseUrl` in the workload's `application.json`. The database and its roles belong to the plugin and are shared by every organization that installs it, so the runtime password is generated once per plugin, kept by the controller and delivered unchanged to every fence; installing the plugin for another organization never invalidates a running workload's credential.

The optional `generatedSecrets` array names entries of the same service's `secretRefs` whose values the platform generates: 32 random bytes each, written only when absent, so a reinstall keeps the value. The install review shows them. Every other secret reference needs a value from the administrator or the operator. An egress profile the plugin requests must be bound to an operator profile at approval, or provisioning stops with `EGRESS_BINDING_REQUIRED`. A missing input stops it with `INPUT_REQUIRED`, and a database step failure with `DATABASE_PROVISIONING_FAILED`.

## Admission and runtime semantics

Apply all admission checks before changing the active catalog. Report stable error codes and safe diagnostics. Validate trusted metadata and graph state in the same catalog generation used for activation, or revalidate before commit.

| Check | Requirement |
|---|---|
| SIGNATURE_INVALID / PUBLISHER_UNTRUSTED / ARTIFACT_MISMATCH | Verify publisher-to-plugin namespace binding and active key from operator trust metadata. Canonical bytes are RFC 8785 JCS of the entire manifest with only integrity.signature omitted. The SHA-256 of those bytes identifies the candidate, including the key ID. Use detached Ed25519 via a reviewed library, base64url without padding; require canonical encoding of exactly 64 signature bytes. Recompute digests of each image, frontend asset and referenced contract before use. Resolve references from a staged immutable package, without network resolution. Reject undeclared or externally loaded executable assets. Key revocation blocks admission and initiates quarantine of active affected packages, using the disable path. |
| SDK_INCOMPATIBLE | Compare each range in `sdks` with the SDK releases that the Registry embeds, at admission and at every release change. A compatible declared range alone does not establish ABI compatibility; that needs package build attestations or conformance evidence. SDK, platform and mount API versions are independent. A frontend whose `mountApi` range excludes the Shell's mount API is admitted and listed, but with an empty `entryDigest`, so the Shell does not open it. |
| PLATFORM_INCOMPATIBLE | Reserved; nothing returns it. The `platform` range must be well formed and is signed, but **no release compares it with the platform's version**. See [the platform range](#the-platform-range). |
| NAMESPACE_VIOLATION / DUPLICATE_ID | Require plugin ID beneath its delegated publisher prefix and all owned global definitions beneath the plugin ID plus a dot. Compare IDs exactly. Enforce unique keys by service, route, contribution, dependency, declared capability/permission, resource type and extension point and by event ID/version per direction, even when other fields differ. Retain namespace ownership across uninstall. |
| REFERENCE_UNKNOWN / CONTRACT_MISMATCH | Resolve service, route, permission, handler, event, resource type, extension point and capability references. Entry point must appear among uniquely named, digest-bound frontend assets. Provided capability references its declaring route and its OpenAPI artifact; consumers reference a local interface contract and verify the selected provider against the compatible interface, without requiring byte equality to the provider artifact. Match extension-point and event contracts by ID and compatible version with conformance fixtures. Bound parser size, nesting and reference expansion. Do not dereference remote schema URLs. |
| DEPENDENCY_MISSING / DEPENDENCY_CYCLE | Resolve against enabled or transaction-staged versions. One active version per plugin and one provider binding per consumed capability in an organization. The single provider is a rule for the entries in `capabilities.consumed`, not a promise for kinds of use added later. An ambiguous binding fails unless configured explicitly by an operator. Detect self edges and cycles across required dependency and capability bindings. Add optional bindings deterministically by lexical consumer and dependency/capability ID where compatible, authorized and acyclic. A missing/incompatible optional binding disables only its dependent contribution or feature. |
| ROUTE_CONFLICT | Canonical segment prefixes start at /api/vN/plugins/{pluginId}; comparison is case-sensitive and segment-aware. Reject exact or ancestor overlap for intersecting method sets, including effective HEAD for GET, with other plugins' active routes or reserved platform paths. Within one manifest, a route may be nested beneath another route of the same plugin, for example a separately permissioned administrative route; a request resolves to the route with the longest matching prefix, equal prefixes with intersecting methods are rejected, and the nested route is not a second application entry. Installation admits routes whose permission is optional only to the group the administrator names for them, never with the members' access. Before matching reject percent encoding in registered prefixes and ambiguous request paths. Resolve destinations by current registry service ID and active catalog generation. |
| GRANT_REQUIRED / FRONTEND_UNAPPROVED | Permission definitions create catalog entries only. Requests also require an operator-approved ceiling and per-organization grants. User/resource entitlements are checked separately. Required missing grants prevent activation, optional missing grants suppress affected behavior. Newly requested privileges or changed artifact digests require approval. Trusted UI approval binds publisher, plugin, signed candidate and executable bundle; revocation removes it from discovery and invalidates affected shell contexts. |
| WORKLOAD_POLICY / MIGRATION_POLICY | Resolve profiles, resource ceilings, database isolation, connectivity and workload policy at admission. Reject migration on a service without a database. Compare the installed version to upgrade.from. Destructive changes require maintenance strategy, explicit approval, backup and a tested restore/forward recovery procedure. |

### Fields added later

A later minor release of the platform can add optional fields while `schemaVersion` stays 1.0.0:

- A package without the field keeps its meaning. A new required field, a removed field or a changed meaning needs a new `schemaVersion`.
- A Registry refuses a field that it does not know with `INVALID_MANIFEST`. It never ignores one, so a package that uses a new field cannot be installed on an older platform.
- The platform release that knows the field therefore comes first, and packages use it afterwards. Such a package raises its `sdks` range to the SDK release of that platform. The older Registry still reports the unknown field, because it checks the schema first.

Names that begin with `fp.` belong to the platform. A package defines names only below its own plugin ID, and an operator should never approve `fp` as a publisher's prefix.

### Interfaces and calls between applications

[PRD 0100](../prds/Todo/0100-application-services.md) adds three optional fields. Their meaning is in [Calls between applications](services/v1.md). Without them a capability works as before, with one provider.

| Field | Rule |
| --- | --- |
| `capabilities.provided[].interface` | The platform interface that this capability implements. The capability's own `id` stays below the plugin ID, `version` is the version of the interface, and `contract` is the published file, byte for byte. |
| `capabilities.consumed[].providers` | `one` or `many`. `id` then names an interface or another application's capability. `many` needs an interface. A use of an interface needs `"optional": true`. |
| `capabilities.consumed[].returnRoute` | The route on which this package offers the return operations of the interface. Needs `providers`. |

| Code | Reason |
| --- | --- |
| `INVALID_MANIFEST` | A use of an interface without `"optional": true`, because an application must work without its provider. Or `returnRoute` without `providers` |
| `INTERFACE_UNKNOWN` | `interface`, or an `id` below `fp.` that has `providers`, is not an interface of this platform, or `many` names something that is no interface |
| `CONTRACT_MISMATCH` | `providerDeclarations[].implements` names something below `fp.`, which only `interface` can offer. Or the version is not published, the contract is not the published file, or `returnRoute` is set for something without return operations |
| `DUPLICATE_ID` | Two capabilities of the package offer the same interface with the same major version |
| `REFERENCE_UNKNOWN` | `returnRoute` names no route of the package |

A use with `one` provider needs an administrator's selection, also if only one application offers the interface. An application needs no `providerDeclarations` for that. See [Selecting an application for an interface](#selecting-an-application-for-an-interface).

An entry with `many` is no edge of the dependency graph and appears in no binding. The check of the contract file shows that both sides mean the same text. It does not show that the provider behaves as the text says.

### The platform range

The range is not compared because the Registry has no platform version to compare it with. Its image does not carry one: a stable release has the same image bytes as the development build that was qualified for it. The version of an installation is known only to its installer. Under the range rule above, `>=1.0.0 <2.0.0` also excludes every development release such as `1.0.0-dev.30` or `1.0.1-dev.1`, so a comparison would refuse the packages that these releases are made of.

To keep a package away from an older platform, use `sdks`: the range is checked against the SDK releases that belong to that platform. Declare `platform` truthfully all the same, because a later release may check it.

The fixtures use synthetic digests and signature text. The registry vectors assume successful external checks by default and override one condition at a time. PRD 0003 must turn those vectors into semantic tests using actual graph, grant, signature, artifact and policy checks. The Phase 0 container checks the structural input to those tests.

The pre-public 1.0.0 draft now includes shared-capability-service and infrastructure-provider categories. Provider declarations reference immutable configuration schema, backend workload, capability and compatibility, selection scopes, features, permissions and migration contracts. The linked service supplies probes, image digest, egress policy, secret references and resource limits. Package publisher/version/platform/dependencies/permissions/integrity apply to every declaration. Stateful migration declarations require import and export contracts. Validate that referenced permissions are requested, supported and unsupported features are disjoint, every declaration names an advertised capability whose version satisfies its `contractRange`, and denied references stop activation. Existing manifests can retain their version and omit provider declarations. Provider authors must use the updated validator. 0003 owns semantic conformance and authorized activation.

A contribution's optional `context` names the only fields of the host's extension point contract the provider receives. A contribution's `permission` must be the permission of one of the provider's own routes (`REFERENCE_UNKNOWN`), and an extension point contract must keep to the version 1 profile (`CONTRACT_MISMATCH` at admission). [Contextual actions 1.0.0](contextual-actions-v1.md)

Optional `registrations.navigation` declares a versioned parent for the application link. A parent absent from the member's authorized catalog leaves the link standalone. [Application navigation 1.0.0](application-navigation-v1.md)

Optional registrations.aiTools describe typed operations exposed through existing owned routes. The containing manifest identifies the owner. Consequential actions require confirmation and a keyed idempotency policy. Registry 0003 validates ownership, route and permission references, digest-bound schemas, organization/resource scope and data-handling policy. A declaration neither grants authority nor introduces a required AI dependency. [AI v1](ai/v1.md)

ADR 012 requires a declared architecture set for each executable workload and meaningful CPU/memory, storage and operational limits. Admission resolves the signed OCI index against declared linux/amd64 or linux/arm64 support and target architecture; compare the selected child manifest digest and reject inconsistent metadata before orchestration. UI-only packages do not need to claim a backend CPU architecture. ADR 013 adds independently versioned Rust SDK metadata alongside Python and TypeScript when used. A language-neutral client can use the wire protocol without an SDK dependency. Framework choice never grants privileges or acts as an admission criterion. Evolve and verify the published JSON Schema and semantic vectors in 0003 against legacy pre-release fixtures and mismatched-architecture negatives. This planning change intentionally leaves the currently verified draft and fixtures intact.

An application or an infrastructure provider exposes its settings through [settings v1](settings/README.md): a `settings` declaration and a route of its own that answers the settings v1 operations. Application configuration v1 is removed. The Registry refuses a new package with a route on its contract path `/contracts/plugin-configuration/v1.openapi.yaml` with `CONFIGURATION_CONTRACT_WITHDRAWN`, whether the package comes from an upload, the command line or a source. A package admitted earlier keeps running, and one that is stored can still be installed, enabled, upgraded and rolled back. The same package, with the same digest, can also be admitted again, for example to reinstall it from its source. The Shell shows its other routes as before and leaves the configuration route out.

## Permission names and replacements

These two fields of `permissions.definitions[]` are optional and were [added later](#fields-added-later) ([PRD 0102](../prds/Todo/0102-plugin-permissions.md)):

```json
{
  "id": "org.example.notes.write",
  "name": "Write notes",
  "description": "Create and change notes",
  "replaces": ["org.example.notes.use"]
}
```

- `name` has at most 60 characters. The administration shows it in lists, with the description below. Without a name it shows the description. The ID is under technical details.
- `replaces` lists earlier permissions of the same plugin. Use it when a release splits or renames one. The review proposes to give the new permissions to exactly the people who have the earlier one, and the administrator decides. An update of the suite by its installer gives them without a question if they allow no more than the earlier one did ([PRD 0102](../prds/Todo/0102-plugin-permissions.md#updates-by-the-installer)). A new permission without `replaces` belongs to nobody until an administrator gives it.
- Whoever has the earlier permission on one of its routes gets the new one on all routes that the new one opens. A rule for a single record stays limited to that record.
- A replaced permission lies below the plugin's own ID (`NAMESPACE_VIOLATION`), and the package does not define it any more (`DUPLICATE_ID`).
- Each replaced permission counts once for each route that the new permission opens. A package can have at most 64 of these in total (`REPLACEMENT_LIMIT`).

What happens to access that people already have:

| Event | Access |
| --- | --- |
| The plugin is disabled | It stays without effect until the plugin is enabled. |
| It is uninstalled and its data kept | It is set aside. When the plugin is installed again, the review asks once whether to restore it. |
| Its data is purged | It is deleted. |
| An upgrade does not define the permission any more | It is set aside and returns only with a rollback. |
| A rollback to a release that does not define the permission | It is deleted. A refusal of it becomes one of the permission that it replaced. |

Between the confirmation of an upgrade and its activation, people have both the earlier permission and the one that replaces it. If an administrator takes the earlier one away in that time, or refuses it for a group, this covers the new one too. This also applies if the new permission replaces a second one that people still have: give the new one again if they should keep it. Lifting a refusal lifts only the one that is named.

If the new permission is given only after the upgrade is active, everyone who had the earlier one at the upgrade gets it, also people from whom an administrator took a new one away since. The dialog says so before.

## Signed settings declarations

The top-level `settings` array contains public metadata only. Use `[]` for a plugin with no settings. The Registry refuses a new package that omits it with `SETTINGS_DECLARATION_REQUIRED` ([PRD 0066 S-2](../prds/Done/0066-settings-levels.md)). The same exception applies to a package admitted before that rule: it keeps its whole life cycle and can be reinstalled from its source with the same digest. Each declaration has a unique ID under the plugin namespace, a title, a description, a type and a nonempty set of levels drawn from `server`, `organization` and `personal`. The order in the manifest does not affect precedence.

Use `boolean`, `number`, `text`, `choice` or `list`. A choice must enumerate distinct nonblank strings in `choices`. Multiple levels require one [combining rule](settings/README.md). Use `merge` only for lists, `limit` only for numbers, or `override`. Omit the rule for a single level.

Use `referenceType` on a personal `text` or `list` setting for one opaque application record ID or an ordered list of IDs. The application keeps the records and provides its own editor. Use `perResource` for a personal value attached to each resource, such as a collection. A multi-level setting with `perResource` uses numeric `limit` so the same higher-level bounds constrain each personal choice. Both fields name types under the plugin's own namespace. They do not register a public capability or grant access to any record. See [personal resource values](settings/README.md#personal-resource-values).

For private organization records managed in the application, declare [`editor: "application"`](settings/README.md#organization-records). This is for a number per resource or a list of references. Keep the records and their access rules in the application.

For a computed number such as storage used by a member, declare `"readOnly": true` with `type: "number"` and `levels: ["personal"]`. The declaration carries no value. See [read-only values](settings/README.md#read-only-values).

Add a `test` to a setting that is not private to let an administrator check it for one member. It has a title, a description and 1 to 8 text `inputs` with unique IDs. See [diagnostic tests](settings/README.md#diagnostic-tests).

An infrastructure provider declares settings only at the `server` and `organization` levels. The Registry refuses a new package with a `personal` one with `PROVIDER_PERSONAL_SETTING`. Administrators see and change these settings in Server settings and Organization settings. Members do not see them.

Secrets never go through settings v1. Request them as [`secretRefs`](#provisioning-and-migration-invocation) and let the operator or administrator supply the value. A setting whose name looks like a secret gets no protection: its value is stored and shown like any other.

Mark private settings with `"private": true`. The diagnostic service must withhold private values. `private` does not protect a secret. Values, secrets, destinations and permissions do not belong in these declarations. A declaration grants no access and does not publish a route. The [synthetic fixture](fixtures/settings-declarations.json) exercises all value types.

## Provider author checks

Start with the [Calendar declaration](fixtures/provider-declaration.json). Its digest is a placeholder. Supply a digest of the configuration schema bytes in your release. Use your package namespace for the declaration and the advertised capability. Link the declaration to an actual service and include its permissions in the package requests. Advertise only the scopes, targets and features that you test.

1. Run Registry `validate-local MANIFEST` on the complete package manifest. Check the offered capability version against the declaration range. Inspect the requested grants, limitations and migration requirements in the source and admitted release dialogs.
2. Sign the complete release using your approved publisher workflow. Run `verify-package MANIFEST TRUST_STORE BLOBS ARCH` on the immutable staged bundle for each supported architecture. See the [Registry commands](../components/registry/README.md).
3. In an isolated organization, verify required operations, unsupported features, tenancy, permission withdrawal, timeout and retry behavior, recovery and configuration validation. For a stateful provider, verify export, import and reconciliation while preserving canonical IDs. Record evidence for the [capability owner](../docs/infrastructure-providers.md) before requesting approval.
4. To offer another package's capability, set `implements` in the provider declaration as described under [Implementing another package's capability](#implementing-another-packages-capability). Then test the connection, select the provider in the administrative Shell and check that every consumer works unchanged.
5. Verify that revoking the old approval withdraws the binding. Stage, approve and activate a compatible replacement and check that the consumer candidate and activation are unchanged. An incompatible replacement must leave the optional feature unavailable. No automatic fallback is implied.

For the platform reference test, build the Registry image with `components/registry/Dockerfile` from the repository root. Provide a wheel directory matching `components/identity/tests/requirements.lock` and the local test image tag.

```sh
FP_TEST_CATALOG_ONLY=1 FP_TEST_REGISTRY_IMAGE="$image" FP_TEST_WHEELS="$wheels" \
  bash components/gateway/tests/run-tls.sh
bash tools/distribution/qualify-ci.sh sdk
```

The catalog test uses PostgreSQL, signed packages and fixture activations. It exercises replacement within one package namespace. `bash tools/distribution/qualify-ci.sh sources` runs the selection rules against PostgreSQL, and the `FP_TEST_PROVIDER_SWITCH=1` mode of the browser suite switches a live consumer between two provider workloads. Live service behavior and state transfer require provider-specific tests. Consumers use `capabilityAvailability` (TypeScript) or `capability_availability` (Python and Rust) with the current platform decisions. Missing or contradictory reports yield no decision. Enable optional contributions only for `available`. Recheck authorization for each operation.

## Implementing another package's capability

A package always advertises capabilities under its own namespace. A provider declaration may add `implements`, the ID of one capability that belongs to another package. The Registry refuses an ID in the package's own namespace (`NAMESPACE_VIOLATION`) a second claim of the same ID, and a second declaration for one offered capability (both `DUPLICATE_ID`).

`implements` is a signed claim. It grants nothing and changes no binding. An administrator who holds `platform.providers.manage` selects the provider for one organization in **Capability providers** in the administrative Shell. Without a selection, only the package that owns the ID provides it. With one, only the selected release of the selected package does. If that release stops serving, the capability is unavailable. The platform does not return to the owner's package on its own.

A selection by a declaration names one release. An upgrade or a rollback of the selected package makes the capability unavailable until an administrator tests the release that now serves and selects it, under all the conditions below. Returning to the release that is still selected restores the binding without a new selection.

The Registry accepts a selection when all of these hold:

- The provider serves now, and its connection test passed for the same release within the last hour.
- Its offered version lies in the range of every approved consumer in the organization.
- Its declaration includes the `organization` scope.
- Both the current and the new provider declare `migration` as `configuration-only`. A stateful or undeclared provider is refused, because no tool moves its data yet.
- No approved plugin requires the capability. An operator disables that plugin first, changes the provider, then enables it again.

The stored-data condition looks at the release that each package last ran, not only at the selected one. If the selected package is upgraded to a stateful release, selecting that release, selecting another provider and a reset are all refused with `STATEFUL_MIGRATION_REQUIRED`. The new release never served the capability's address. It did run, though, and plugins and members can reach it at its own address, so it may hold data that a change would leave behind. The Registry cannot see whether it does. Uninstalling the package keeps its data and does not lift the refusal. Two things do:

- Roll the package back to the selected release. The binding returns at once, and the provider can then be changed.
- Uninstall the package and complete the purge of its retained data. Then select another provider or reset.

Returning to the owner's package (a reset) needs no connection test and no `organization` scope. The conditions on consumer versions, stored data and required consumers apply to it as well, for the owner's approved release. That release may have been upgraded while another provider was selected. If it now holds data or offers a version that a consumer does not accept, the reset is refused. For the owner's package an administrator has two ways on: select another provider, or disable the owner's plugin, reset, and enable the plugin again after reviewing it.

The Registry checks all conditions and stores the change in one transaction that holds the organization's catalog lock, so no consumer or release can be approved in between. A consumer approved later is not refused. It is matched whenever a binding is read, so an optional consumer with an unsuitable range gets no provider and shows as incompatible.

The connection test resolves the provider's route, connects to its workload and has Identity verify the workload's answer to a new challenge. It calls no provider operation. A release without a route fails the test. A pass does not show that the provider behaves correctly, so run the capability's conformance suite before you publish.

### Calling a capability instead of a plugin

`/api/v1/capabilities/{capability}/v{major}/...` reaches the provider that the organization currently binds. The rest of the path is appended to the route that the provider offers. A consumer that uses this address keeps working after a provider switch without a new build. Use `capabilityPath` (TypeScript) or `capability_path` (Python and Rust) to form it.

The Gateway resolves the binding on each request and rechecks it while the response streams. It then authorizes the caller for the provider's own route, exactly as when that route is called directly. Members therefore need access to the new provider's plugin. Only the offered route answers. Its settings and any nested route keep their own addresses.

### Selecting an application for an interface

An application that offers an interface of the platform ([PRD 0103](../prds/Todo/0103-ai-capability.md)) appears under **Capability providers** as soon as an approved plugin uses the interface with `one` provider. The rules differ from those for a declaration, because the Registry has compared the contract file and the application keeps its data for itself:

| Question | Rule |
| --- | --- |
| What does it need? | A connection test of the running release within the last hour, and a version in the range of every approved consumer. No declared scope or migration. |
| What does it follow? | Every update, rollback and disabling within the same installation, by the same publisher, while the running release offers the interface with the same major version. The page names the version that was tested and the one that runs. |
| When does it pause? | While the application is disabled, or its running release does not offer the interface that way. Nobody serves then, and no other application steps in. |
| When does it end? | With the uninstallation, and with a release of another publisher. It does not come back by itself, also not for the same package. |
| What does it allow? | Nothing. The member's permission, a grant between the applications and the approval of new network access stay checks of their own. |
| What does a reset do? | Nobody serves the interface any more, because an interface has no owner. |

# Versioned platform contracts

Initial wire major is v1. Initial platform, manifest, Rust SDK, Python SDK, TypeScript SDK, UI mount interface and individual contracts each start at 1.0.0 and release independently. These versions identify the proposed baseline. The [foundation schemas](../contracts/foundation/v1.schema.json) describe shared payloads and the [manifest contract](../contracts/plugin-manifest.md) defines package admission.

## HTTP and compatibility

Publish OpenAPI 3.1 with explicit operation IDs, security, bounds and error responses before implementing each endpoint. HTTP paths carry a major version. Use UTF-8 JSON and a typed error body with code, safe message and requestId; structured logs use the same ID. Distinguish 400 invalid input, 401 missing/invalid credentials, 403 denied operation, 404 absent or undisclosable resource, 409 state or idempotency conflict, 412 stale precondition, 429 throttling and 503 unavailable prerequisite. Never disclose protected existence through errors. Retry 429/503 only within the caller's deadline and respect Retry-After. Default total synchronous budget is 5 seconds with a maximum 2-second downstream authorization deadline. Long operations return an operation identifier.

Lists return items and optional nextCursor, default 50 and maximum 100. Cursors expire within 15 minutes, bind tenant, principal, filter and stable sort with unique tie-breaker, and use authenticated opaque tokens. Reapply authorization on every page. Retriable mutations require Idempotency-Key with 24-hour minimum replay retention, scoped to actor, tenant, method and operation. Bind key to the normalized request including preconditions; exact retry replays the outcome and mismatched intent returns 409. Durable mutation and idempotency state must commit together. Use strong ETags and If-Match for concurrent mutations, requiring 428 on omission where applicable. IDs are opaque strings; the resource owner/type and organization are explicit and never imply access.

Breaking wire shapes, removals, permission expansions and changed required behavior require a new appropriate major or explicit reapproval where applicable. Additive optional response fields require consumers to tolerate unknown fields; strict schema definitions apply to the producer for the published version. Requests with unknown fields are rejected unless a documented extension field allows them. Do not expand closed enums in place. Mark deprecation in OpenAPI, SDK and release notes with migration instructions and a removal date. During pre-1.0 development, breaking changes may replace the old contract when documented with migration instructions and updated clients and schemas. After stable public release, support the preceding major for at least six months after a replacement is released, subject to documented security exceptions. Publish a compatibility matrix and verify generated clients against their supported contracts. CI checks oldest/newest advertised SDK compatibility, producer schemas and a previous-major consumer before release. Registry rejects unsupported ranges before activation. Python publication maps prerelease versions explicitly to PEP 440, and registry compares the canonical SemVer declared in package metadata. The current [SDK compatibility matrix, migration notes and release process](sdk.md) cover the generated clients.

## Foundation endpoints

These are the initial operation and payload bindings. Each owning PRD publishes the OpenAPI document before service implementation.

| Owner and route | Request and behavior |
|---|---|
| Identity / OIDC discovery and registered authorization-code redirect | Authorization code with PKCE S256, state and nonce. Gateway owns secure browser session and CSRF defense. Confidential client handles token redemption, rotation and logout. No credentials in application APIs. |
| Authorization POST /api/v1/authorization/check | authCheck in, authDecision out. Principal comes from validated user/workload context. A tenant mismatch returns deny. Revision and expiry bound policy reuse. Transport/auth failures deny access at caller. Membership and grant mutations require admin entitlement, If-Match and idempotency. |
| Registry GET /api/v1/registry/routes | Workload-only paged route payloads pinned to catalog generation. Each route binds immutable destination identity, methods and permission. Return 503 on unavailable/current-generation failure. |
| Registry GET /api/v1/registry/contributions | Current organization context and user-visible catalog. Filter by activation, capabilities, route, resource permission and grants. Return typed manifest contributions with validated artifact identity and catalog revision. |
| Lifecycle POST /api/v1/plugins/{pluginId}/operations | lifecycleRequest in; 202 and Location for lifecycleOperation. Require expected generation and idempotency; install/upgrade require candidateDigest, all other actions reject it. Controller claims durable authorized intent. |
| Lifecycle GET /api/v1/plugins/{pluginId}/operations/{id} | Authorized lifecycleOperation and associated safe error. |
| Audit POST /api/v1/audit/records | Authorized producer inserts auditRecord via authenticated workload. Bind caller context, deduplicate actor/producer and ID, 201 on initial insert. Restricted paged GET on same path supports tenant, time and outcome filters. |

Install stages policy, artifacts, migrations and health before installed. Enable atomically publishes a generation after grants/readiness checks. Upgrade stages a new candidate and retains the desired activation state. Disable immediately prevents new admissions and transitions observed state after routing, navigation, subscriptions, search and plugin grants are withdrawn. Re-enable requires fresh checks and fresh grant activation. Uninstall requires disabled or installed state, detaches runtime and retains data. Purge requires uninstalled state and separately confirmed destructive authorization. Serialize per plugin and affected dependency closure; reject disabling a required provider with enabled dependents. Journal checkpoints and reconcile desired/observed state after restart with a fencing generation; keep last safe state, record indeterminate state on uncertain failure and deny access until reconciled. Never roll back schema-destructive mutations without a recovery procedure.

A purge operation must identify the completed uninstall, organization,
plugin and exact retained-data scope before confirmation. Confirmation must
authorize that same scope and a distinct destructive operation. Registry
and deployment workloads cannot infer data ownership from image names or
database names, and cannot delete through another service's database
credentials. Each affected data owner must apply its own authorized
deletion operation and return an outcome for the same request. Interrupted
or partially completed purges remain visible and retryable without
widening the confirmed scope. A fresh installation must not be treated as
the subject of a prior purge.

## SDK and contribution interface

The Rust and Python SDKs publish authorized HTTP transport, resource references, error parsing, idempotency, cursor iteration and event envelope validation. TypeScript exposes the equivalent browser-safe HTTP/client primitives, capability discovery, current context, navigation and contribution hooks. SDKs offer no raw credentials, direct databases, arbitrary destinations or authority to mint grants. HTTP authorization remains authoritative.

A frontend bundle exports async mount(container, context) returning a handle with async unmount(). Context carries route, organization, user view, SDK and AbortSignal; normal navigation can remount with fresh context. Abort pending work on transition, disable or teardown. The module cleans DOM, listeners, subscriptions, timers and workers in unmount and after partial mount failure. When the Shell has to reload the page, also after sign-out, it unmounts the module and waits up to one second for `unmount()` to finish, so a module can store a local draft of unsaved edits there. Shell contains render failures, quarantines failed mounts and discards stale completions. Same-origin modules have browser privileges irrespective of the context interface.

Workspace URLs have the form `/apps/{organization}/{plugin}` with an optional application-relative subpath and query. A deep link requests a workspace destination. Current organization membership, application eligibility and signed module verification still govern mounting. The administrative origin does not serve these addresses. The TypeScript mount context may provide `location` and `navigate(relativePath)` as additive hooks. The location is relative to the application, and the existing `route` still refers to its API prefix. The host validates navigation against the mounted namespace, owns history, and may remount on location changes. Modules render their own toolbars, secondary navigation and content within the host container. Older modules can mount through the existing container contract without the optional hooks.

The Shell's application catalog may include `optionalCapabilities`, an effective map of declared capability identifiers to bound contract versions. The browser host can expose this map through the additive `subscribeOptionalCapabilities(listener)` mount hook. It delivers an initial snapshot and changes until unsubscribe or mount teardown. A missing capability means its contribution is unavailable. The Registry uses the signed manifest and admitted provider binding, and the Gateway checks current route authorization and workload readiness for the user and organization. This discovery result controls presentation. Each subsequent request still requires its own authorization. Discovery withdraws an unavailable optional contribution while the application remains usable when its required dependencies are healthy.

Register navigation, commands, context menu actions, settings, administration, widgets, file viewers/editors, resource actions, import and export through versioned extension point IDs and payload schemas. A contribution names its handler, label, point version, permission, order and optional capability, resource type or MIME filter. Host renders by order then plugin/contribution ID. Validate point-specific inputs and results, recheck authorization on click and unpublish on disable. Calendar's schedule-meeting action vanishes when Contacts is unavailable. Files selects viewers/editors by registered MIME and capability and falls back to authorized safe download/preview. A disabled contribution is removed from menus, shortcuts and deep links.

## Shared contract inventory

| Contract | Producer → consumer and required semantics | Completion gate |
|---|---|---|
| Configuration and preferences | platform → users/operators; typed defaults, scope precedence user/organization/installation, optimistic writes and audit | PRD 0001 baseline and PRD 0004 user layout |
| Secrets | operator store → workload; reference-only, rotation, version and scoped delivery | PRDs 0001–0003 |
| Storage/sharing/quotas | storage → apps; resumable streams, checksums, versions, reservation accounting, bounded signed URLs and revoke/share semantics | Phase 2 |
| Search | providers → search → caller; recheck authorization before metadata, snippets and counts; reindex, tombstones and disable cleanup | Phase 2 |
| Notifications | producer → notification service → caller; authorized links, subscriptions, local delivery, preferences and optional SMTP | Phase 2 |
| Jobs | service → workers/operators; durable progress, cancel/retry, deduplication and bounded attempts | Phase 2 |
| Event | producer → broker → consumer; schema and AsyncAPI catalog, outbox, authenticated producer, ACLs, per-partition ordering, deduplication/DLQ, bounded replay and minimal data | Phase 2, broker baseline PRD 0001 |
| Realtime | realtime → authorized subscribers; presence ephemeral, durable collaboration separate, expiry/reconnect and revocation | Phase 2 |
| Webhooks | owner → enabled integration; tenant-bound secret, timestamp/replay window, redirect/DNS policy, rate and retry bounds | Before connector activation |
| Migration | owner → controller; explicit source/target versions, expand/maintenance, locking and recovery | PRDs 0001 and 0003 |
| Import/export | app → authorized user or storage; typed job status, versioned formats, loss reporting and streaming quotas | Phase 2 primitives, phase 3+ app formats |

Events use the foundation event envelope and contract-specific payload schemas. Consumers deduplicate by event ID. Tenant and producer identity derive from authorized producer context. An event does not grant access to a resource or replace a synchronous authorization check.

Discovery and registration stage candidates without publishing them. Offline package import uses the same immutable staging and admission rules. Package export carries the signed manifest and immutable distributable artifacts, excluding live data and secret values. Data export/import is a separate authorized workflow under retention and ownership policies. A rollback that reuses a previous signed candidate follows the upgrade contract and requires a version-specific migration compatibility decision. An unsupported rollback fails without mutation.

Publish deprecation and migration guidance alongside generated Rust, Python and TypeScript API clients, versioned authorization helpers, UI components and testing fixtures. The developer CLI validates, scaffolds, packages and exercises plugins in local isolated infrastructure. PRDs 0004–0005 own SDK and independently built template acceptance. [PRD 0096](../prds/Todo/0096-developer-cli.md) owns the CLI, [`fp`](../components/cli/README.md). SDK migration guidance lives in [docs/sdk.md](sdk.md).

Identity uses the [versioned provider boundary](identity-providers.md). The OIDC endpoint binding applies to external providers. fp_auth exposes a supported native authentication flow through the trusted identity boundary. SDK actor context uses only the internal user ID and authorized organization, session and entitlement context. SDKs never pass upstream provider tokens or external user keys to plugins.

[ADR 009](infrastructure-providers.md) defines the capability provider registration and selection contract. The registry verifies signed structured provider declarations before activation. A provider binding is selected, versioned and audited by the capability owner. Plugins receive documented capability availability and semantic errors, never vendor endpoints or credentials. Configuration-only replacement and stateful migration are distinct administrative operations.

Reserve the fp.ai namespace and [versioned AI SDK/HTTP contract](../contracts/ai/v1.md). Identity and authorization expose the scoped principal, app/operation, policy and resource context for intersecting administrative restrictions. Secrets resolve isolated provider assignments through scoped execution, with assignment ID for attribution and no raw key in client contracts. Audit distinguishes configuration, approval, inference metadata and tool outcomes. Registry tools, models and providers require independent admission and policy decisions.

Maintain normative OpenAPI, JSON Schemas, events, capabilities, auth rules, manifest and UI contracts independent of SDK implementation languages. Release and test SDKs separately. [ADR 013](developer-ecosystem-adr.md) owns additional tooling and optional frameworks. [Installation blueprint v1](../contracts/installation/v1.md) defines the proposed shared website/CLI/manual input and immutable lock structure, with compilation and peer deployment qualification in INST-01.

ADR 015 requires registry-bound routing and private encrypted authenticated service paths. Public ingress remains a single logical HTTPS endpoint by default. ADR 009 wrapper packages are regular independently admitted capability providers using supported upstream APIs and scoped authorization. [Networking](networking-adr.md) · [Wrapper requirements](infrastructure-providers.md#independent-capability-adapter-containers)

## Resource sharing recipient discovery

[Recipient discovery v1](../contracts/recipient-discovery/v1.md) defines the reusable search and grant-label boundary. Application adoption requires the verification gates in that contract.

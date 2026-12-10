# Architecture

## Current implementation

This page began as the Phase 0 architecture baseline. The sections after this one keep that baseline, including its proposed component tree, which was a plan rather than the implemented layout. The implemented system is:

- **Rust platform services** in `components/`: `identity`, `fp-auth`, `authorization`, `audit`, `registry`, `gateway`, `deployment-controller` and `oidc-wrapper`. Each is a static binary in a minimal image with its own PostgreSQL database and roles.
- **Shells and SDKs**: `shell` (Application and Administrative Shells), `design-system` (Svelte components and the framework-independent public CSS layer), and `sdk-rust`, `sdk-python` and `sdk-typescript`.
- **Native applications**, each with its own backend, Svelte frontend module, migrations, tests and signed package: `contacts-starter`, `calendar`, `mail`, `documents`, `spreadsheets`, `presentations` and `files`.
- **Deployment** in `components/deploy`: Docker Compose and Helm definitions for PostgreSQL, S3-compatible object storage, RabbitMQ, a Valkey cache (Redis-compatible alternatives supported) and OpenTelemetry.

Services that the baseline proposed but that do not exist as separate components, such as storage, search, notifications, realtime and jobs, are not implemented. Applications own those concerns themselves today, for example PostgreSQL search in each application and S3 access in Files.

### Cross-application capabilities

Applications never call each other's databases or import each other's code. One application uses another only through an optional capability declared in both signed manifests:

1. When a consumer is installed, the Registry binds each optional capability it declares to the single active, approved provider in the same organization within the declared version range.
2. The Shell tells the consumer's browser module which capabilities are bound. Features whose provider is absent stay hidden.
3. The browser module calls the provider through the Gateway with the member's own session. The provider authorizes the member's access to the specific resource on every request, including every chunk of a transfer.

The bound capabilities today are recipient lookup (Contacts to Mail and Calendar), scheduling (Mail to Calendar), Files resources (Files to Mail) and Office resources (Documents, Spreadsheets and Presentations to Files and Mail). Office resources export only each provider's native format. The contracts are in [contracts/](../contracts) and [prds/files-capabilities.md](../prds/Done/files-capabilities.md). Separately, a signed manifest may declare a navigation parent ([contract](../contracts/application-navigation-v1.md)), which the Shell uses only to group links; it grants no access or capability. Required bindings are resolved at installation. Optional bindings are derived from current eligible activations in the same organization and are discovered without reinstalling the consumer. See [capability rebinding](../prds/Done/optional-capability-rebinding.md).

# Architecture baseline (Phase 0)

## Boundaries and repository tree

The workspace coordinates independent releases, never imports one deployed application's internals. Every deployable component will own a Dockerfile, pinned dependencies, version, README, tests, API and release artifact. Proposed tree at Phase 0 (see [Current implementation](#current-implementation) for what exists):

```text
components/
  deploy/ controller/        # Compose, Helm, operations and isolated reconciler
  shell/ gateway/ identity/ fp_auth/ authorization/ registry/ audit/ configuration/
  sdk-rust/ sdk-python/ sdk-typescript/ design-system/ events/
  storage/ search/ notifications/ realtime/ jobs/
  document-engine/ spreadsheet-engine/
  plugin-template/ plugin-files/ plugin-mail/ plugin-contacts/
  plugin-calendar/ plugin-documents/ plugin-spreadsheets/
  plugin-presentations/ plugin-notes/ plugin-wiki/ plugin-chat/
  plugin-tasks/ plugin-projects/ plugin-photos/ plugin-forms/
  plugin-whiteboard/ plugin-pdf/
contracts/                   # versioned schema and event contracts
prds/ docs/                  # gates, decisions and evidence
```

Foundation comprises identity, authorization, gateway, shell, registry, SDKs, lifecycle, audit, configuration and deployment. Shared services expose storage, search, notifications, jobs, events, realtime, editors, media, preferences, sharing and organizations through versioned capabilities. Native application plugins consume those contracts, not each other's tables or source. A plugin can be absent without preventing unrelated components from starting.

Svelte/TypeScript/Vite shell loads registry-discovered trusted modules through a versioned mount/unmount API with cleanup and error containment. Trusted code shares the shell origin and is not a security sandbox. Untrusted UI remains disabled until a separate-origin capability broker is designed and tested. Rust-first services use reviewed libraries and service-owned migrations; each owns a separate PostgreSQL database and credentials, even on a shared server. RabbitMQ carries asynchronous events, Redis holds ephemeral state, and a storage service mediates S3-compatible object access. Rust/WASM supports justified editing and calculation workloads. Compose and Helm are required peers.

## Dependency graph and gates

```text
Phase 0 contracts + decisions
  -> identity + authorization + registry + gateway + shell + audit + SDK + deployment (1)
  -> storage/sharing + events + search + jobs + notifications + realtime (2)
  -> Files + Contacts -> Calendar + Mail (3)
  -> document/spreadsheet engines -> Documents/Spreadsheets/Presentations + Notes/Wiki (4)
  -> Chat/Tasks/Projects/Photos/Forms/Whiteboard/PDF (5)
  -> security, accessibility, recovery and production release (6)
```

Arrows mean verified prerequisites, not mandatory runtime dependencies between optional plugins. External relationships use opaque resource references and capability discovery. Phase 0 is not complete until contracts and choices receive review, schema validation and the requirements matrix has been checked against the specification. No critical gate may be bypassed.

## Data ownership

| Owner | Canonical data | Access by others |
|---|---|---|
| Identity | canonical internal users, mappings, platform sessions and profiles | authenticated OIDC/API contracts |
| fp_auth | local credential verifiers, factors and recovery secrets | versioned authentication provider interface |
| Authorization / organization | memberships, roles, grants | authorization checks and scoped events |
| Registry | manifests, catalog generation, approved digests and activation | registry API; administrator-operated deployment interface |
| Deployment controller | desired operations, observed state, fencing and recovery journal | authenticated lifecycle interface only |
| Configuration | typed settings, scoped preferences and secret references | configuration API and operator-owned secret store |
| Audit | security records and retention | restricted audit API |
| Storage | metadata, versions, quota accounting and objects | authorized storage API only |
| Search | derived index | permission-checked API; rebuildable |
| Notifications / jobs | durable notification / job records | scoped service APIs and events |
| Each application | its own application records | its own public capability API and events |
| Redis | ephemeral coordination and presence | scoped service use; never canonical data |

No cross-service SQL, foreign keys or direct bucket access. Backups must coordinate database snapshots, object versions and configuration; restore tests establish actual consistency.

## Proposed decisions requiring review

1. Identity: implement the approved provider abstraction, bundled fp_auth and optional standards adapters.
2. Lifecycle: a separate administrator-operated controller is approved for Compose and Kubernetes. Docker socket access must never reach web-facing services; define equivalent operations and recovery for both modes.
3. Realtime collaboration: choose a reviewed CRDT or OT implementation after convergence, accessibility and persistence evaluation; no algorithm or compatibility claim is made yet.
4. Image provenance, key custody, service authentication, TLS termination, network policies, outbound URL validation and supported versions require ADRs and operational tests before activation.

The registry owns the serving catalog. Only the controller can reconcile accepted workload intent. Identity authenticates principals, authorization owns product membership and entitlement, and each resource owner enforces authorization before reads and writes. Core may run with zero optional plugins. Configuration and secret references flow through scoped contracts. Neither edge routing nor plugin manifests provide generic service discovery for arbitrary upstreams.

Use separate database owners, runtime roles and migration roles. Revoke PUBLIC database CONNECT, avoid inherited superuser/creation grants, provision app-scoped broker identities and object namespaces and exercise the same component interfaces with databases on different hosts. Each independently releasable component owns its locks, build, migrations, API conformance, SBOM and deployment inputs. See the [decision register](decisions.md) for approvals and the [Phase 1 sequence](../prds/README.md) for gates.

The owner approved provider-agnostic identity with bundled fp_auth. Canonical identity, sessions and application authorization remain platform-owned. Provider credentials terminate at the identity boundary. See the [provider contract](identity-providers.md). The owner also approved automated reconciliation and an administrator-operated manual deployment path. Both consume constrained and auditable workload intent and keep deployment privileges outside the serving plane.

The [ADR 009 bootstrap trust sequence and capability inventory](infrastructure-providers.md) define the operator-owned trust root and replaceable infrastructure provider boundaries. Place adapters inside their capability owners. Keep the relational platform explicitly PostgreSQL-based.

Place optional fp_ai under shared capabilities. It owns model bindings, inference executions, reservations and usage metadata in its own database. Context remains owned by application/storage services. Providers receive scoped, authorized context through the inference boundary. Optional adapter and tool registrations use the registry. Bootstrap, identity, shell and ordinary apps require no AI workload, model image or external egress. [ADR 011](ai-adr.md)

The core language is Rust under ADR 012. The committed Python checkpoint is superseded and preserved. Frameworks and SDK languages stay on the consumer side of public contracts. The installer compiles trust-verified blueprints into existing Compose/Helm contracts using local secrets. Physical co-location is deferred until metrics and a dedicated design review justify it. The privileged controller stays isolated. See [foundation verification dependencies](prd-dependencies.md).

One logical HTTPS ingress fronts the installation. Private workloads and capability adapters communicate through approved authenticated paths; ordinary app installs add no public listener. Compose and Helm implement equivalent security outcomes with deployment-specific mechanisms. [ADR 015](networking-adr.md)

CRITICAL PROJECT CLASSIFICATION AND TECHNOLOGY OVERRIDE

This project is a production-grade, full-stack, self-hosted enterprise web application platform. It is NOT a game, static website, frontend prototype, desktop application or single-page demonstration.

Ignore any default project scaffolding or technology selection that conflicts with this specification.

MANDATORY TECHNOLOGIES:
- Frontend: Svelte + TypeScript + Vite.
- First-party core backend: Rust-first under ADR 012. Plugin backend languages are independent.
- Database: PostgreSQL.
- Message broker: RabbitMQ.
- Cache: Redis.
- Performance-sensitive editing engines: Rust + WebAssembly.
- Deployment: Docker Compose and Kubernetes via Helm.

React is expressly prohibited. Do not generate React components, React scaffolding or React dependencies.

Do not use Unity, Unreal Engine, Godot or any other game engine.

The application must be implemented as a collection of independently buildable, independently deployable, containerized platform services and application plugins.

Do not substitute a frontend-only implementation, browser-local persistence, mocked backend services or simulated infrastructure.

The engineering specification below supersedes all default templates, inferred technology preferences and automatic scaffolding decisions.

If the execution environment cannot support this architecture, explicitly report the limitation rather than substituting a different architecture.

# FuzzyPeanut v2 — Product Requirements and Engineering Specification

## 1. Mission
[CHARTER.md](CHARTER.md) defines the binding free-core, household-first and independent ecosystem principles. All native productivity requirements in this specification remain in scope.

Build FuzzyPeanut, a production-grade, self-hosted, modular, plugin-driven groupware and productivity platform that serves as an alternative to Microsoft 365 and Google Workspace.

FuzzyPeanut must be an independently developed, cohesive software ecosystem, not a collection of existing applications assembled behind a shared interface.

The platform must support individuals, households, small businesses, enterprises, educational institutions and organizations that require complete ownership of their data and infrastructure.

The long-term objective is a general-purpose application platform upon which an entire productivity ecosystem can be built, including applications developed by independent third-party developers.

Treat this specification as binding engineering requirements, not optional suggestions.

The words MUST, MUST NOT, REQUIRED and SHALL indicate mandatory requirements.

## 2. Non-Negotiable Engineering Rules

- MUST NOT implement FuzzyPeanut by wrapping, embedding, reskinning or reverse-proxying existing end-user groupware applications.
- MUST NOT use Nextcloud, ownCloud, Roundcube, SOGo, Zimbra, Open-Xchange, ONLYOFFICE, Collabora, Mattermost, Rocket.Chat or similar complete end-user products as substitutes for native FuzzyPeanut applications.
- MUST NOT use iframes to disguise third-party applications as native plugins.
- MUST NOT introduce hidden coupling between plugins.
- MUST NOT build a monolithic backend containing all application functionality.
- MUST NOT hardcode individual application plugins into the platform shell.
- MUST NOT require changes to platform source code to install a new application plugin.
- MUST NOT require proprietary SaaS services, external licensing servers or cloud accounts.
- MUST NOT create nonfunctional buttons, placeholder screens, simulated API responses or fake backend functionality and represent them as completed features.
- MUST NOT silently reduce the requirements of this specification.
- MUST NOT sacrifice security, maintainability or architectural integrity for rapid visual demonstrations.
- MUST NOT use proprietary assets, source code or branding from reference applications.
- MUST NOT require development tools or language runtimes to be installed directly on the host operating system.
- MUST NOT assume that Kubernetes is the only supported deployment environment.
- MUST NOT invent cryptographic algorithms or security protocols.

Open-source libraries, protocol implementations, databases, infrastructure services, rendering libraries and other foundational software are encouraged.

The distinction is between consuming foundational software components and outsourcing entire application experiences to third-party products.

All first-party applications must be native FuzzyPeanut applications.

## 3. Required Technology Stack

### Backend

- Implement first-party core services directly in Rust with maintained, reviewed libraries, stable toolchains and versioned service-owned migrations. Evaluate Tokio, Axum and SQLx through security and conformance.
- Use another implementation language for specialized components only with documented engineering justification. Third-party plugins may use any language that meets the contracts.
- The pre-release Python foundation is a historical prototype. Preserve its Git history and evidence. No Python migration tooling, compatibility layer or parallel production runtime.
- PostgreSQL as the primary relational database.
- RabbitMQ for asynchronous events and message delivery.
- Redis for caching, ephemeral state, distributed coordination and appropriate realtime workloads.
- S3-compatible object storage through a documented storage abstraction.
- A self-hosted S3-compatible storage implementation for default deployments.
- OpenAPI for documenting HTTP interfaces.

### Frontend

- Svelte using a currently supported stable release.
- TypeScript with strict type checking enabled.
- Vite-based frontend tooling.
- A shared, first-party FuzzyPeanut component library and design system.
- A documented, versioned frontend SDK.
- Responsive layouts for desktop, tablet and mobile browsers.
- Progressive Web App capabilities where appropriate.

Do not introduce React, Angular, Vue or additional frontend frameworks into first-party applications without an approved architectural decision record.

### Performance-Sensitive Components

Use Rust where justified for:

- Document editing engines.
- Spreadsheet calculation engines.
- Structured document manipulation.
- High-performance indexing.
- Computationally expensive client-side operations.

Compile client-side Rust engines to WebAssembly where appropriate.


### Infrastructure

- Docker.
- Docker Compose.
- Kubernetes.
- Helm.
- OCI-compatible container images.
- OpenTelemetry.
- Prometheus-compatible metrics.
- Structured application logging.

Use stable, supported dependency versions. Pin dependency versions and document compatibility requirements. Qualify mandatory components on AMD64 and ARM64.

## 4. System Architecture

FuzzyPeanut shall consist of three architectural layers:

### Layer A: Platform Foundation

Mandatory platform components responsible for operating the ecosystem.

- Identity and authentication.
- Authorization.
- API gateway.
- Application shell.
- Plugin registry.
- Plugin lifecycle management.
- Backend SDK.
- Frontend SDK.
- Shared design system.
- Event infrastructure.
- Configuration management.
- Secrets management.
- Audit infrastructure.
- Deployment infrastructure.

### Layer B: Shared Platform Services

Reusable capabilities available through documented APIs and SDK contracts.

- File and object storage.
- Search.
- Notifications.
- Resource sharing.
- Background jobs.
- Realtime communication.
- Document editing.
- Spreadsheet calculation.
- Media processing.
- Import and export.
- User preferences.
- Organization management.

Shared capabilities may themselves be independently deployable platform service plugins.

### Layer C: Application Plugins

Native end-user applications installed independently.

No application plugin may depend upon another application's internal implementation.

Application dependencies must be declared through versioned capability contracts.

The platform must remain functional when any optional application plugin is absent.

## 5. Repository Architecture

Design the project as independently releasable components.

Expected repository or component boundaries include:

- fuzzypeanut/deploy
- fuzzypeanut/shell
- fuzzypeanut/gateway
- fuzzypeanut/identity
- fuzzypeanut/authorization
- fuzzypeanut/registry
- fuzzypeanut/sdk-python
- fuzzypeanut/sdk-typescript
- fuzzypeanut/design-system
- fuzzypeanut/events
- fuzzypeanut/storage
- fuzzypeanut/audit
- fuzzypeanut/search
- fuzzypeanut/notifications
- fuzzypeanut/realtime
- fuzzypeanut/jobs
- fuzzypeanut/document-engine
- fuzzypeanut/spreadsheet-engine
- fuzzypeanut/plugin-files
- fuzzypeanut/plugin-mail
- fuzzypeanut/plugin-contacts
- fuzzypeanut/plugin-calendar
- fuzzypeanut/plugin-documents
- fuzzypeanut/plugin-spreadsheets
- fuzzypeanut/plugin-presentations
- fuzzypeanut/plugin-notes
- fuzzypeanut/plugin-wiki
- fuzzypeanut/plugin-chat
- fuzzypeanut/plugin-tasks
- fuzzypeanut/plugin-projects
- fuzzypeanut/plugin-photos
- fuzzypeanut/plugin-forms
- fuzzypeanut/plugin-whiteboard
- fuzzypeanut/plugin-pdf
- fuzzypeanut/plugin-template

Development may initially occur within a single coordinating workspace, but each component must maintain independent build boundaries, dependencies, versioning, tests and release artifacts.

A coordinating workspace MUST NOT become a monolithic application.

Every deployable backend service and application plugin must have its own Dockerfile.

Every component must have its own README, documented interfaces and automated tests.

No component may import another independently deployed application's internal source code.

Cross-component functionality must use public APIs, versioned SDK interfaces or declared event contracts.

## 6. Plugin Architecture

The plugin architecture is the defining characteristic of FuzzyPeanut.

Plugins must be genuine independently deployable applications, not merely frontend extensions.

Support at least four plugin categories:

1. Platform service plugins.
2. End-user application plugins.
3. Integration and connector plugins.
4. UI extension plugins.

A plugin may provide:

- Backend API endpoints.
- Frontend application views.
- Navigation entries.
- Dashboard widgets.
- Settings panels.
- Administrative panels.
- Resource types.
- Permissions.
- Search providers.
- Notification types.
- Event producers.
- Event consumers.
- File viewers.
- File editors.
- Importers.
- Exporters.
- Background jobs.
- Context menu actions.
- Command palette actions.
- Resource relationships.
- Interoperability capabilities.

### 6.1 Plugin Manifest

Every plugin must include a machine-readable, schema-validated manifest.

At minimum, support:

- Globally unique plugin identifier.
- Plugin name.
- Description.
- Publisher.
- Plugin version.
- License.
- Plugin category.
- Minimum supported platform version.
- Maximum supported platform version where required.
- Required SDK versions.
- Backend service definition.
- Frontend entry point.
- Container image references.
- Required platform capabilities.
- Provided platform capabilities.
- Optional dependencies.
- Required dependencies.
- Declared permission scopes.
- API route registrations.
- Navigation registrations.
- Settings registrations.
- Administrative interface registrations.
- Search provider registrations.
- Resource type definitions.
- Published event schemas.
- Subscribed event schemas.
- Storage requirements.
- Database migration information.
- Health check definitions.
- Readiness check definitions.
- Resource requirements.
- Upgrade compatibility requirements.
- Package integrity information.

Publish and validate a formal JSON Schema for plugin manifests.

### 6.2 Plugin Lifecycle

Support:

- Discovery.
- Registration.
- Installation.
- Configuration.
- Dependency validation.
- Enablement.
- Disablement.
- Health monitoring.
- Updates.
- Version compatibility checking.
- Migration execution.
- Rollback where supported.
- Uninstallation.
- Optional data retention.
- Explicit data purging.
- Plugin export and import.
Lifecycle operations MUST be authenticated, authorized, audited, idempotent and recoverable. Implement explicit lifecycle states and dependency resolution, including cycle detection. Disabling a plugin must remove its routes, navigation, search registrations, event subscriptions and active access grants without deleting retained data. Uninstallation must not purge data without separate explicit authorization. Installation and upgrades must validate publisher trust, signatures and digest bindings, compatibility, migrations and health before activation. Failed operations must leave a recoverable state. Never expose the Docker socket to a web-facing service; use a separate administrator-operated deployment controller with constrained workload policy. Kubernetes deployments must use narrowly scoped RBAC. Both deployment modes must support equivalent documented lifecycle operations.

### 6.3 Runtime and isolation

The Shell MUST discover enabled plugins from the registry at runtime. No rebuild or hardcoded application imports may be required. Define a versioned frontend mount/unmount contract, route namespaces, error boundaries, resource cleanup, navigation and SDK injection. Trusted first-party UI modules may share the Shell execution context; do not claim this isolates malicious JavaScript. Untrusted extensions MUST use a separately isolated origin and explicitly brokered capabilities or remain disabled. Third-party application embedding is not an acceptable substitute for native applications.

Each backend owns a separate PostgreSQL database and credentials, migrations and data lifecycle. A shared PostgreSQL server is acceptable. Cross-service SQL, foreign keys, direct database writes and direct access to another service’s object buckets are prohibited. Use stable opaque resource identifiers and capability APIs for relationships. A plugin failure must not prevent unrelated plugins from operating. Enforce scoped service identities, network policies, bounded timeouts, retries and circuit breakers.

### 6.4 SDK and interoperability

Publish independently versioned Python, Rust and TypeScript SDK packages, manifest schema, generated API clients, event schemas, capability discovery, authorization helpers, resource references, UI components, testing fixtures and a plugin template. Define compatibility and deprecation policies. The template must build, test, install and demonstrate a new application without editing platform code. Supply a complete developer guide and CLI for validation, scaffolding, packaging and local testing.

## 7. Identity, authorization and security

Identity is a mandatory foundation, not an optional application. Implement native login, logout, enrollment, account recovery, invitations, user and group administration, session management, MFA enrollment and revocation, and organization administration. Use bundled independently deployable fp_auth, mature reviewed authentication libraries, and a provider abstraction for optional standards-based federation; do not implement cryptography from scratch. Provide local self-hosted identity by default, with optional external OIDC federation. No external identity provider is mandatory. See ADR 002 for platform ownership, provider compatibility, sequencing and credential isolation.

Use one native account enrollment workflow for installation bootstrap, new accounts, organization invitations, authorized authenticator resets, and later authenticator enrollment or replacement. Use expiring single-use invitations or an authorized bootstrap channel. Let the account owner choose the password for new local credentials and scan a locally generated authenticator QR code, with an accessible manual key fallback. Verify possession before activating credentials, present single-use recovery codes privately, and offer passkey enrollment through the supported account flow. Administrators issue enrollment authorization without receiving another person's password or authenticator secret. Existing credential changes require appropriate fresh reauthentication. Enforce the selected authentication policy and keep federation available without mandatory local credentials when that policy permits it. Keep enrollment secrets out of logs, telemetry, screenshots and external services. Future account creation paths must reuse this workflow.

Support secure password hashing through the selected reviewed identity engine, WebAuthn/passkeys and TOTP where supported by the identity engine, recovery codes, rate limits, session expiration, revocation and secure bootstrap of the first administrator. Never ship default credentials. Use secure HttpOnly cookies, CSRF protection, appropriate SameSite settings and TLS in production. Do not store long-lived bearer tokens in browser local storage.

Authorization MUST be enforced server-side at every resource and action boundary. Support organizations, memberships, groups, roles, scoped permissions, resource ownership, delegated sharing and service accounts. Default deny. Separate platform administrator, organization administrator, plugin administrator and ordinary user roles. Cross-organization access must be denied unless explicitly supported through an authorized sharing contract. Validate issuer, audience, expiry and scopes of tokens. Use short-lived workload credentials and explicit delegation for acting on behalf of a user. Never trust user or tenant headers from untrusted clients. Permission revocation must propagate within a documented bounded interval; test stale cache behavior. UI visibility is not authorization.

Threat model account takeover, privilege escalation, IDOR, tenant escape, XSS, CSRF, SSRF, injection, unsafe file parsing, path traversal, malicious plugins, event spoofing, dependency compromise and secrets leakage. Apply outbound destination validation including redirects and DNS rebinding protections where user-controlled URLs are fetched. Encrypt transport; document encryption at rest and key custody. Redact credentials and sensitive content from logs and telemetry. Maintain security audit trails with restricted access and retention controls. No mandatory telemetry or external analytics.

## 8. Gateway, events and platform contracts

Expose a unified authenticated API gateway and stable versioned APIs. Route only registered healthy services; do not allow arbitrary proxy destinations. Publish OpenAPI specifications, consistent error envelopes, cursor pagination, validation, request identifiers and documented rate limits. Use idempotency keys for retriable writes and optimistic concurrency where appropriate.

Use RabbitMQ for asynchronous messaging. Define versioned event envelopes with event ID, type, schema version, producer, organization, actor where appropriate, resource ID, occurrence time, correlation and causation IDs. Enforce producer/consumer permissions; derive authoritative identity from authenticated service context. Use transactional outbox and idempotent consumers, bounded retries, dead-letter queues, replay controls and observability. Assume at-least-once delivery, not exactly-once delivery. Do not send unnecessary sensitive content through events. Document ordering guarantees and eventual consistency. Synchronous operations must not depend on asynchronous delivery for immediate authorization decisions.

## 9. Shared services

### Storage and sharing

Implement a canonical resource/file service over self-hosted S3-compatible storage. Support upload, resumable and multipart transfers, download, folders, move/copy, rename, trash, restore, versions, checksums, quotas and metadata. Enforce organization and resource authorization for every operation, including signed URLs. Bound URL lifetimes and validate file names, size and media types. Separate logical deletion from physical garbage collection. Support scoped sharing with users/groups and optional expiring password-protected external links. Provide malware scanning integration and quarantine workflow; do not present a scan as proof a file is safe. Maintain ownership and usage accounting. Use the storage API, not direct cross-plugin bucket access.

### Search

Provide permission-aware federated indexing across registered resource types, full-text search, filters, pagination, result links and incremental updates. Enforce authorization before returning titles, snippets, counts or results. Handle deletions and permission changes; fail closed when authorization cannot be established. Support reindexing and plugin disablement. Start with PostgreSQL full-text search unless measured requirements justify another engine.

### Notifications, jobs and realtime

Provide persistent in-app notifications, read/unread state, preferences, optional SMTP delivery and authorized deep links. Implement durable scheduled and asynchronous jobs with retries, cancellation, deduplication, status and dead-letter handling. Provide authenticated realtime subscriptions, reconnect behavior, presence and collaboration primitives. Never leak events across tenants or unauthorized resources. Redis is ephemeral infrastructure, not the canonical store for durable user data.

### Editing engines

Develop a shared structured document model, versioned serialization and editing operations for rich text, lists, tables, images, links, styles, undo/redo, selections, accessibility and clipboard support. Reuse it for documents, mail composition, notes, wiki and other rich-text surfaces. Implement collaboration using a documented, tested CRDT or OT approach with persistence, reconnect and conflict resolution. Use Rust/WASM where justified and maintain browser accessibility; canvas-only rendering without keyboard or assistive-technology support is unacceptable.

The spreadsheet engine is separate but shares common storage, collaboration and UI primitives. Implement typed cells, formula parsing, dependency graphs, recalculation, references, error propagation, circular-reference handling and deterministic tests. Never evaluate arbitrary code from formulas. Document supported file-format and formula compatibility; do not claim full Office compatibility without verification.

## 10. Shell and design system

Create a polished, original, cohesive desktop-class web experience inspired by the usability of mature productivity suites, not copied branding. Provide a persistent application launcher, collapsible navigation, global search, command palette, notifications, account menu, settings, organization switcher, breadcrumbs and contextual actions. Use shared design tokens for typography, color, spacing, elevation, icons, density and motion. Provide light/dark/system themes. Use consistent menus, dialogs, toolbars, tables, forms, split panes, tabs, empty/loading/error states and keyboard shortcuts. Prefer functional information density over decorative dashboard cards. Avoid gratuitous gradients, excessive rounding and inconsistent spacing.

Support keyboard navigation, visible focus, screen-reader semantics, reduced motion, high contrast and WCAG 2.2 AA as the target. Support desktop, tablet and mobile; test at representative viewport sizes. Provide reusable components with documented examples and visual regression tests. Every displayed control must perform its advertised action or be explicitly disabled with a reason. Never present mock data as real data. Provide an administrative console for users, groups, organizations, plugins, permissions, storage usage, health, audit and configuration.

## 11. First-party applications (required product scope)

All applications MUST be native plugins using the shared SDK, design system, identity, authorization and applicable platform services. Each requires persistent data, actual backend APIs, validated inputs, access control, search registration, useful empty/error states, documented imports/exports where applicable and automated tests. The following are required product scope, not a claim that all can be completed in one agent session.

### 11.1 Files

File/folder navigation, grid/list views, sorting, filtering, previews, drag-and-drop upload, bulk operations, downloads, trash, restore, versions, favorites, recent files, sharing and quotas. Discover viewers/editors dynamically by MIME type and declared capability. Opening a document launches the installed editor if available; otherwise provide a safe preview/download fallback. Test large files, conflicting writes, permission changes and missing editor plugins.

### 11.2 Mail

Native three-pane mail interface, multiple accounts, folders, threaded messages, search, unread/starred state, labels where supported, composition, drafts, reply/reply-all, forwarding, attachments, signatures, rules and notifications. Connect to real IMAP/SMTP services using secure transport and supported authentication. Support optional standards-based OAuth where providers permit it. Keep mail transport separate from the client; do not build a new SMTP server as a shortcut. Optional, independently deployable native Rust mail hosting in the Mail repository is a separately gated extension under PRD 0058, not a prerequisite for external-provider client workflows. Define synchronization, UID validity, deduplication, retry and offline failure behavior. Sanitize HTML, block remote tracking content by default and prevent header injection. Resolve contacts through the Contacts capability when installed; allow manual addresses otherwise. Attach files through the storage contract. Never simulate mail delivery.

### 11.3 Contacts

Personal and organization address books, contact CRUD, multiple emails/phones/addresses, names, organizations, titles, notes, photos, groups, search, duplicate detection and explicit merge. vCard import/export; define CardDAV interoperability and test it before advertising support. Publish contact capabilities for mail and calendar autocomplete. Enforce private/shared address-book permissions. Contact removal must not corrupt historical messages or events.

### 11.4 Calendar

Day/week/month/agenda views, multiple calendars, recurring events, exceptions, all-day events, timezone and DST correctness, reminders, attendees, invitation responses, availability/free-busy and sharing. iCalendar import/export and standards-based scheduling; define CalDAV support and test before advertising it. Use Contacts for attendee suggestions when available and Mail/Notifications for delivery through declared contracts. Support manual attendees and local reminders without Mail. Test recurring events across DST transitions and permission boundaries.

### 11.5 Documents

Native word processor with shared rich-text engine, formatting, styles, headings, lists, tables, images, links, page layout, headers/footers, page breaks, find/replace, undo/redo, comments, revision history, collaboration, autosave and export. Support DOCX import/export and PDF export for explicitly documented feature subsets, with round-trip fixtures and warnings for unsupported content. No third-party office application embedding. Save through the canonical file/version contract.

### 11.6 Spreadsheets

Workbook and sheet management, virtualized grid, cell/range selection, keyboard navigation, editing, formulas, relative/absolute references, formatting, sorting/filtering, frozen panes, copy/paste, fill operations, basic charts, undo/redo, collaboration and autosave. Support CSV and documented XLSX import/export subsets. Implement and test representative arithmetic, logical, text, date, aggregation and lookup formulas. Explicitly reject unsafe macros and unsupported formulas; do not silently corrupt imported workbooks.

### 11.7 Presentations

Native slide editor with slides, layouts, themes, text, shapes, images, positioning, alignment, resizing, slide ordering, speaker notes, undo/redo, presentation mode and PDF export. Implement documented PPTX import/export subsets with warnings and fixtures. Reuse the shared design and storage systems.

### 11.8 Notes and Wiki

Notes: notebooks, pages, rich text, tags, search, favorites, attachments, autosave, sharing and export. Wiki: spaces, hierarchical pages, internal links, backlinks, revision history, comments, permissions and navigation. Reuse the shared editor; no duplicated incompatible rich-text engines. Ensure broken links and deleted resources are handled gracefully.

### 11.9 Chat

Direct messages, group conversations, channels, membership, threads, reactions, mentions, unread state, message history, search, attachments and realtime delivery. Enforce membership on message history and realtime subscriptions. Support message edits/deletion under documented policy. Clearly distinguish server-side encryption from end-to-end encryption; do not claim the latter unless implemented and verified.

### 11.10 Tasks and Projects

Tasks: lists, priorities, due dates, recurrence, reminders, completion, subtasks and assignment. Projects: workspaces, boards, issues, statuses, labels, milestones, dependencies, comments, activity and list/board views. Integrate through resource references and declared capabilities, not shared internal tables. Provide useful functionality when either plugin is absent.

### 11.11 Photos

Photo/video upload through storage, thumbnails, chronological library, albums, metadata, search, favorites, sharing and background media processing. Preserve originals. Document EXIF privacy behavior and optional metadata removal for sharing. Support supported media formats and explicitly report unsupported files.

### 11.12 Forms

Form builder with typed questions, validation, required fields, ordering, preview, publication, response collection, access control, response summary and CSV export. Support optional anonymous submissions with abuse controls. Version published form schemas so historical responses remain interpretable.

### 11.13 Whiteboard

Native canvas with shapes, text, connectors, freehand drawing, selection, pan/zoom, grouping, undo/redo, realtime collaboration, persistence and image/PDF export. Provide keyboard-accessible alternatives for essential operations.

### 11.14 PDF

Native PDF viewing, page navigation, search, zoom, thumbnails, annotations, highlights, page rotation/reordering and export of supported edits. Use mature parsing/rendering libraries. Sandbox untrusted PDF handling. Do not claim arbitrary PDF text editing, secure redaction or digital signature support unless genuinely implemented and independently tested.

## 12. Deployment and operations

Docker Compose MUST provide a complete local development and single-host deployment with documented bootstrap, configuration, persistent volumes, health checks and dependency handling. Kubernetes MUST provide Helm charts with configurable images, replicas, resource requests/limits, probes, ingress, TLS, secrets references, persistence, network policies and migration jobs. Do not require privileged containers, host networking or host language runtimes. Run as non-root where feasible; use minimal pinned images and read-only filesystems where appropriate. Separate development defaults from production defaults. Provide administrator-controlled plugin deployment via both environments. No public exposure of databases, brokers or internal service ports by default.

Document hardware requirements based on measured deployment profiles, not invented capacity figures. Provide core-only and full-suite profiles. Include backups of databases, objects and configuration; document consistency, retention, encryption and restoration. Test restore into a fresh deployment. Support upgrade rehearsals and explicit migration compatibility; do not promise rollback of destructive migrations. Provide health endpoints, traces, structured logs, metrics, queue depth, latency/error monitoring and operational runbooks. No external monitoring service is required.

## 13. Engineering workflow and quality gates

Before writing implementation code, create a repository tree proposal, architecture overview, threat model, data ownership map, dependency graph, interface inventory, milestone PRDs and requirement traceability matrix. Each PRD must contain scope, non-goals, dependencies, API/data contracts, security constraints, measurable acceptance criteria and test plan. Record unresolved architectural choices as ADR proposals rather than silently selecting alternatives. Inspect existing workspace state before edits; never modify v1. Use one branch per PRD where Git is initialized, with focused commits. Do not push or create external repositories without authorization.

All build, lint, formatting, type checking, migration, test and code-generation commands MUST run through containers. Provide reproducible commands and CI configuration. Use language-appropriate unit tests, contract tests, real-service integration tests, browser end-to-end tests and visual regression tests. Test Rust/WASM components where present. Use real PostgreSQL/RabbitMQ/object storage in integration tests; mocks are limited to appropriate unit-test boundaries. Include negative authorization tests, cross-tenant tests, lifecycle failures, dependency outages, migration tests and regression cases. Pin dependencies and lockfiles; generate SBOMs and run dependency, image, secret and static security scans. Document and resolve critical/high findings or explicitly block release pending reviewed exceptions.

Do not game acceptance tests, skip failures, weaken assertions, delete tests to achieve green builds, or mark requirements complete based on screenshots alone. No TODO, placeholder, mocked API or scaffold counts as completed functionality. A feature is complete only when implementation, tests, documentation, deployment and acceptance evidence exist. Distinguish implemented, verified, blocked and not started. Do not claim to have run commands or tests that were not actually executed.

## 14. Implementation sequence

Phase 0: Architecture and contracts. Deliver the architecture artifacts, repository plan, threat model, manifest schema, capability/event conventions, design-system direction and milestone PRDs. Do not scaffold every application prematurely. Record choices requiring owner approval.

Phase 1: Runnable platform foundation. Deliver Compose and Helm foundations, identity, authorization, gateway, registry, SDKs, Shell, design-system basics, audit and deployment lifecycle. Demonstrate initial administrator creation, login, organization isolation and independent installation/disablement/removal of a template plugin without core source changes.

Phase 2: Shared infrastructure. Deliver storage, sharing, search, notifications, jobs, events and realtime foundations. Verify failure recovery, authorization, quotas, indexing and event replay. Demonstrate these through actual APIs and the Shell.

Phase 3: First application interoperability. Deliver Files, Contacts, Calendar and Mail in dependency order. Verify contact suggestions in Mail/Calendar, real email delivery against a test SMTP/IMAP environment, invitations, attachments, permission changes and graceful operation with optional plugins disabled. This is a milestone, not the final product scope.

Phase 4: Native office suite. Deliver shared document engine, spreadsheet engine, Documents, Spreadsheets and Presentations, including persisted editing, import/export compatibility fixtures and collaboration. Implement Notes and Wiki on the shared document substrate.

Phase 5: Remaining native applications. Deliver Chat, Tasks, Projects, Photos, Forms, Whiteboard and PDF according to their PRDs. Validate independent installation and cross-plugin capabilities.

Phase 6: Production hardening. Complete accessibility, browser compatibility, security review, reliability/load testing, upgrade and backup/restore tests, documentation, packaging, operational monitoring and release acceptance.

Do not advance through a dependency gate with unverified critical prerequisites. If the execution environment prevents a gate from running, report it as blocked and provide reproducible commands. Do not shrink final scope to Phase 1 or call an MVP the finished product. Persist progress in a version-controlled STATUS.md and traceability matrix so a subsequent agent session can resume without reconstructing decisions.

## 15. Mandatory platform acceptance scenarios

A. Fresh Compose installation and fresh Kubernetes installation can bootstrap an administrator and serve the Shell without external SaaS.
B. Two organizations cannot read, write, search, subscribe to or infer each other's protected resources.
C. An independently authored template plugin installs and appears in navigation without rebuilding the Shell or modifying platform code; disabling and uninstalling it removes access and registrations while retaining data unless explicitly purged.
D. A plugin with invalid manifest, incompatible SDK, missing dependency or unauthorized capability request is rejected safely. A failed upgrade is recoverable.
E. Stopping an optional plugin does not take down identity, Shell or unrelated applications. Missing optional dependencies produce useful fallback behavior.
F. A contact created in Contacts appears in authorized Mail and Calendar suggestions. An event invitation is sent through real configured delivery infrastructure. Revoking access prevents further disclosure.
G. A file uploaded to Files opens in an appropriate installed native editor; persisted changes and versions survive refresh and service restart. Sharing and revocation affect subsequent access, search and realtime channels.
H. Concurrent authorized document edits converge according to the documented collaboration model, including reconnect and persisted reload.
I. Spreadsheet formulas recalculate correctly after dependency changes; supported import/export fixtures round-trip without undocumented loss.
J. Backup and restore into a fresh instance preserves users, permissions, plugin data and stored files; validate restoration rather than merely creating backup archives.
K. Browser tests demonstrate functional UI controls, keyboard navigation, responsive layouts, themes and meaningful error states.
L. Security tests verify deny-by-default authorization, tenant isolation, service token validation, SSRF protections, event authorization, plugin lifecycle permissions and secret redaction.

## 16. Immediate execution instructions

Treat this entire document as the authoritative product specification. Save a copy in the new workspace. Begin with Phase 0, producing concrete artifacts rather than a conversational summary. Record any conflicts, assumptions and limitations explicitly. Establish the requirement matrix and implementation gates before starting Phase 1. Use original FuzzyPeanut branding and a coherent visual system. Do not access or reuse proprietary source or assets. Do not modify the previous FuzzyPeanut implementation. Do not substitute a static mockup or another complete application for the required platform. Continue only within actual available execution capabilities; persist work and accurately report the current state, verification evidence, blockers and next dependency-ordered task. Never claim the entire product is complete unless all applicable requirements and gates have been independently verified.

## 17. Owner amendments on infrastructure providers

[ADR 002 identity provider contract](docs/identity-providers.md) and [ADR 009 infrastructure provider baseline](docs/infrastructure-providers.md) are binding owner amendments. They supersede the single-primary-provider assumption and extend plugin categories and contracts to infrastructure providers. Use a self-contained default distribution and service-owned PostgreSQL databases. Optional provider alternatives must demonstrate equivalent contract semantics, controlled activation and portable canonical identities. All unaffected technology, security and product scope requirements continue to apply.

## 18. Optional AI and data sovereignty

> **Provisional amendment, on a branch, not yet approved by the owner:** "independently deployable fp_ai" means an installable plugin that offers `fp.ai.text-generation` ([PRD 0103](prds/Todo/0103-ai-capability.md), [amendment of ADR 011](docs/ai-adr.md#amendment-for-prd-0103-provisional)). The other sentences stay as they are.

[ADR 011](docs/ai-adr.md), the [preliminary AI contract](contracts/ai/v1.md) and [AI PRDs](prds/Todo/0060-ai-roadmap.md) establish the binding owner direction. Provide optional, independently deployable fp_ai with Bring Your Own AI, local-first conformance, provider-neutral SDKs and contextual application contributions. Keep ordinary workloads and local data independent of inference and external telemetry. Enforce least-context authorization, explicit outbound policy, credential isolation, conservative budget controls and confirmed tool operations within the platform boundary.

## 19. Product delivery, ecosystems and installation

ADRs [012](docs/rust-core-adr.md), [013](docs/developer-ecosystem-adr.md) and [014](docs/install-experience-adr.md) establish Rust-first core, a language-independent developer ecosystem and verifiable installation. The public contracts are independent of language and optional frameworks. The official installation experience produces one command from an open blueprint and preserves a separately verifiable inspectable and offline path. Preserve Compose and Helm, existing provider abstractions, isolation, data ownership and the full native suite. Household hardware targets drive measured efficiency without arbitrary release guarantees. See the [delivery tracks](docs/roadmap.md) and [gates](docs/prd-dependencies.md).

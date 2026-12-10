# Milestone PRDs (draft)

These are planning baselines. Each milestone must be refined into independently reviewable component PRDs, API schemas and fixtures before implementation. Evidence and open choices must be linked from the traceability matrix. Scope is cumulative and the full specification remains binding.

## Phase 0 — architecture and contracts
- Scope: repository boundaries, data ownership, threat model, capability and event conventions, schema, visual direction, PRDs and traceability.
- Non-goals: claim working services or select unreviewed identity/crypto.
- Dependencies: authoritative specification and execution constraints.
- Contracts/data: versioned manifest and event/API conventions; structural fixtures and endpoint bindings, with runtime semantic enforcement assigned to consuming PRDs.
- Security: default deny, tenant separation, explicit trust boundaries and image verification.
- Acceptance: reviewed complete mapping, validated schema with positive/negative fixtures, documented decisions and approved PRDs. Test plan: containerized JSON Schema validation, peer review and specification cross-check. See PRD 0000 for evidence and review status.

## Phase 1 — runnable foundation

0001 bootstrap and deployment → 0002 identity, authorization and audit → 0003 registry, routing and lifecycle → 0004 shell, design and SDKs → 0005 native conformance plugin and Phase 1 verification. See the numbered PRDs for entry gates, contracts and evidence. Phase 1 authorization and the owning ADR approvals apply.

- [0001 Deployment bootstrap](Done/0001-deployment-bootstrap.md)
- [0002 Identity, authorization and audit](Done/0002-identity-authorization-audit.md)
- [0003 Registry, routing and lifecycle](Done/0003-registry-routing-lifecycle.md)
- [0004 Shell, design and SDKs](Done/0004-shell-design-sdks.md)
- [0005 Conformance plugin and gate](Todo/0005-conformance-plugin.md)

## Phase 2 — shared infrastructure
- Scope: canonical storage/sharing, events, search, notifications, jobs and realtime.
- Non-goals: full office or application suite.
- Dependencies: verified Phase 1 and per-service contracts.
- Contracts/data: versioned resource references, storage and search APIs, event outbox, job and subscription APIs; each service owns data.
- Security: per-resource access, scoped broker credentials, signed URL bounds, fail-closed search and tenant-scoped realtime.
- Acceptance: actual APIs enforce quotas/revocation, recover from outages and replay events safely. Test plan: real PostgreSQL, RabbitMQ, Redis and object storage; cross-tenant, replay, failure and load fixtures.

## Phase 3 — interoperable applications
- Scope: Files, Contacts, Calendar and Mail as native independent plugins, including real IMAP/SMTP and standards-based exchange.
- Non-goals: building mail transport or depending on other plugins' internal tables.
- Dependencies: verified Phase 2; optional capabilities must degrade gracefully.
- Contracts/data: plugin-owned schemas, contacts autocomplete, storage references, calendar invitations and mail delivery APIs.
- Security: per-resource permissions, HTML sanitization, remote image blocking, header injection prevention and secure transports.
- Acceptance: authorized contact suggestions, real test mail and invitations, attachments, permissions and optional-plugin fallback. Test plan: real IMAP/SMTP, interop, DST, revoked-access and tenant tests (F–G).

## Phase 4 — native office
- Scope: shared document and spreadsheet engines, Documents, Spreadsheets, Presentations, Notes and Wiki, documented import/export subsets and collaboration.
- Non-goals: unverified full Office compatibility, arbitrary formula code or third-party application embedding.
- Dependencies: verified Phase 2 storage/realtime and approved collaboration model.
- Contracts/data: versioned structured models, operations, file/version and collaboration contracts; explicit loss warnings.
- Security: authorized editing, safe parsers, no arbitrary formula evaluation and accessible controls.
- Acceptance: persisted collaborative edits converge after reconnect; formulas recalculate; documented format fixtures round-trip. Test plan: concurrency, restart, circular-reference, accessibility and format regression fixtures (G–I).

## Phase 5 — remaining native applications
- Scope: Chat, Tasks, Projects, Photos, Forms, Whiteboard and PDF as specified.
- Non-goals: unverified end-to-end encryption, arbitrary PDF editing or unsupported media claims.
- Dependencies: verified shared services and declared optional capabilities.
- Contracts/data: application-owned resources and APIs, broker events and shared storage references.
- Security: membership checks, safe media/PDF parsing, anonymous form abuse controls and privacy-aware metadata.
- Acceptance: each installs independently, persists data, enforces permissions and meets its specification; missing optional plugins have useful behavior. Test plan: component and cross-tenant integration, browser, import/export and failure tests.

## Phase 6 — production hardening
- Scope: accessibility, browser compatibility, security review, reliability, upgrades, backups/restores, operations, packaging and release.
- Non-goals: release based solely on screenshots or waived failures.
- Dependencies: prior gates and complete acceptance evidence.
- Contracts/data: migration compatibility, backup consistency, retention, monitoring and recovery runbooks.
- Security: scans and independent review; block critical/high findings unless reviewed exceptions are recorded.
- Acceptance: all applicable scenarios A–L pass; fresh restore preserves users, permissions, plugin data and objects. Test plan: restore rehearsal, upgrade, load, failure, security and accessible browser tests with recorded evidence.

## Additional provider PRDs

Sequence additional identity presets and SAML/access gateway adapters after PRD 0002 conformance, registry admission after 0003, then reviewed shared, delivery, media, scanning and recovery providers after their bundled capability defaults. See the [ADR 009 roadmap](../docs/infrastructure-providers.md#roadmap) for dependencies and candidates.

[Follow-on provider PRDs](Todo/0028-provider-roadmap.md) define the candidate tracks and their acceptance gates.

[AI implementation PRDs](Todo/0029-ai-roadmap.md) sequence optional fp_ai, local inference, provider and UI qualification, contextual apps, retrieval, tools, assistant and MCP under ADR 011.

## High priority: complete-suite installation

[Reproducible installation of the complete native suite](Todo/0007-installation-complete-suite.md) automates infrastructure, databases, signed packaging, activation and administrator enrollment for all seven first-party applications with one command. It is the first slice of ADR 014.

[Self-hosted, domain-based mail infrastructure](Todo/0026-integrated-mail-hosting.md) is a first-party deployment objective. It is optional and works alongside external mail providers.

## Component repositories

[Application and provider components in their own repositories](Todo/0030-component-repositories.md) moves Mail, Calendar, Contacts, Documents, Files, Spreadsheets, Presentations and the native credential provider into separate repositories created from the plugin templates, consuming published SDKs. Draft, owner-directed.

[One-click installation from configured sources](Todo/0031-installation-from-sources.md) lets an administrator install, upgrade and remove plugins from the Shell using signed source indexes, such as the fuzzypeanut.org app store, with no shell command. Moved applications install this way. Draft, owner-directed.

## Charter follow-ons

See the [foundation dependency graph](../docs/prd-dependencies.md), [direct Rust qualification](Done/rust-qualification.md), [developer/install/distribution scopes](Todo/0022-ecosystem-follow-ons.md), and [licensing evaluation](Done/ecosystem-licensing.md). These scoped reviews do not gate unrelated core-product delivery.

## Controlled-development follow-ups from PRD 0004

[Approved integration gate and transfer map](Done/0004-shell-design-sdks.md#controlled-development-integration)

- [Universal native enrollment completion](Todo/0008-native-enrollment-completion.md)
- [OIDC profile and binding administration](Todo/0019-oidc-profile-and-binding-administration.md)
- [Organization and audit administration](Done/0018-organization-and-audit-administration.md) (done; scope set by owner decisions)
- [Capability provider administration](Todo/0023-capability-provider-administration.md)
- [SDK contract completion](Done/0021-sdk-contract-completion.md) (done; publication awaits owner authorization)
- [Foundation release qualification](Todo/0009-foundation-release-qualification.md)

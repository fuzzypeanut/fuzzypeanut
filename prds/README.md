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
- [0005 Conformance plugin and gate](Done/0005-conformance-plugin.md)

## Phase 2 — shared infrastructure
- Scope: canonical storage/sharing, events, search, notifications, jobs and realtime.
- Non-goals: full office or application suite.
- Dependencies: verified Phase 1 and per-service contracts.
- Contracts/data: versioned resource references, storage and search APIs, event outbox, job and subscription APIs; each service owns data.
- Security: per-resource access, scoped broker credentials, signed URL bounds, fail-closed search and tenant-scoped realtime.
- Acceptance: actual APIs enforce quotas/revocation, recover from outages and replay events safely. Test plan: real PostgreSQL, RabbitMQ, Redis and object storage; cross-tenant, replay, failure and load fixtures.

## Phase 3 — interoperable applications
- Scope: Files, Contacts, Calendar and Mail as native independent plugins, including real IMAP/SMTP and standards-based exchange.
- Non-goals: building mail transport as a prerequisite or shortcut for the client, or depending on other plugins' internal tables. Optional native mail hosting is separately gated under 0058.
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

## Conventions

- **Where PRDs live** (since 2026-12-22). A PRD for an application that has its own repository lives there: [Mail](https://github.com/fuzzypeanut/mail/blob/main/prds/README.md), [Files](https://github.com/fuzzypeanut/files/blob/main/prds/README.md), [Contacts](https://github.com/fuzzypeanut/contacts/blob/main/prds/README.md) and [Calendar](https://github.com/fuzzypeanut/calendar/blob/main/prds/README.md). PRDs for the platform, for several applications, and for Documents, Spreadsheets and Presentations stay here; the Office PRDs move when those applications do ([0052](Todo/0052-component-repositories.md)).
- This index covers every repository. Numbers are shared, and the next free one is taken here.
- `Todo/` holds open PRDs, numbered in execution order. `Done/` holds closed PRDs, which keep their numbers.
- **Definition of done** (owner, 2026-12-13): a PRD moves to `Done/` once its implementation is complete and its CI verification passes. Production release gates belong to [0061](Todo/0061-foundation-release-qualification.md). Manual owner gates are on the [owner checklist](../docs/owner-checklist.md) and do not keep a PRD open.
- An application PRD has one PRD per increment. The first keeps the original number and the shared context; later done increments are `<number>-<increment>`, and open ones have their own number in `Todo/`.
- Evidence directories and verification files keep the numbers they were written with, such as `docs/evidence/prd-0005`. The table below maps old numbers.

## Execution order

1. [0040 Official container distribution](Todo/0040-official-container-distribution.md), next (owner decision 2026-12-13).
2. [0041 External identity provider](Done/0041-external-identity-provider.md) (done).
3. [0042 Cross-app contextual actions](Todo/0042-cross-app-contextual-actions.md).
4. Application increments: [0043 Office editors require Files](Todo/0043-office-editors-require-files.md) (needs 0042), Mail [0044](https://github.com/fuzzypeanut/mail/blob/main/prds/Done/0044-mail-organize-and-find.md) (done), [0045](https://github.com/fuzzypeanut/mail/blob/main/prds/Done/0045-mail-daily-productivity.md) (done) and [0046](https://github.com/fuzzypeanut/mail/blob/main/prds/Done/0046-mail-automation-and-collaboration.md) (done), Files [0047](https://github.com/fuzzypeanut/files/blob/main/prds/Done/0047-files-storage-and-administration.md) (done) and [0048](https://github.com/fuzzypeanut/files/blob/main/prds/Done/0048-files-interoperability.md) (done), [0049 Documents Office fidelity](Todo/0049-documents-office-fidelity.md) and [0050 Spreadsheets Office fidelity](Todo/0050-spreadsheets-office-fidelity.md). Mail's increments only lack verification, so they come first among the apps; 0049 and 0050 need the owner to lift the Office feature freeze.
5. Mail delivery fixes (proposed 2026-12-22, numbered after 0061 to keep existing numbers): [0062 Sent-copy reconciliation](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0062-mail-sent-copy-reconciliation.md), [0063 Retry keeps draft edits](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0063-mail-retry-preserves-drafts.md), [0064 Send authority](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0064-mail-send-authority.md) and [0065 Delivery isolation](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0065-mail-delivery-isolation.md), in that order and before Mail's first signed release ([0052](Todo/0052-component-repositories.md) R-5). They change the same worker, so implement them one at a time. Until 0052 R-7, each lands both in `components/mail` and in the [mail repository](https://github.com/fuzzypeanut/mail), with a regression test in each.
6. Settings levels (proposed 2026-12-22): [0066 Server, organization and personal settings](Todo/0066-settings-levels.md) first, then [Mail 0067](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0067-mail-settings-and-blocked-senders.md), then [Files 0068](https://github.com/fuzzypeanut/files/blob/main/prds/Todo/0068-files-settings-levels.md), [Contacts 0069](https://github.com/fuzzypeanut/contacts/blob/main/prds/Todo/0069-contacts-settings-levels.md), [Calendar 0070](https://github.com/fuzzypeanut/calendar/blob/main/prds/Todo/0070-calendar-settings-levels.md) and [Office 0071](Todo/0071-office-settings-levels.md) in any order. Its place relative to 0040 and 0042 is the owner's decision.
7. The rest, in dependency order:
   - [0051 Complete-suite installation](Todo/0051-installation-complete-suite.md) closes once 0040 publishes the packages it verifies.
   - [0052 Component repositories](Todo/0052-component-repositories.md) needs 0040's release scheme and 0031's install path.
   - [0053 Developer, installation and distribution scopes](Todo/0053-ecosystem-follow-ons.md): INST-01 replaces the installer's hardcoded application list with a selection resolved from manifests, after 0043 has inverted the editors' edges.
   - [0054 Capability provider administration](Todo/0054-capability-provider-administration.md), then the provider and migration follow-ups that reuse it: [0055 Contacts migration](https://github.com/fuzzypeanut/contacts/blob/main/prds/Todo/0055-contacts-provider-migration.md), [0056 Calendar migration](https://github.com/fuzzypeanut/calendar/blob/main/prds/Todo/0056-calendar-provider-migration.md), [0057 Calendar resource booking](https://github.com/fuzzypeanut/calendar/blob/main/prds/Todo/0057-calendar-resource-booking.md).
   - [0058 Self-hosted mail](Todo/0058-integrated-mail-hosting.md): owner-approved 2026-12-22 native Rust hosting direction (implementation PRDs remain proposed; [compatibility dispositions](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0072-mail-baseline-and-parity-contract.md#owner-compatibility-decision-register) confirmed 2026-12-22, with some questions open); after Mail repository transition (0052 R-7), Mail delivery fixes 0062–0065 and settings prerequisites 0066–0067. Keep existing external-client workflows and production-security gates. Complete 0072 and its open questions first; follow the Mail stage dependency graph, including 0077-A after 0074 and before 0075, then 0077-B after 0076. The 0075-I ingress gate unblocks downstream PRDs; full 0075 closure follows the downstream integration dependencies. Public exposure only after qualification. The full matrix and PRDs live in Mail, not in the platform repository.
   - [0072 Native Mail: Baseline and parity contract](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0072-mail-baseline-and-parity-contract.md)
   - [0073 Native Mail: Hosting lifecycle and domain provisioning](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0073-mail-hosting-lifecycle-and-domain-provisioning.md)
   - [0074 Native Mail: Authentication and channel security](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0074-mail-authentication-and-channel-security.md)
   - [0075 Native Mail: SMTP ingress and anti-relay safeguards](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0075-mail-smtp-ingress-and-anti-relay-safeguards.md)
   - [0076 Native Mail: Address rewriting, maps and routing](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0076-mail-address-rewriting-maps-and-routing.md)
   - [0077 Native Mail: Durable outbound delivery and queue engine](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0077-mail-durable-outbound-delivery-and-queue-engine.md)
   - [0078 Native Mail: MTA transports and extension interfaces](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0078-mail-mta-transports-and-extension-interfaces.md)
   - [0079 Native Mail: Native mailbox storage and delivery](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0079-mail-native-mailbox-storage-and-delivery.md)
   - [0080 Native Mail: IMAP server and extensions](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0080-mail-imap-server-and-extensions.md)
   - [0081 Native Mail: POP3, submission relay and protocol proxying](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0081-mail-pop3-submission-relay-and-protocol-proxying.md)
   - [0082 Native Mail: Sharing, quotas, retention and policy](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0082-mail-sharing-quotas-retention-and-policy.md)
   - [0083 Native Mail: Search, indexing and repair](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0083-mail-search-indexing-and-repair.md)
   - [0084 Native Mail: Spam analysis core and policy](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0084-mail-spam-analysis-core-and-policy.md)
   - [0085 Native Mail: Sieve and native mail automation](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0085-mail-sieve-and-native-mail-automation.md)
   - [0086 Native Mail: Mail authentication, signing and reports](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0086-mail-mail-authentication-signing-and-reports.md)
   - [0087 Native Mail: Reputation, greylisting and abuse controls](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0087-mail-reputation-greylisting-and-abuse-controls.md)
   - [0088 Native Mail: Statistical learning and fuzzy scanning](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0088-mail-statistical-learning-and-fuzzy-scanning.md)
   - [0089 Native Mail: External integrations and extensibility](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0089-mail-external-integrations-and-extensibility.md)
   - [0090 Native Mail: Administrative tooling and diagnosis](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0090-mail-administrative-tooling-and-diagnosis.md)
   - [0091 Native Mail: Migration, recovery and format compatibility](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0091-mail-migration-recovery-and-format-compatibility.md)
   - [0092 Native Mail: Production qualification and parity closure](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0092-mail-production-qualification-and-parity-closure.md)
   - [0059 Provider roadmap](Todo/0059-provider-roadmap.md) and [0060 AI roadmap](Todo/0060-ai-roadmap.md), Track D after the core product.
   - [0061 Foundation release qualification](Todo/0061-foundation-release-qualification.md) last: it collects every production gate.

## Renumbering (2026-12-13)

| Old | New |
| --- | --- |
| 0005 | Done: 0005, 0005-2, 0005-3 |
| 0006, 0008, 0019, 0020, 0031 | Done, same number |
| 0007 | 0051 |
| 0009 | 0061 |
| 0010 | 0040 |
| 0011 | Done: 0011 (increment 1), 0044 (increment 2), 0045 (increment 3), 0046 (increment 4) |
| 0012 | Done: 0012, 0012-2, 0012-3, 0012-4 |
| 0013 | Done: 0013, 0013-2, 0013-3, 0047 (follow-ups), 0048 (increment 4) |
| 0014 | Done: 0014, 0014-2, 0014-3, 0014-4. Todo: 0049 |
| 0015 | Done: 0015, 0015-2, 0015-3. Todo: 0050 |
| 0016 | Done: 0016, 0016-2, 0016-3, 0016-4 |
| 0014 to 0016 "requires Files" amendments | 0043 |
| 0022, 0023, 0024, 0025 | 0053, 0054, 0055, 0056 |
| 0026, 0027 | 0058, 0057 |
| 0028, 0029, 0030 | 0059, 0060, 0052 |
| 0032, 0033 | 0042, 0041 |

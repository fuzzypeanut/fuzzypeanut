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

- **Where PRDs live** (since 2026-12-22). A PRD for an application that has its own repository lives there: [Mail](https://github.com/fuzzypeanut/mail/blob/main/prds/README.md), [Files](https://github.com/fuzzypeanut/files/blob/main/prds/README.md), [Contacts](https://github.com/fuzzypeanut/contacts/blob/main/prds/README.md) and [Calendar](https://github.com/fuzzypeanut/calendar/blob/main/prds/README.md). [Documents](https://github.com/fuzzypeanut/documents/tree/main/prds), [Spreadsheets](https://github.com/fuzzypeanut/spreadsheets/tree/main/prds) and [Presentations](https://github.com/fuzzypeanut/presentations/tree/main/prds) hold theirs since 2026-12-27 ([0052](Todo/0052-component-repositories.md)). PRDs for the platform and for several applications stay here.
- This index covers every repository. Numbers are shared, and the next free one is taken here.
- `Todo/` holds open PRDs and `Done/` holds closed ones. PRDs keep their numbers. The [execution order](#execution-order) below decides what comes next, not the number.
- **Definition of done** (owner, 2026-12-13): a PRD moves to `Done/` once its implementation is complete and its CI verification passes. Production release gates belong to [0061](Todo/0061-foundation-release-qualification.md). Manual owner gates are on the [owner checklist](../docs/owner-checklist.md) and do not keep a PRD open.
- An application PRD has one PRD per increment. The first keeps the original number and the shared context; later done increments are `<number>-<increment>`, and open ones have their own number in `Todo/`.
- Evidence directories and verification files keep the numbers they were written with, such as `docs/evidence/prd-0005`. The table below maps old numbers.

## Execution order

This list decides the order of work. Numbers don't: they are identifiers, and stay the same when priorities change. Finished PRDs are not listed. Reordered 2026-12-22.

### A. Already started

All three wait for official publication under 0040, which needs the owner. Independent work in section B may proceed in its owning repositories.

1. [0040](Todo/0040-official-container-distribution.md) Official container distribution. Real publication waits for the [owner actions](Todo/0040-official-container-distribution.md#owner-actions-manual).
2. [0051](Todo/0051-installation-complete-suite.md) Complete-suite installation. Closes once 0040 publishes the packages it verifies.
3. [0052](Todo/0052-component-repositories.md) Component repositories. Closes with official signed releases (R-5) and installation from the official source (R-6), once 0040 publishes.

### B. Next, in this order

Nothing is left here. [0066](Done/0066-settings-levels.md) Server, organization and personal settings and Mail's [0067](https://github.com/fuzzypeanut/mail/blob/main/prds/Done/0067-mail-settings-and-blocked-senders.md) are done.

All extracted application changes and application-specific regression tests land only in their authoritative standalone repository. The former internal copies are removed (0052 R-7). Platform integration tests consume installed standalone artifacts; compatibility bugs receive regression tests in the repositories whose contracts are involved, not duplicate implementations.

### C. Settings in the other applications

[0069](https://github.com/fuzzypeanut/contacts/blob/main/prds/Done/0069-contacts-settings-levels.md) Contacts, [0068](https://github.com/fuzzypeanut/files/blob/main/prds/Done/0068-files-settings-levels.md) Files and [0071](Done/0071-office-settings-levels.md) Office are done. Every first-party application now declares its settings, and the Registry refuses a new package that does not (0066 S-2).

### D. Release qualification

[0061](Todo/0061-foundation-release-qualification.md) Foundation release qualification collects the production gates for the suite. It does not wait for the optional work in sections E and F. Nothing is exposed publicly before it passes.

[0095](Todo/0095-stable-releases.md) Stable releases brings version 1.0 and the stable channel. The owner confirmed its decisions S-1 to S-9 on 2026-12-28. Before 1.0.0, sections A and B and the settings PRDs 0069 and 0071 of section C must be finished (S-7). Its first piece belongs before the first publication under 0040. The 1.0.0 release itself waits for the 0061 gates and the owner's production approval.

[0098](Done/0098-background-access.md) Background work follows a member's current access, which had to be finished before 1.0.0, is done.

### E. Mail hosting (optional)

Not in 1.0.0, which ships with hosting switched off. It comes as soon as possible after 1.0.0 (owner, 2026-12-29).

[0058](Todo/0058-integrated-mail-hosting.md) Self-hosted mail is the charter. Inventory and planning may proceed; native hosting implementation starts after Mail's 0052 R-7 and applicable 0062–0067 prerequisites, exclusively in the Mail repository, and [0072](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0072-mail-baseline-and-parity-contract.md) must be complete, including its open owner questions, before 0073. The [compatibility dispositions](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0072-mail-baseline-and-parity-contract.md#owner-compatibility-decision-register) are confirmed.

[0093](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0093-mail-hosting-engines.md) Two hosting engines behind one interface comes first: Engine A, on the three pinned programs. The list below is the Engine B roadmap.

1. [0072](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0072-mail-baseline-and-parity-contract.md) Baseline and parity contract
2. [0073](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0073-mail-hosting-lifecycle-and-domain-provisioning.md) Hosting lifecycle and domain provisioning
3. [0074](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0074-mail-authentication-and-channel-security.md) Authentication and channel security
4. [0077 stage A](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0077-mail-durable-outbound-delivery-and-queue-engine.md) Durable outbound delivery and queue engine
5. [0075 stage I](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0075-mail-smtp-ingress-and-anti-relay-safeguards.md) SMTP ingress and anti-relay safeguards
6. [0076](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0076-mail-address-rewriting-maps-and-routing.md) Address rewriting, maps and routing
7. [0077 stage B](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0077-mail-durable-outbound-delivery-and-queue-engine.md) Durable outbound delivery and queue engine
8. [0078](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0078-mail-mta-transports-and-extension-interfaces.md) MTA transports and extension interfaces
9. [0079](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0079-mail-native-mailbox-storage-and-delivery.md) Native mailbox storage and delivery
10. [0080](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0080-mail-imap-server-and-extensions.md) IMAP server and extensions
11. [0081](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0081-mail-pop3-submission-relay-and-protocol-proxying.md) POP3, submission relay and protocol proxying
12. [0082](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0082-mail-sharing-quotas-retention-and-policy.md) Sharing, quotas, retention and policy
13. [0083](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0083-mail-search-indexing-and-repair.md) Search, indexing and repair
14. [0084](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0084-mail-spam-analysis-core-and-policy.md) Spam analysis core and policy
15. [0085](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0085-mail-sieve-and-native-mail-automation.md) Sieve and native mail automation
16. [0086](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0086-mail-mail-authentication-signing-and-reports.md) Mail authentication, signing and reports
17. [0087](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0087-mail-reputation-greylisting-and-abuse-controls.md) Reputation, greylisting and abuse controls
18. [0075 completion](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0075-mail-smtp-ingress-and-anti-relay-safeguards.md) SMTP ingress and anti-relay safeguards
19. [0088](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0088-mail-statistical-learning-and-fuzzy-scanning.md) Statistical learning and fuzzy scanning
20. [0089](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0089-mail-external-integrations-and-extensibility.md) External integrations and extensibility
21. [0090](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0090-mail-administrative-tooling-and-diagnosis.md) Administrative tooling and diagnosis
22. [0091](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0091-mail-migration-recovery-and-format-compatibility.md) Migration, recovery and format compatibility
23. [0092](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0092-mail-production-qualification-and-parity-closure.md) Production qualification and parity closure

This follows the stage graph in Mail's [parity matrix](https://github.com/fuzzypeanut/mail/blob/main/prds/mail-native-parity-matrix.md#prd-roadmap), which has the exact dependencies. Some steps can run in parallel. The public test in 0092 needs 0061 first.

### F. Later

1. [0060](Todo/0060-ai-roadmap.md) AI roadmap. [0103](Todo/0103-ai-capability.md) carries it out, including AI-08, which holds the shared AI interaction that was P-11 of 0054.
2. [0055](https://github.com/fuzzypeanut/contacts/blob/main/prds/Todo/0055-contacts-provider-migration.md) Contacts migration. It reuses [0054](Done/0054-capability-provider-administration.md).
3. [0059](Todo/0059-provider-roadmap.md) Provider roadmap
4. [0096](Todo/0096-developer-cli.md) Plugin developer command line, split out of 0053 (DX-01). Its offline first slice depends on nothing.
5. [0053](Todo/0053-ecosystem-follow-ons.md) The other developer, installation and distribution scopes, INST-01 first (needs 0043). They wait until after 1.0.0 (0095 S-7).
6. [0102](Todo/0102-plugin-permissions.md) Permissions come from the installed plugins. Proposed. It depends on nothing, and proposes one small repair before 1.0.0.
7. [0100](Todo/0100-application-services.md) Plugins provide to other plugins through one registry. Proposed, for after 1.0.0. Three small points in it concern 1.0.0. Needs 0098.
8. [0099](Todo/0099-mail-plugin-routing.md) Mail as the application messaging gateway: an administrator routes an address to an installed application, and applications send through Mail. Proposed, for after 1.0.0. The first use of 0100, which it needs, with 0098. Its Engine B part is on hold.
9. [0101](Todo/0101-insert-content.md) Insert content from another application, first Spreadsheets into Documents, Presentations and Mail. Proposed, for after 1.0.0. Its clipboard step needs nothing; the rest needs 0100.
10. [0103](Todo/0103-ai-capability.md) AI as a capability that a plugin provides: a company model, and members' own models if the administrator approves. In progress on branches together with 0099 to 0102 (owner, 2026-12-30), merged after 1.0.0.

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
| 0014 | Done: 0014, 0014-2, 0014-3, 0014-4, 0049 |
| 0015 | Done: 0015, 0015-2, 0015-3, 0050 |
| 0016 | Done: 0016, 0016-2, 0016-3, 0016-4 |
| 0014 to 0016 "requires Files" amendments | Done: 0043 |
| 0022, 0023, 0024, 0025 | 0053, 0054, 0055, 0056 |
| 0026, 0027 | 0058, 0057 |
| 0028, 0029, 0030 | 0059, 0060, 0052 |
| 0032, 0033 | 0042, 0041 |

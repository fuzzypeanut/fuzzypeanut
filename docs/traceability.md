# Requirements and gates

States: not started (NS), implemented (I), verified (V), blocked (B). A document or proposal is not a working feature. Each row requires linked acceptance evidence before V.

| Specification | Deliverable / acceptance evidence | State |
|---|---|---|
| 1–5 architecture, stack, independent boundaries | Reviewed architecture, per-component builds, API/DB boundaries | NS (review baseline authored) |
| 6 manifest, lifecycle, isolation, SDK | Schema validation, independent plugin installation, negative and recovery tests; scenarios C–E | NS (Phase 0 structural checks verified) |
| 7 identity and security | Approved identity ADR; authentication, authorization, isolation and threat tests; B, L | NS (ADR 002 runtime qualification pending) |
| 8 gateway and events | API contracts, real broker integration, outbox, replay and authorization tests | NS |
| 9 storage/search/notifications/jobs/realtime/editors | Integration and permission tests, real services, collaboration and formula tests; G–I | NS |
| 10 shell/design system | Functional responsive accessible shell; browser and visual tests; K | Partial, live Compose workspace navigation and deep links, K3s administrative group creation and removal, and verified Compose and Restricted K3s Gateway optional contribution withdrawal and shared three-language SDK HTTPS transport and capability decisions. The native membership write covers existing organization members in groups without permission rules. Organization profile edits and canonical account details use service-owned APIs. The signed controller-deployed browser fixture passed on Compose and K3s. Remaining native administration and manual accessibility are open. [PRD 0004](verification-prd-0004.md) |
| 11.1–11.4 Files, Mail, Contacts, Calendar | Native plugins, integration and real delivery; F–G | NS |
| 11.5–11.8 office, notes, wiki | Native editing, formats, collaboration; G–I | NS |
| 11.9–11.14 remaining plugins | Independent native plugins and application-specific acceptance tests | NS |
| 12 deployment/operations | Fresh Compose and Helm, bootstrap, upgrade and restore; A, J | NS |
| 13 workflow/quality | Containerized checks, CI, locks, SBOM and security scans; published evidence | NS (Phase 0 tooling verified) |
| 14–16 sequencing and acceptance | PRDs, reviewed gates, A–L verification, persisted status | NS (Phase 0 review package prepared) |

A–L remain not started. Phase 0 exit requires a reviewed complete traceability mapping, validated manifest and example, owner acceptance of necessary architectural directions, and milestone PRDs. Phase 1 exit requires actual Compose and Helm bootstrap, isolation, plugin lifecycle and tests. Subsequent phases require their PRD criteria; Phase 6 cannot release without all applicable scenarios, security findings disposition, and restore evidence. No gate is passed by a document or screenshot alone.

| Product scenario | First evidence owner | Later gate |
|---|---|---|
| A | 0001, 0002, 0005 — real bootstrap on Compose and Kubernetes | Phase 6 production deployment |
| B | 0002, 0005 — tenant separation for platform and plugin APIs | Phase 2 search/realtime, Phase 6 full coverage |
| C | 0003–0005 — independent lifecycle, navigation and retained data | Phase 2 search/subscription cleanup |
| D | 0003, 0005 — admission denials and upgrade recovery | Phase 6 production upgrade rehearsal |
| E | 0003–0005 — optional dependency and component outage | Phase 3–5 app interoperability |
| F | Phase 3 — real Mail, Contacts and Calendar | Phase 6 end-to-end |
| G | Phases 2–4 — Files, versions, editor persistence and sharing | Phase 6 end-to-end |
| H | Phase 4 — convergence, reconnect and reload | Phase 6 end-to-end |
| I | Phase 4 — formulas and format round-trips | Phase 6 end-to-end |
| J | Phase 6 — fresh restore of all canonical stores | Phase 6 release |
| K | 0004–0005 — shell accessibility and functional controls | Phase 6 across native apps |
| L | 0001–0005 — identity, lifecycle and workload controls | Phase 2–6 egress, events, shared services and release security |

Phase 0 document and structural checks are recorded in the [PRD 0000 acceptance matrix](../prds/Done/0000-platform-architecture.md).

Owner approval closes the architectural direction gate. Qualification evidence remains with 0002 for supported identity flows, 0003 for manual/automated reconciliation and trust enforcement, 0004 for compatibility and generated-client conformance, and Phase 2 for loaded and degraded revocation tests on shared-service paths. See [owner conditions](decisions.md#owner-conditions).

ADR 002 owner amendment supersedes the earlier Keycloak-first recommendation. [Identity conformance](identity-providers.md#acceptance-for-prd-0002) covers offline fp_auth, external OIDC, stable identifiers, migration, linking, coexistence, organization policy and adverse assertions. 0004 owns capability-aware administration and SDK isolation from external credentials. 0005 proves local authentication and optional external authentication access the same authorized plugin resource.

ADR 009 owns provider portability, default self-contained deployment and explicit provider admission. 0001 defines the operator trust root. 0003 verifies incompatible and privilege-escalating declarations are rejected. 0004 verifies provider-neutral SDKs and administration. Phase 2 onward verifies default and alternate provider semantics, explicit failover and canonical data preservation.

ADR 011 acceptance criteria 1–24 are mapped in the [AI PRD sequence](../prds/Todo/0060-ai-roadmap.md). PRD 0001 owns architecture and structural checks only. 0002–0005 prepare identity/policy, provider admission, SDK/UI contribution and absent-capability conformance respectively. AI-01 onward owns runtime inference, privacy, model policy, accounting and provider conformance. Product release still requires applicable end-to-end evidence.

## Application and provider repositories

[PRD 0052](../prds/Todo/0052-component-repositories.md) tracks extraction and qualification. Each repository owns its implementation, releases and application-specific requirements. The platform owns shared contracts and the [suite pins](../compat/suite.json).

| Responsibility | Repository |
| --- | --- |
| Mail delivery, access and hosting | [Mail](https://github.com/fuzzypeanut/mail) |
| Storage, sharing and retention | [Files](https://github.com/fuzzypeanut/files) |
| Address books and contacts | [Contacts](https://github.com/fuzzypeanut/contacts) |
| Calendars and scheduling | [Calendar](https://github.com/fuzzypeanut/calendar) |
| Document editing | [Documents](https://github.com/fuzzypeanut/documents) |
| Workbook editing | [Spreadsheets](https://github.com/fuzzypeanut/spreadsheets) |
| Slide editing | [Presentations](https://github.com/fuzzypeanut/presentations) |
| Native credentials | [fp-auth](https://github.com/fuzzypeanut/fp-auth) |

## Charter and architecture amendments

| Owner directive | Source and measurable evidence |
|---|---|
| Complete native free suite; household and privacy | CHARTER and all Specification applications, A–L product verification, offline and explicit egress tests |
| Independent commercial ecosystem | ADR 013 and LIC-01 compatibility and distribution review; independent plugin build/sign/install under 0005 without core code changes |
| Direct Rust core, independent languages and measured efficiency | ADR 012 and RQ-01; current Rust behavior/security evidence, pinned dependencies, architecture and empirical metrics. Legacy Python evidence is historical. |
| Official SDK and bounded framework evaluation | ADR 013, 0004 SDK compatibility/ABI, DX-01 CLI and DX-02 framework no-regression and exit tests |
| Architectures and resource claims | 0003 signed architecture/resource semantic negatives; RQ-01 and component tests on AMD64/ARM64; profile measurements before hardware claims |
| One command, trustworthy inputs and independent installation | ADR 014, INST-01/02 signed deterministic lock, local secrets and Compose/Helm install/bootstrap/restore/negative cases |
| NAS and hosting expansion | DIST-01/02 explicit ownership, backup/restore, compatibility and resource evidence per target |
| Noncircular dependency and production controls | 0002 component, 0003 gateway/admission/controller, 0004 browser Shell and 0005 end-to-end evidence are distinct; all production security gates remain open |

ADR 015 networking acceptance belongs to 0001 topology, 0002 workload proofs, 0003 ingress/routing/lifecycle, and 0005 dual-target install tests. ADR 009 wrapper conformance is scoped per provider and uses the signed admission and scoped egress gates. Owner approved the charter, ADRs 012–014, the milestones and Contacts Starter. RQ-01 builds the production-intended Rust audit service.

PRD 0002 now verifies signed audit retention boundaries, independent archive, authorized expiration and purge, and retained-ledger integrity in a fresh PostgreSQL fixture. These checks are component evidence for specification sections 7 and 12 and scenarios J and L. Two processes sharing an atomically updated trust directory verified local key withdrawal. Deployment-wide independent trust distribution and complete degraded revocation remain open. [PRD 0002 evidence](verification-prd-0002.md#signed-retention-boundary)

ADR 008 workload-key withdrawal maps to PRD 0002 I4 and I6. Verify live replica denial within five seconds of authoritative commit with mounted trust configuration unchanged, and verify bounded fail-closed behavior when the authority cannot be read. [Acceptance](../prds/Done/0002-identity-authorization-audit.md#authoritative-workload-key-withdrawal-acceptance)

The owner accepted PRD 0002 at `4660cc9` for controlled AMD64 development integration. PRD 0003 owns cross-authority withdrawal and recovery, including partial failures and denial when enforcement cannot be verified. Phase 2 owns downstream resource, search and subscription paths. Native ARM64, cross-node failover and unresolved infrastructure security findings remain release obligations.

PRD 0003's first registry implementation covers strict local manifest validation, explicit package dependency ordering and offline candidate signature and byte verification. These checks contribute to specification §§6 and 12 and scenario D. They do not activate packages or qualify the catalog, gateway, reconciliation, deployment or cross-authority revocation gates. [PRD 0003 checkpoints](../prds/Done/0003-registry-routing-lifecycle.md#implementation-checkpoints)

PRD 0003 now stages signed candidates over TLS into a registry-owned PostgreSQL database and persists generation-bound organization approvals and pending intents. PostgreSQL conformance covered artifact replacement, grants, organization isolation, concurrent intent creation, idempotent replay and revocation. Controller consumption, traffic activation and broader product acceptance remain open. [Catalog acceptance](../prds/Done/0003-registry-routing-lifecycle.md#durable-catalog-checkpoint)

PRD 0003 execution fence and isolated template checks contribute to ADR 004 and scenario D. TLS PostgreSQL conformance verifies durable preparation and invalidation, while Compose validation and Restricted K3s server dry-run verify the rendered objects. Live executor, activation, routing and recovery gates require separate evidence. [Acceptance](../prds/Done/0003-registry-routing-lifecycle.md#fencing-and-isolated-template-checkpoint)

The PRD 0003 manual lifecycle path executed an exact publisher-bound image digest on Compose and Restricted K3s and verified withdrawal before activation plus scoped cleanup. This is live isolated execution evidence for ADR 004 and scenario D. Active authorization, automatic reconciliation and gateway route publication are separate gates. [PRD 0003 results](../prds/Done/0003-registry-routing-lifecycle.md#live-isolated-execution-acceptance)

The registry and deployment controller now share a private HTTPS handoff contract. Registry-time proof verification and synchronous controller-key admission contribute to ADRs 004 and 008. The checkpoint covers inspecting current pending intents and fails closed on stale or unavailable authoritative state. Durable execution and active route withdrawal remain separate acceptance evidence. [PRD 0003](../prds/Done/0003-registry-routing-lifecycle.md#private-controller-handoff-acceptance)

Live PRD 0003 evidence now covers fenced controller execution, interruption
recovery, authenticated runtime observations and terminal cleanup under ADR
004. The approval withdrawal fixtures measured pending authorization. ADR 008
active capability and gateway revocation, workload-issued readiness and ADR
015 unified ingress still require separate implementation and verification.
[Evidence](../prds/Done/0003-registry-routing-lifecycle.md#interrupted-execution-and-terminal-cleanup)

Registry now has separate evidence for authenticated runtime submission,
running and cleanup observations, execution-bound readiness proofs,
catalog activation and logical route resolution. The current five-second
measurement evidence covers pending fences and logical lookup. End-to-end
gateway authorization and in-flight access withdrawal still belong to PRD 0003.
[Current integration evidence](../prds/Done/0003-registry-routing-lifecycle.md#integration-disposition)
PRD 0003 connected workload tests exercised scoped credential projection,
private listeners, crash recovery and approval withdrawal on AMD64 Compose
and Restricted K3s under ADRs 004 and 015. A separate TLS fixture exercised
authenticated forwarding and active HTTP stream withdrawal under ADR 008.
PostgreSQL release-transition checks used synthetic runtime observations.
Deployed readiness and catalog activation passed in the live fixtures on both
targets. Forwarding from live ingress into those deployed workloads,
stateful upgrade and rollback, and explicitly authorized purge are open.
[Evidence](evidence/prd-0003/connected-lifecycle/)

PRD 0003 integrated ingress ran the live gateway and controller-deployed
workload on both Compose and K3s. An active entitlement withdrawal stopped
disclosure within five seconds of the authoritative commit on each target.
Registry uninstall retained the independent fixture database through
fresh execution. The destructive purge gate still requires per-owner
deletion and independent confirmation, with a recoverable record of
partial failure.
[Integrated lifecycle evidence](evidence/prd-0003/integrated-lifecycle/)


The final PRD 0003 purge fixture exercised fresh reinstallation after an
owner-scoped active-storage deletion on Compose and K3s. Registry consumed
an explicit confirmation and verified a receipt from the prebound owner
key. The independent maintenance operation enforced holds and reconciled
an interrupted receipt handoff without repeating the deletion.
[Purge evidence](evidence/prd-0003/purge/)

The owner accepted PRD 0003 at `ba5a24f` for controlled development
integration. This disposition covers the recorded deployment, ingress,
revocation and lifecycle cases. The purge evidence covers the PostgreSQL
data owner and active storage. Release qualification still requires the
applicable storage-provider, stateful recovery, native ARM64 and production
security evidence. [Owner disposition](../prds/Done/0003-registry-routing-lifecycle.md#owner-integration-disposition)

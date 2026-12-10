# PRD 0000 — Platform architecture and contracts

Objective is an internally consistent, reviewable implementation baseline. Phase 0 delivers contracts and evidence for document and structural checks. Product implementation and live conformance belong to consuming PRDs.

## Acceptance and evidence

| ID | Required result and source | State | Evidence and residual gate |
|---|---|---|---|
| P0-01 | Reconcile proposal clauses with review amendments and preserve scope, Specification §§1–16 | Cross-checked, owner-approved | [Architecture](../../docs/architecture.md), [security](../../docs/security.md), [contract inventory](../../docs/contracts.md) and [full-scope mapping](../../docs/traceability.md). Reconciled original database, lifecycle and password hashing clauses in the specification. |
| P0-02 | Evaluate each ADR for alternatives, licensing/version evidence, consequences and consumer tests | Approved with conditions | [ADR register](../../docs/decisions.md) records owner conditions for 002/004/007/008; 005 evaluation is deferred to the editor phase. Exact runtime locks depend on selected releases and executing PRDs. |
| P0-03 | Validate a typed manifest with positive and negative fixtures, Specification §6 | Structural checks verified | [Offline output](../../docs/verification-prd-0000.md) records schema, 3 accepted and 11 rejected manifests and structural eligibility of 15 registry vectors. [Semantic requirements](../../contracts/plugin-manifest.md) are authored. Runtime semantics belong to PRD 0003. |
| P0-04 | Version foundation HTTP payloads, SDK policy and lifecycle, Specification §§6, 8 | Payload structures verified, approved compatibility policy | [Foundation schema](../../contracts/foundation/v1.schema.json) passes its meta-schema and 11 fixture cases. [Endpoint bindings and SDK policy](../../docs/contracts.md) define compatibility. Owners publish complete OpenAPI operations and implement SDKs in Phase 1. |
| P0-05 | Threat model and trust controls, Specification §7 and security amendments | Document cross-check complete, runtime evidence tracked | [Security baseline](../../docs/security.md) maps controls to negative tests covering tenant, workload and browser boundaries. ADR 008 conditions are approved. Runtime verification is pending. |
| P0-06 | Design system and extension contracts, Specification §10 and design amendments | Document cross-check complete, runtime evidence tracked | [Design baseline](../../docs/design-system.md) covers theme, density, shell, accessibility and evidence. [Contribution contract](../../docs/contracts.md) covers dynamic registration and cleanup. PRD 0004 verifies browser and accessibility behavior. |
| P0-07 | Confirm Git and container tooling in this session, Specification §13 | Verified | [Environment evidence](../../docs/verification-prd-0000.md) records branch, daemon and Compose. The unrelated handoff script remains untracked. |
| P0-08 | Create dependency-ordered PRDs with scoped gates and full product mapping, Specification §§13–16 | Authored and authorized after integration | [Phase 1 sequence](../README.md), [traceability](../../docs/traceability.md) and [STATUS](../../STATUS.md) record dependencies and acceptance boundaries. |

## Exit gate

The owner approved architectural directions with conditions, accepted collaboration deferral and authorized Phase 1 after PRD 0000 integration. Applicable Phase 0 authoring and structural verification are complete. PRD 0001 starts from the integrated baseline. Qualification remains in the consuming PRDs.

# PRD 0001 — Deployment bootstrap

Implementation is on the dedicated PRD branch. Verification, owner review and release are separate gates. The sections below record evidence and outstanding obligations.

## Scope and entry gate

Compose and Helm foundation, local observability, restricted infrastructure and operator bootstrap prerequisites.

Dependencies. Approved Phase 1 entry and ADR 008 deployment controls. ADR 004 applies only to later controller integration.

Non-goals. Identity login, plugin controller and application workloads.

## Contracts and security

Versioned configuration inputs, scoped secret references, probe and migration operation contracts. Separate databases, object and broker namespaces where applicable; infrastructure inventories credentials and storage owners.

Non-root workloads, network isolation, TLS and no public internal ports. Use generated or operator-supplied secrets. Pin supported versions, digests and chart/tool dependencies, record licenses and SBOM.

## Acceptance and traceability

| Source | Required observation |
|---|---|
| §§3, 5, 12–13; A, B, L | Fresh Compose and Helm installs reach health without hosted dependencies. Verify separate databases cannot connect using another service credential, migrations independently progress, no database/broker public exposure and both enforce negative reachability on their deployed networks. |

## Verification plan

Fresh-mode container orchestration, Helm render and cluster install, connection isolation, probe and migration integration tests; record commands and actual deployments.

| ID | Pre-implementation verification target |
|---|---|
| D1 | Compose starts pinned PostgreSQL, RabbitMQ, Redis and local OTLP/Prometheus-compatible metrics with operator-supplied secrets and private ports. |
| D2 | Helm renders and installs an equivalent baseline with restricted pod settings, persistent database/broker storage and a policy-enforcing CNI. |
| D3 | A fresh database can be provisioned per service, independent migration roles evolve their own schema, and runtime roles cannot connect across service databases or perform DDL. |
| D4 | Prove TLS and negative network reachability in each deployed mode, with scoped credentials and no default application secret values. |
| D5 | Record supported image/tool pins, licensing, SBOM and security findings or outstanding scanning and deployment gates. |

ADR 008 controls apply. Local observability exposes private HTTPS scrape output. Identity, audit, plugin admission and product ingress are dependent components. No product bootstrap or A–L completion is inferred from infrastructure health.

## Acceptance matrix and release gate

| ID | Result | Evidence and remaining obligations |
|---|---|---|
| D1 | Verified on Compose | Fresh initialization, wait, database and broker health, Redis ACL/mTLS and successful HTTPS metrics scrape. Runtime configuration uses dedicated operator secrets. |
| D2 | Verified on disposable K3s | Helm strict lint, fresh installation and subsequent upgrade; four ready StatefulSets under Restricted admission, private services and two bound PVCs. Cluster-specific network and storage qualification remains before production. |
| D3 | Verified on both targets | Rerun provisioning, independent migrations, runtime DML and rejection of cross-service connections and DDL. Kubernetes ran the administrative script from a separate approved workload using verified TLS. |
| D4 | Verified for the tested baseline | Compose shows no host ports or default IPv4 route for the tested database workload and rejected direct peer access. Kubernetes allowed the labeled clients and denied the unlabeled pod on all five ports. Both targets rejected plaintext database connection. Production policies and trust rotation need environment-specific evidence. |
| D5 | Release blocked | SPDX and vulnerability scans executed for each immutable runtime image. High or Critical findings require mitigation or documented, reviewed disposition. Review transitive redistribution terms before packaging. |

Changed component is `components/deploy` 0.1.0. It owns the Compose deployment, Helm chart, service configuration, database provisioning and containerized conformance inputs. See the [operator and migration guide](../../components/deploy/README.md) and [test evidence and security findings](../../docs/verification-prd-0001.md). Product login and A–L remain outside this verification. Owner review and integration are required before PRD 0002.

## Owner security review acceptance

| ID | Required evidence |
|---|---|
| R1 | Preserve unfiltered reports and normalize every High and Critical scanner match with immutable image, package identity, aliases, severity, evidence, applicability and disposition. |
| R2 | Compare maintained variants, licenses and scans. Any runtime change requires digest pins and conformance on both targets. |
| R3 | Evaluate Valkey separately; require owner approval before substitution. |
| R4 | Compare official Collector distributions and official Builder against required components. |
| R5 | Verify real broker, cache and telemetry protocols, denied access and database restart persistence in both targets. |
| R6 | Preserve uncertainty, record and review unresolved Critical findings, and keep integration, verification and release gates separate. |

Reserve deployment and operator secret contracts for independently deployable fp_auth. The default platform profile will require no external IdP or network access for local authentication; external provider discovery uses explicitly authorized egress. PRD 0002 implements and tests this. PRD 0003 must prove scoped attested controller/workload identities and deny forged deployment identities, unapproved image digests, disallowed service accounts and unauthorized network access labels on both deployment targets.

### Review gates

| Gate | State |
|---|---|
| Engineering integration | Implementation and evidence committed for owner review. Owner granted explicit controlled development-only approval. |
| Functional verification | Both deployment targets exercised. See the review results for selected pins, controls and limits. |
| Production release | Blocked. High and Critical findings require mitigation or evidence-backed and approved dispositions. No risk acceptance is recorded. |

[Image selections and comparisons](../../docs/deployment-images.md), [digest-scoped vulnerability register](../../docs/vulnerability-disposition-prd-0001.md), [ADR 010 Valkey candidate](../../docs/cache-provider-adr.md) and [verification report](../../docs/verification-prd-0001.md) hold R1–R6 evidence. Test workloads use labels solely as network selectors. Runtime scoped workload credentials, authenticated provider admission and controller enforcement are explicit PRD 0002/0003 gates.

| Review criterion | Actual result |
|---|---|
| R1 | Hash-verified unfiltered archives and normalized package inventory for all baseline and candidate scans. |
| R2 | Selected official Trixie PostgreSQL and newer Core with immutable digests and container conformance. Retained current RabbitMQ and Redis while alternatives remain unqualified for rollout. |
| R3 | Both targets passed the Valkey candidate suite. ADR 010 preferred selection is approved with conditions; unresolved Critical findings require owner review. |
| R4 | Official Core passed config and OTLP protocol validation. OTLP-only lacks the required Prometheus exporter and memory limiter. |
| R5 | Both deployment targets passed TLS protocol, deny, migration/runtime and restart tests. No production identity, provider admission or controller guarantees are asserted. |
| R6 | Development-only integration approved under the documented controls. Production release remains blocked by unresolved or undispositioned findings. |

### ADR 011 amendment verification

| Requirement | Acceptance and owner |
|---|---|
| Optional deployment and sovereignty | Document trust and egress boundaries. PRD 0005 verifies the core works with AI absent on both targets. |
| Preliminary capability, SDK and tool contracts | Record versioned inference boundaries and validate typed tool declarations and rejection cases with the pinned container. PRDs 0002–0004 own enforcement. |
| Dependency-ordered implementation | Map all 24 owner acceptance criteria to measurable verification in the AI PRDs. No inference runtime is part of 0001. |

ADR 011 verification result is structural PASS, including one accepted tool declaration and five negative cases. Runtime security and infrastructure review states are unchanged. See the [verification report](../../docs/verification-prd-0001.md#adr-011-structural-check).

### Final owner decision

Implementation and development conformance are accepted for controlled development-only integration. Production qualification is blocked. Use only isolated networks, restricted users/workloads and synthetic or sanitized test data, without production credentials or data. Reassess exposure changes before proceeding. The owner accepted the inventory and process while retaining individual findings and security gates. Valkey is a conditional preferred follow-on, independent of PRD 0002.

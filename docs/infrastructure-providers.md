# ADR 009 — Replaceable infrastructure capabilities

**Approved owner direction.** FuzzyPeanut owns public capability contracts, canonical data and identifiers, permissions, routing policy and audit. Providers own implementation, validated configuration and private operational data. Plugins call platform capabilities through provider-independent APIs and SDKs. Dependency on vendor SDKs, addresses and identifiers belongs inside the provider boundary. Replace implementations where meaningful alternatives satisfy the same semantics. Keep PostgreSQL as the relational standard and Compose and Helm as mandatory peers. ADR 001 data ownership, ADR 004 workload policy, ADR 008 artifact trust, and amended ADR 002 remain in force.

## Contract and bootstrap

A required capability publishes an ID/version, typed required and optional operations, authn/authz, tenancy, errors, timeouts, retries, idempotency, limits, consistency, ordering and durability, health/readiness, configuration and secret references, migration/portability, observability, and a behavioral conformance suite. Distinguish required and optional unavailable, misconfigured, unhealthy, unauthorized, incompatible and degraded. Offer optional features only when verified. Deny activation or affected operations when mandatory semantics fail. Disabled or degraded providers cannot silently change tenant boundaries, durability or authorization.

Minimum trust root is an operator-controlled deployment environment, local secret and trust material, immutable approved artifacts, database and initial local identity/bootstrap credential. Bring up those services via Compose/Helm using operator-provided trust, then initialize scoped workload credentials, authorization, audit and registry. Enable ordinary provider discovery after policy and trust services are ready. Bootstrap-critical provider selection remains explicitly operator managed until a trusted control plane exists. No registry, controller or provider can grant itself authority or replace a prerequisite trust service. The deployed bootstrap needs documented input boundaries and no dynamic registry dependency. Active provider routing and replacement belong to the registry and owner services.

## Registration, selection and migration

Distinguish foundation services, shared capability services, infrastructure providers, native apps, connectors and UI extensions. Manifest declarations identify implementation, publisher and capability bindings, ranges, dependencies, permissions and optional support, configuration schema and secret references, network/resources, operational selection scope, targets, health, import/export/migration and signed artifact integrity. Declare typed bindings through the manifest schema; 0003 checks references, configuration, policy, artifact provenance and versioned behavioral conformance before activation. Provider category confers no privileges. Validate and test before activation. Record authenticated, authorized, audited selection and test results.

Define allowed selection scopes per capability. Policy can permit installation, organization, resource namespace or integration selection. Identity can bind multiple providers per organization. Event transport uses an installation-wide primary. Secrets bootstrap is installation-level; storage can use pools. Preserve canonical user, organization, resource, file, document, message, audit, job, grant and storage identifiers. Use provider-only mappings behind service boundaries.

Distinguish config-only replacement from stateful migration. Record source freeze or consistency strategy, export/import format, metadata and identity preservation, reconciliation and integrity validation, downtime, progress, cutover, failure recovery, rollback limits, retention and administrative approval. Destructive cleanup requires separate consent. Require explicit failover policy and compatible durability, authorization, routing, idempotency and isolation. Never fail over into an unapproved security or data boundary.

## Roadmap

| Capability | Default direction | Alternatives to evaluate | Owner |
|---|---|---|---|
| Identity | fp_auth | ADR 002 provider ecosystem | 0002 |
| Cache and ephemeral coordination | Valkey (ADR 010) | Redis or another Redis-protocol service | 0001 evidence; Phase 2 semantics |
| Event transport | RabbitMQ plus transactional outbox | NATS JetStream and semantic equivalents | Phase 2 |
| Object/file storage | Self-hosted S3-compatible default | MinIO, Garage, Ceph, external S3 and filesystem adapter evaluation | Phase 2 |
| Search | PostgreSQL-backed derived index | OpenSearch, Elasticsearch, Meilisearch, Typesense | Phase 2 |
| Secrets | Operator-provisioned files/secret objects | OpenBao, Vault, Kubernetes Secrets and scoped adapters | 0001–0003 |
| Mail | Native application over external IMAP/SMTP; optional hosting under PRD 0058 with two engines behind one interface: pinned Postfix, Dovecot CE and Rspamd containers (Engine A), replaced part by part by native Rust hosting with independently verified functional parity (Engine B) | Existing SMTP servers, IMAP and JMAP integrations remain available | Phase 3 client; 0058 hosting |
| Notifications and jobs | In-platform notification and durable execution defaults | SMTP, webhooks, push, self-hosted delivery and alternative workers | Phase 2 |
| Media and malware scanning | Mature local processors; evaluate ClamAV with quarantine | Hardware accelerated or approved remote processing, enterprise scanners | Phase 2/5 |
| Observability | Local collector using OTLP | Compatible approved sinks | 0001 onward |
| Backup and recovery | Self-contained consistent encrypted backup and tested restore | Compatible backup tools and destinations | Phase 6 |
| Deployment | Compose and Helm | Additional orchestrators need approval | 0001/0003 |

Provider-specific configuration, health and limitations appear in native administration. Include audited validation, connectivity, selection and migration. No unsupported control is presented as operational. Provider authors receive reference implementations, typed code and examples, security guidance, packaging/deployment instructions and conformance tooling. Version compatibility matrices distinguish verified, incomplete, experimental, expected, planned and unsupported.

Conformance tests exercise success, invalid inputs, unauthorized and cross-tenant access, retries, idempotence, timeouts, concurrency, failure and recovery, limits and visibility, feature reporting, configuration validity, migration integrity, and isolation of vendor dependencies. Demonstrate a default offline installation and introduce an alternative without rebuilding clients where practical. Schedule additional providers in dependency order after the associated default satisfies its contract. Named candidates are roadmap items.

ADR 011 adds AI inference providers and model bindings under the same admission framework. The optional fp_ai capability owner enforces independent approval, versioned modality contracts and provider/model conformance. Personal inference configuration stays within enforced organization, destination and secret scopes. [AI contract](../contracts/ai/v1.md)

## Independent capability adapter containers

ADR 009 permits independently packaged wrappers exposing a versioned platform capability through supported upstream protocols. Illustrative boundaries include generic oidc_wrapper, keycloak_wrapper where behavior warrants it, s3_wrapper, ollama_wrapper and vault_wrapper. Prefer one qualified protocol adapter with controlled presets where compatible. These wrappers may use any conforming language and address a bundled, separately operated or explicitly approved external upstream. Wrapping infrastructure is distinct from substituting an existing user-facing app.

Each wrapper owns release, configuration, deployment, health, admission evidence and behavioral fixtures. Canonical platform identity, permissions and data remain platform-owned. Use validated upstream assertions, scoped credentials, explicit egress, tenant authorization and audit. Never intercept unrelated TLS or collect upstream credentials by impersonation. Security-critical failures deny. Future SDK and CLI work includes wrapper scaffolding, schemas and capability-specific conformance.

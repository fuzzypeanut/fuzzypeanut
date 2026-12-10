# PRD RQ-01 — First Rust core service and measurement baseline

**Status** Authorized production-intended work within PRD 0002. Retain the Rust audit service when qualified.

## Scope and gate

Implement audit directly in Rust against the applicable [identity and audit contract](../../contracts/identity/v1.md). Review Tokio, Axum and SQLx for stable maintained releases, license, advisory and supply-chain maintenance, async limits, TLS/signing APIs and migration support. Record exact toolchain, package locks, platform digests and operational dependencies. Use mature protocol, TLS and signature libraries. The gate is library qualification and service conformance. Rust selection is settled. Python-to-Rust migration tooling, runtime fallback, parallel production implementations and credential/provider implementations are outside this first slice.

Start with a fresh service-owned PostgreSQL database and isolated roles. Preserve schema semantics and document how the prototype's migration history informs the new Rust migration plan. Preserve the canonical actor, tenant, request IDs, scoped proof behavior and audit records. If a public contract and prototype differ, assess the divergence against the controlling contract and record it. In particular, review cursor envelope, idempotency and canonical digest behavior. Prototype quirks are not normative simply because fixtures reproduced them.

## Verification and measurement

| ID | Required evidence |
|---|---|
| RQ1 | Extract externally observable cases from the existing policy/audit harness into black-box API fixtures. Retain TLS, scoped actor and operation, replay/conflict, malformed input, query isolation, independent role, runtime mutation denial and chain verification negatives. Prove chain tamper detection against independently retained checkpoint evidence. |
| RQ2 | Build and run the candidate using pinned container tooling on both target architectures. Use direct real PostgreSQL/TLS tests first, then stage Compose and Helm. Record clean bootstrap, upgrade of Rust schema revisions, concurrent append and controlled restart and restore. |
| RQ3 | On a disclosed idle host or reserved lab, record CPU and RSS/cgroup memory at idle and under representative concurrent durable writes and reads, connection counts/utilization, storage growth, cold/warm readiness and p50/p95/p99 latency. Fix client workload, concurrency, TLS, DB, memory limits, timing and sample count. Repeat measurements and retain raw observations. |
| RQ4 | Record OCI compressed and unpacked sizes per platform, dependency graph and updates, SBOM and image/advisory findings. Exercise bounded worker/queue settings where relevant and recovery under memory/CPU and storage pressure, with consistency checks. |
| RQ5 | Build up whole-profile measurements as services become ready. Capture machine/arch and deployment scope, and distinguish genuine ARM64 results from emulation. Track 8 GB household target and optional 4 GB aspiration without compromising security, backup/restore or application scope. |

The Python archive remains historical evidence. Optional comparable measurements may help interpret overhead if cheap to reproduce in isolation. No Python parity benchmark is a prerequisite for direct Rust implementation or further language selection. See the [RQ-01 verification report](../../docs/verification-rq01.md) for actual measurements and remaining work.

## Sequence after audit

Continue PRD 0002 using Rust canonical identity and session validation; bundled fp_auth, verified federation and administration; authorization and credential/delegation integration; and finally live Compose/Helm conformance and audit integration. Author security and acceptance cases before each change. Each stage keeps provider independence, revocation, audit integrity and data ownership. Outstanding independent contract work can proceed before live wiring. Report results and production blockers for owner review at the relevant integration gate.

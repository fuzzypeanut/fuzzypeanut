# PRD 0001 runtime image selection

> **History.** The digests, counts and scans below are those of PRD 0001. See the [current register](infrastructure-findings.md).

See [immutable scan references](../components/deploy/security/scan-images.json), [raw and normalized evidence](evidence/prd-0001), and the [disposition register](vulnerability-disposition-prd-0001.md). Selected pins reduce raw matches from 440/27 to 416/18 and normalized package groups from 361/21 to 339/12. Counts below are High/Critical for the same vulnerability database and Linux amd64. “Normalized” counts unique image/package/version/advisory groups after explicit alias deduplication. Counts measure scanner findings, with vendor and runtime review tracked separately.

| Candidate | SPDX packages | Raw H/C | Normalized H/C | Selection and tradeoff |
|---|---:|---:|---:|---|
| PostgreSQL 18.7 Bookworm | 163 | 196/12 | 165/10 | Baseline replaced by Trixie. Bookworm contains vendor-confirmed glibc risk. |
| PostgreSQL 18.7 Trixie | 153 | 190/7 | 159/5 | Selected. Same PostgreSQL patch and glibc family; vendor-confirmed Bookworm glibc finding absent. Check collation before migrating state. |
| PostgreSQL 18.7 Alpine | 59 | 109/6 | 78/4 | Official smaller variant. libc/locale behavior and collation-sensitive index handling need migration qualification. |
| RabbitMQ 4.4.1 default | 108 | 90/6 | 59/4 | Existing qualified runtime. Validate Go utility applicability and patch availability. |
| RabbitMQ 4.4.1 Alpine | 33 | 21/1 | 21/1 | Official same-version candidate. UID/GID 100/101 differs from deployed 999/999. Qualify volume ownership, native dependencies and persisted broker upgrade before selection. |
| Redis 8.6.8 Trixie | 80 | 72/0 | 72/0 | Operator alternative only (`tests/compose.redis.yaml`). |
| Redis 8.8.4 Alpine | 24 | 21/1 | 21/1 | Current newer-line official variant; prioritize its Critical match and module/license review before advancing. |
| Valkey 9.2.1 Alpine | 26 | 18/1 | 18/1 | Selected as the bundled default on 2026-12-08, at the rebuilt digest `89a978da…` (3 High, 1 Critical pending disposition). See ADR 010. |
| Collector Contrib 0.153.0 | 1019 | 82/9 | 65/7 | Original distribution. |
| Collector Core 0.156.0 | 409 | 64/5 | 49/3 | Selected newer official Core. All required components retained. Go fixes remain outstanding. |
| Collector Core 0.153.0 | 408 | 70/5 | 53/3 | Intermediate Core trial. Passed baseline protocol verification. |
| Collector OTLP 0.153.0 | 147 | 64/5 | 47/3 | Configuration validation failed. Lacks the required memory limiter and Prometheus exporter. |


PostgreSQL 18 is supported upstream. RabbitMQ 4.4 follows the upstream release support schedule. Core and Contrib are official Apache-2.0 distributions. All images include transitive dependencies, subject to separate redistribution review. [PostgreSQL support](https://www.postgresql.org/support/versioning/) · [RabbitMQ release support](https://www.rabbitmq.com/release-information) · [Collector distributions](https://opentelemetry.io/docs/collector/distributions/)

## Collector decision

This bootstrap requires OTLP/gRPC reception with mTLS, the memory limiter, batching, Prometheus export over private HTTPS/mTLS, and no extensions. Core retained each required component and passed config validation and actual OTLP ingestion/readback tests. Keep trace and logs support in the product roadmap with their owning pipelines and sinks. Neither bootstrap distribution was configured as a trace or log backend.

The OTLP-only image would require an additional approved and secured metrics sink and replacement controls for the missing processors. A minimal official Collector Builder distribution could use OTLP receiver, memory limiter, batch and extensible Prometheus exporter only, but would add maintenance of the Builder and Go images, immutable module dependencies and checksums, platform builds, SBOM/signing and advisory triage. Core meets the present requirements, so a custom distribution is not justified. Prefer an upstream patched Core first. [Collector Builder](https://opentelemetry.io/docs/collector/custom-collector/)

Across the selected digests, grouping explicit aliases across packages as a second view yields 100 High and 5 Critical distinct advisory families, down from 126 High and 11 Critical. This family count is supplemental to the 339 High and 12 Critical package-level inventory groups.

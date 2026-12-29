# Follow-up PRD — SDK contract completion

Owner-approved transfer from [PRD 0004](../Done/0004-shell-design-sdks.md#controlled-development-integration).

## Dependencies

ADR 007, ADR 013 and published Foundation, Shell, Authorization and other applicable public contracts. Required Contacts interfaces stay on the application critical path.

## Acceptance and traceability

- Complete generated API coverage and broader resource, capability and transport parity. Test generated clients against the same public wire contracts across Rust, Python and TypeScript. Optional framework evaluation belongs to DX-02 and cannot gate the standard Svelte/API path.
- Publish SDK/client compatibility matrices, generated-client checks and migration notes. Before stable public release, documented breaking changes may replace old interfaces. After stable public release, verify the previous major during the six-month support window and document any security exception.
- Independently release Rust, Python and TypeScript packages. Preserve published errors, resource behavior, cursors and idempotency.

## Verification status

Complete under the approved scope below, except registry publication. Contract-generated clients, cross-language error, cursor and idempotency parity, HTTPS conformance and local packaging with license notices passed in CI on pull request #56. Publication to crates.io, PyPI and npm awaits owner authorization (decision D-3 of [PRD 0052](../Todo/0052-component-repositories.md)). The previous-major support window applies only after a stable release. [PRD 0021 verification](../../docs/verification-prd-0021.md) · [SDK compatibility and migration](../../docs/sdk.md) [Original acceptance](../Done/0004-shell-design-sdks.md) · [Verification record](../../docs/verification-prd-0004.md)

## Implementation acceptance criteria (approved plan, 2026-12-10)

Scope: the TypeScript SDK is the browser/session client (Shell v1, Appearance v1 and, until PRD 0066 S-3 removed it on 2026-12-28, plugin-configuration v1). The Rust and Python SDKs are workload clients (Authorization v1, the office-resources capability, recipient-discovery v1 models). Publication to crates.io, PyPI and npm is deferred with decision D-3 of [PRD 0052](../Todo/0052-component-repositories.md). The previous-major support-window check is not applicable until a stable release exists.

| AC | Measurable criterion | Task | Verification |
|---|---|---|---|
| 1 | `python -B contracts/conformance/generate_sdk.py --check` regenerates every in-scope model and operation for all three SDKs and exits non-zero on any drift | Generator | CI `sdk` job |
| 2 | The same command fails if any in-scope operationId is missing from an SDK's emitted `OPERATIONS` list or from the specs. TS: Shell 64, Appearance 5, plugin-configuration 2. Rust and Python: Authorization 2, office-resources 11 | Generator | CI `sdk` job |
| 3 | All 5 Appearance operations carry explicit operationIds; no wire change | Appearance contract | Coverage check |
| 4 | Rust and Python expose typed `check_authorization`, `check_current_group_membership` and an office-resources client whose route prefix is validated as a canonical `/api/v1/` path on the configured origin | Rust, Python | `tests/wire.rs`, `tests/test_wire.py`, HTTPS run |
| 5 | Rust and Python expose recipient-discovery v1 models generated from the schema | Rust, Python | Wire tests, `--check` |
| 6 | TS exposes generated models and functions for its in-scope operations; `localSession`, `discovery`, `pluginConfiguration` and `administration` remain as facades over them; `components/shell` type-checks and builds with no import changes | TS | `tests/wire.mjs`, Shell `npm run check` and build |
| 7 | For every `errorCases` fixture all three SDKs return the same status, `code` and `requestId`; mutation outcome-unknown maps to `OPERATION_OUTCOME_UNKNOWN` in all three | Transports, fixtures | Wire tests in three languages |
| 8 | For every `cursorCases` fixture all three SDKs iterate the same pages, stop when `nextCursor` is absent or null, pass cursors unchanged, and reject non-string or empty cursors and limits outside 1..100 | Transports, fixtures | Wire tests in three languages |
| 9 | Every operation whose spec requires `Idempotency-Key` cannot be called without a non-empty key, sends it unchanged, and surfaces a 409 replay conflict as a typed error (`idempotencyCases`) | Generator, fixtures | Wire tests in three languages |
| 10 | `contracts/conformance/run-sdk-https.sh` also exercises a paged endpoint and an idempotent mutation through the generated office-resources client for Rust and Python and a generated idempotent Shell operation for TS | HTTPS fixture | CI `sdk` job |
| 11 | `cargo package --locked`, `pip wheel --no-deps` and `npm pack` succeed in CI and each artifact contains the license notice | Packaging | CI `sdk` job |
| 12 | `docs/sdk.md` gives the compatibility matrix, pre-1.0 migration notes, release process and support-window status | Docs | Review against specs |
| 13 | `STATUS.md` and `docs/verification-prd-0021.md` list the exact CI commands and results | Docs | CI log references |

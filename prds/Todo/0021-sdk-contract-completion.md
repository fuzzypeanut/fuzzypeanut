# Follow-up PRD — SDK contract completion

Owner-approved transfer from [PRD 0004](../Done/0004-shell-design-sdks.md#controlled-development-integration).

## Dependencies

ADR 007, ADR 013 and published Foundation, Shell, Authorization and other applicable public contracts. Required Contacts interfaces stay on the application critical path.

## Acceptance and traceability

- Complete generated API coverage and broader resource, capability and transport parity. Test generated clients against the same public wire contracts across Rust, Python and TypeScript. Optional framework evaluation belongs to DX-02 and cannot gate the standard Svelte/API path.
- Publish SDK/client compatibility matrices, generated-client checks and migration notes. Before stable public release, documented breaking changes may replace old interfaces. After stable public release, verify the previous major during the six-month support window and document any security exception.
- Independently release Rust, Python and TypeScript packages. Preserve published errors, resource behavior, cursors and idempotency.

## Verification status

Shared HTTPS transport, workload Authorization v1 generation, shared Foundation models and local independent packaging passed. Broader coverage and public release qualification remain open. [Original acceptance](../Done/0004-shell-design-sdks.md) · [Verification record](../../docs/verification-prd-0004.md)

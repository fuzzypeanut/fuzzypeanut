# Follow-up PRD — Capability provider administration

Owner-approved transfer from [PRD 0004](../Done/0004-shell-design-sdks.md#controlled-development-integration).

## Dependencies

ADR 009 capability interfaces and defaults, PRD 0004 optional contribution lifecycle, and AI-08 for shared AI interaction.

## Acceptance and traceability

- Expose provider-independent SDK contracts, capability status and native provider administration for configuration, testing, policy, limitations, audit and approved replacement. Demonstrate a conforming provider switch without rebuilding a consuming plugin. Publish provider author contracts and conformance instructions.
- Reserve provider-neutral AI SDK hooks and the optional Work with AI contribution. Verify reactive availability and absence/disable cleanup. Implement shared prompt/stream/preview/confirmation and AI preferences only with AI-08 and verified APIs.
- Preserve capability authorization, fail-closed contradictory status and ordinary application operation while providers are absent or unavailable.

## Verification status

Reactive contribution withdrawal and shared capability status passed. Broader native provider management and approved switch remain open. AI implementation retains its roadmap dependencies. [Original acceptance](../Done/0004-shell-design-sdks.md) · [Verification record](../../docs/verification-prd-0004.md)

## Admitted release review

| Requirement | Acceptance | Verification |
| --- | --- | --- |
| Provider limitations | Each eligible release carries the signed provider declaration with its own offered version, including scope, unsupported features and migration contracts. A non-provider has an empty list. | Registry source installation fixture compares admitted packages with signed source reviews |
| Administration and replacement | Install, upgrade, rollback and re-enable dialogs use the same provider review as the Available page. Review does not select a provider or change any approval. | Shared Shell component, generated SDK, browser fixture |

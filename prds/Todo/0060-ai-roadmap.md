# AI implementation PRDs

> **Since 2026-12-30 this plan is carried out as [PRD 0103](0103-ai-capability.md).** The owner wants it done together with the plugin PRDs 0099 to 0102. AI becomes a capability that a plugin provides through the registry of [0100](0100-application-services.md). 0103 says for each of AI-01 to AI-14 [whether it is part of it, comes later or is dropped](0103-ai-capability.md#what-happens-to-0060-ac-11). Where the two differ, 0103 applies. That is provisional until the owner answers its questions. The table below is kept for its numbers, which other documents use.

These are dependency-ordered implementation scopes under ADR 011. Each owning PRD publishes schemas, limits, compatibility, test commands and artifact evidence before claiming support. Numeric acceptance references track the owner amendment §28.

| PRD | Dependencies | Scope and measurable release acceptance |
|---|---|---|
| AI-01 fp_ai core | 0002–0005, scoped secrets and egress | Optional Compose and Helm profile, typed request lifecycle and policy checks. Core starts without fp_ai and without GPU, network or AI credentials. Verify streaming, cancellation, timeouts, normalized failures and default content retention disabled (1, 21, 22, 24). |
| AI-02 Registry and model configuration | AI-01, verified 0003 | Register, validate and list approved bindings; document supported/unsupported model features, health, scope and immutable revisions. Reject spoofed claims and incompatible declarations (15). |
| AI-03 Generic local adapter | AI-01–02 | Verify local-only routing with controlled protocol fixtures, destination and context checks, no external fallback and malformed output rejection (10–12, 16, 23). |
| AI-04 Local integration | AI-03 | Real Ollama and an alternative independently deployed OpenAI-compatible implementation run the same suite. Switch bindings without modifying or rebuilding plugin code. Publish model-specific evidence (3–5, 20, 23). |
| AI-05 External adapters | AI-04, AI-06–07, approved egress | Add optional provider presets/adapters in reviewed order. Validate real contracts, credential revocation, unsupported features and approved outbound processing (8–11, 15). No paid credentials in ordinary CI. |
| AI-06 Hierarchical and personal settings | AI-01–02, 0002, secrets | Native operator and user configuration, connection tests, classification restrictions, destination/model/operation controls, isolation of credentials and effective preference display. Verify lower-level restrictions cannot bypass superseding organization or installation policy (6–9, 11). |
| AI-07 Budgets and reporting | AI-01–02, durable accounting | Reserve and settle usage atomically for competing requests. Verify attribution, warnings, hard limits where enforceable, rate/concurrency limits, estimates, exports and missing provider reports (13, 14, 21). |
| AI-08 Shared UI and SDK | AI-01–04 and 0004; AI-06 for personal preferences; AI-06–07 for management panels | Prove reactive discovery, hidden unavailable contributions, preview/minimized context, model selection, destination disclosure and abort. Provide the shared interaction for native and independent plugins: one prompt surface, a streamed answer that the user can stop, a preview of the proposed result, and explicit confirmation before anything is applied. Provide personal AI preferences within the limits of AI-06. These parts came from [PRD 0054](../Done/0054-capability-provider-administration.md) P-11; its reserved SDK hooks and the Work with AI contribution are the starting point. SDKs expose equivalent provider-neutral behavior across native and independent plugins (2, 5, 12, 16). |
| AI-09 Contextual applications | AI-08 and each verified native app | Test selected context, structured validation, apply/discard and unchanged ordinary workflows with AI absent for each app, using the authorized app API (1, 2, 5, 12, 16). |
| AI-10 Retrieval | AI-03–04, authorized storage/search | Verify tenant/resource filtering before embeddings, ranking, counts and citations; rebuild on incompatible dimensions; verify deletion and retention (12, 19). |
| AI-11 Authorized tools | AI-06–08, verified registry and app APIs | Reject untrusted arguments, unauthorized execution, forged/replayed confirmations and stale resource permission. Prove side-effect idempotency, consent, audit and existing undo/version handling (16–18, 22). |
| AI-12 Native assistant | AI-10–11 | Use only authorized SDK/tools. Verify permission-aware cross-app proposals and confirm consequential changes (17–19). |
| AI-13 Optional MCP | AI-11 and separate approval | Verify inbound/outbound tool policy, explicit egress, scoped credentials, schema validation and audit. Disable cleanly and deny unauthorized clients without affecting direct tools (17–19, 22). |
| AI-14 Additional modalities and providers | Relevant AI-02–07 and resource contracts | Qualify modality-specific schemas, resource bounds, incompatible operations and verified provider/model support; retain the provider/model matrix (3, 4, 15, 20, 24). |

Critical path is AI-01–04 with local inference. AI-06/07 can proceed from their dependencies while the local integration is being qualified. External providers, the assistant, MCP and later modalities do not gate ordinary product delivery.

## Contextual application scope

Notes and Wiki, Chat, Projects and Tasks, Photos and Media, and Forms and PDF were removed from this list, because these applications do not exist.

| App | Planned contributions |
|---|---|
| Documents | Rewrite, summarize, translate, adjust tone and length, proofread and explain selected content |
| Spreadsheets | Generate/explain formulas, analyze selections, suggest transformations and return structured results |
| Mail | Draft replies, summarize threads, adjust tone, extract actions and translate |
| Calendar | Propose events from natural language, produce agendas and meeting summaries, help schedule |
| Files | Summarize/classify documents, suggest metadata and enable permission-aware semantic discovery |
| Presentations | Generate outlines, proposed slide content and notes, revise selected content |

Common provider conformance covers invalid configuration and credentials, discovery, supported and unsupported operations, streaming, cancellation, timeouts, provider failures, isolation, rate limits, concurrency, budget accounting, output and tool validation, unauthorized operations and privacy/egress restrictions. Use isolated deterministic protocol fixtures and verify real providers before declaring compatibility.

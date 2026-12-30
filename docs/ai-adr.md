# ADR 011 — Optional AI and data sovereignty

## Amendment for PRD 0103 (provisional)

> **Provisional, on a branch.** The owner has said that AI belongs to the plugins that offer capabilities, with a company-wide model or, if the administrator approves, a member's own. The owner has not yet approved this text ([question 4 of PRD 0103](../prds/Todo/0103-ai-capability.md)). Until then the original text below is the approved one.

| Point of the original text | Amended to |
| --- | --- |
| `fp_ai` as a service of its own, with an optional profile in Compose and Helm | An ordinary plugin that offers the interface `fp.ai.text-generation`. An administrator installs it, selects it and can replace it by another. Without it nothing in the core changes. |
| Provider admission of ADR 009 for each model service | Connections in the settings of that plugin. The operator's list says which servers the organization runs itself. |
| Work of applications without a member | A grant between two applications ([PRD 0100](../prds/Todo/0100-application-services.md)) that an administrator confirms, for one connection |
| Credentials of the organization, a group or a member | Company connections by the administrator. A member's own model only if the administrator turns it on; it is off after installation. |
| Tools, conversation, retrieval, further modalities | Not part of this step. A model gets no tools and changes nothing. Each later step needs its own PRD. |

These rules of the original text stay as they are: nothing leaves without an explicit choice, no silent change from a local to an external model, no content in logs, keys never reach a browser, access is checked for every request, an administrator can control what a server passes on, and self-hosting does not hide content from its operator.

## Original text

**Owner-approved architecture.** Provide optional, independently deployable fp_ai as a shared capability for first- and third-party plugins. It owns provider/model registration and health, inference routing and streaming, context and policy enforcement, credential isolation, concurrency, timeout/cancel, accounting, budgets, audit, privacy-preserving observability and the optional authorized tool boundary. Reuse ADR 009 provider admission; adapters encapsulate vendor-specific protocols and are independently qualifiable. Identity and resource authorization use ADR 002 and existing platform contracts. An assistant is an optional client of these interfaces. MCP is a separately authorized integration subject to the same policies.

Core Compose and Helm remain functional offline with AI absent, disabled or unconfigured. An optional profile can add fp_ai without requiring a GPU, paid subscription, cloud account, commercial AI provider, internet access for local inference, external license verification, telemetry, advertising or tracking. Keep weights out of core images. Explicit operator actions govern licensed model downloads, local compute and access to separately administered local or remote hardware. Support local-only, approved external-only and mixed installations with organization-scoped routing.

## Trust boundaries

The installation and data owners control export, deletion, retention and admission of outbound destinations. Distinguish three boundaries. Inference providers can see the context sent to them and their actual retention/training terms must be disclosed where verifiable. Tenants require independently enforced isolation at lookup, execution, storage, retrieval and reporting. Installation administrators may control hosts, backups, secrets and observability; self-hosting does not protect content from privileged operators. Keep data portable, independently verify egress behavior, and disclose actual trust and processing limitations to users.

Disable external inference, prompt/response logging and retention, unnecessary inference telemetry, tool invocation and external fallback by default. Submit only explicitly selected authorized context. Apply classification and scoped egress rules to raw inputs, outputs, attachments and embeddings. Usage access conveys no content access. Debug capture requires explicit scoped authorization, audit, retention and deletion. No provider may bypass organization security rules or independently obtain platform access.

## Qualification

Default implementation priority is a controlled local route and generic protocol adapter, then real Ollama and a second independently deployed OpenAI-compatible target. Consider vLLM, llama.cpp, LocalAI, LM Studio, other compatible self-hosted servers and enterprise gateways, then OpenAI, Anthropic, Google Gemini, Mistral, xAI and other conforming external providers through approved adapters or presets. Protocol labels alone do not establish support. Keep a versioned provider/model matrix of tested operations, revisions, limitations, evidence and processing classifications. Ordinary CI needs no paid credentials. [Preliminary contract](../contracts/ai/v1.md) · [AI PRD sequence](../prds/Todo/0060-ai-roadmap.md)

## Foundation impact and open choices

0001 needs no runtime image, secret or network change for this amendment. 0002 defines hierarchical authorization and audited scopes, 0003 validates optional capability/provider/tool declarations, 0004 defines provider-neutral SDK and contribution availability, and 0005 tests absent/disabled behavior. Later work chooses exact provider and model versions/licenses, classification labels and destination approvals, local resource limits, stream limits, reservation/cost policy and approved tool confirmation policy. These choices gate only their consumers. PRD 0001 integration still needs explicit owner approval, and its production gate retains the unresolved vulnerability requirements.

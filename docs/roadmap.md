# Implementation roadmap

All phases are required product scope, not an MVP. SPECIFICATION.md defines complete application functionality and acceptance scenarios A–L. Each phase may contain several independently reviewed PRDs.

0. Architecture (review package prepared): reconcile review amendments, formalize ADRs and manifest, dependency/contract inventory, security/design requirements, traceability, initial compatibility policy, Git and container validation. Resolve only prerequisites for next work; defer unrelated decisions explicitly.
1. Foundation ([PRDs 0001–0005](../prds/README.md#phase-1--runnable-foundation)): deployment bootstrap, identity/authorization, gateway, registry, shell/design system, SDK, audit and lifecycle. Prove actual login, organization isolation, permission checks, dynamic plugin registration and disable/re-enable with a native conformance plugin. Compose and Helm artifacts and tests.
2. Shared services: storage/sharing, events, search, notifications, jobs, realtime and configuration. Contract and security tests including revocation and failure recovery.
3. Native Files, Contacts, Calendar and Mail. Demonstrate optional capabilities, extension actions and real interoperability. Mail transport remains infrastructure; client native.
4. Native document and spreadsheet engines and Documents, Spreadsheets, Presentations, Notes and Wiki. Measure format fidelity and collaboration behavior; no unsupported compatibility claims.
5. Chat, Tasks, Projects, Photos, Forms, Whiteboard and PDF. Native implementations with shared capabilities and design system.
6. Production security, accessibility, performance, upgrade/recovery, backup/restore and all product acceptance scenarios. Evidence for both deployment targets.

Gates per PRD: implementation readiness (approved relevant decisions and testable contracts); verification readiness (environment and test dependencies); release readiness (actual passing applicable tests, documented limitations, human review). No unrelated phase blocks progress; no security gate bypass or unverified release claim. Use explicit states not started, implemented/unverified, verified, blocked. Keep evidence paths, commands and results in STATUS/PRD. Request approval for consequential unresolved decisions, not routine reversible implementation details.

Open PRDs are numbered in the order they will run; see the [execution order](../prds/README.md#execution-order). The [definition of done](decisions.md#definition-of-done-and-sequencing-owner-directed-2026-12-13) moves production gates to PRD 0061 and manual gates to the [owner checklist](owner-checklist.md).

The [ADR 009 inventory](infrastructure-providers.md#roadmap) sequences capability interfaces with their bundled defaults. Add alternate providers through dependent PRDs and behavioral conformance without requiring every alternative for the initial release.

ADR 011 reserves optional AI discovery, policy, secrets, audit and UI contracts in the foundation. Implement AI-01–04 for the bundled local inference route, then dependent management, accounting, SDK/UX and contextual application work. External providers, retrieval, tools, assistant, MCP and new modalities follow their verified prerequisites. [AI PRD sequence](../prds/Todo/0060-ai-roadmap.md)

PRD 0001 is approved for isolated development integration. Follow-on Valkey qualification is independent of 0002 and uses the ADR 010 promotion checklist. Production image vulnerability remediation follows the priority order in the disposition register, independently of unrelated implementation.

## Product delivery tracks

| Track | Priority and work |
|---|---|
| A. Core productivity | Primary delivery. Direct Rust foundation, useful native apps, communications, office editing, complete native suite and product acceptance. |
| B. Developer ecosystem | Public contracts, SDKs, independent repositories and plugin business models, CLI and bounded framework experiments. |
| C. Adoption and deployment | Secure simple profiles, deterministic blueprint/compiler, installation site and offline path, hardware qualification and appliance distribution. |
| D. Advanced capabilities | Optional AI, provider alternatives, retrieval, assistant and MCP in their own dependency order. |

Track B–D milestones support product delivery. Experiments, unqualified alternative providers, optional modalities and appliance work are not prerequisites for unrelated native workflows.

| User-facing milestone | Verification gate |
|---|---|
| First login and native Shell | 0002–0004 integrated login, permissions and accessibility |
| First useful native app | 0005 signed install and full lifecycle with the approved Contacts Starter |
| Household workspace | Core local profiles, verified native workflows and backup/restore; measured deployment on a disclosed target |
| Daily communications | Mail, Calendar, Contacts and relevant notifications/chat with interoperable real services |
| Native office editing | Verified document and spreadsheet semantics, persistence, collaboration and declared format tests; related presentation and writing apps |
| Commercial plugin ecosystem | Independent build/sign/distribute/install, contract tools and reviewed licensing; no central marketplace dependency |
| Optional intelligent workspace | Approved AI capability gates with a local-first inference route and preserved offline ordinary flows |
| Production-qualified full suite | All applicable acceptance scenarios A–L, remediation and approval of security findings, upgrades/recovery and release review |

See the [foundation dependency graph](prd-dependencies.md), [first Rust slice](../prds/Done/rust-qualification.md), [developer/install scopes](../prds/Todo/0053-ecosystem-follow-ons.md) and [licensing evaluation](../prds/Done/ecosystem-licensing.md). Preserve all mandatory applications across the incremental milestones. No milestone implies production readiness.

Owner approved the milestones and Contacts Starter. Follow ADR 015 for the private service fabric and unified ingress. Proceed from Rust audit to the remaining core services and the first native app. Optional mesh, wrapper families and framework experiments remain dependency-scoped.

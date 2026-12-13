# Follow-on provider PRDs

These are planning scopes. Start a dedicated implementation PRD for each approved provider family after the associated bundled default and contract have verified acceptance. A planned provider carries no support claim.

| Order and dependencies | Scope and exclusions | Acceptance and security |
|---|---|---|
| After 0002–0004 identity/provider baseline | Additional OIDC presets, generic SAML and Cloudflare Access gateway adapter, retaining all named ADR 002 providers. Vendor-only APIs stay behind adapter boundaries. | Run common assertion, linking, migration, coexistence and organization policy checks for each implemented adapter. Cloudflare fixtures reject forged gateway assertions and unsigned headers. Document supported account actions. |
| After registry admission and Phase 2 durable contracts | Optional storage pools, derived search engines, cache and event providers. PostgreSQL remains mandatory for relational persistence. | Verify semantic parity and SDK portability without plugin rebuild. Test integrity-preserving migration, authorization, event retry/replay, search filtering, failure recovery and explicit failover. |
| After Phase 2 notifications/jobs and Phase 3 Mail | SMTP and other notification delivery, approved job execution alternatives, IMAP/JMAP integrations and local mail option. | Verify delivery and cancellation/failure semantics, scoped credentials and authorized data transfer. Qualify mailbox migration separately. |
| After Phase 2 storage/observability and consumer media PRDs | Alternate media, malware scanning and observability providers. | Verify limits, quarantine/failure outcomes, telemetry and media data egress and tenant isolation. |
| After production backup/restore and deployment control | External backup destinations and tools, optional approved orchestrator adapters. | Verify encrypted, application-consistent restore with primary IDs and data intact. Prove admission, recovery and audit parity. Keep Compose and Helm supported. |

Each implementation PRD owns configuration schemas, optional feature reporting, compatibility/version scope, test commands and audit/approval paths from ADR 009.

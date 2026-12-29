# PRD — Mail as the FuzzyPeanut application messaging gateway

**Status:** Proposed for implementation and owner review  
**Number:** Allocate the next unused shared PRD number from the live platform index when opening the PR.  
**Owner:** Mail, with a coordinated platform contract change.  
**Primary implementation:** `fuzzypeanut/mail`  
**Platform contracts / integration:** `fuzzypeanut/fuzzypeanut`  
**Classification:** Cross-application feature; the canonical PRD belongs in the platform repository, with a linked implementation entry in Mail.  
**Target:** Independently installable Mail plugin; external-provider mode, Engine A and Engine B through one interface.

## 1. Product decision

Mail is the centralized, policy-controlled email ingress and egress layer for the FuzzyPeanut plugin ecosystem, not merely a user-facing email client.

An administrator must be able to provision or select an address such as `support@example.org` in Mail Administration, select any installed and authorized application that accepts inbound email from a dropdown, select a destination within that application, and enable the route.

After activation, Mail delivers incoming messages for that address to that application without custom changes to Mail for each new plugin. The recipient application interprets the message and creates or updates its own business objects.

Likewise, authorized applications submit outbound correspondence through Mail using an explicitly granted sender identity rather than implementing their own SMTP clients, managing mailbox passwords, or operating an independent delivery queue.

Examples:

| Address | Destination application | Destination within application | Application behavior |
| --- | --- | --- | --- |
| support@example.org | ProjectThingy (work management plugin) | Customer Support | Create or update support tickets |
| bugs@example.org | ProjectThingy | Engineering | Create bug reports |
| it@example.org | ProjectThingy | Internal Helpdesk | Create service requests |
| sales@example.org | CRM | Inbound leads | Create or update lead records |
| invoices@example.org | Accounting | Accounts Payable | Create invoice intake records |
| resumes@example.org | Recruiting | Applicant intake | Create applications |
| security@example.org | Incident management | Restricted incident queue | Open or update incidents |

These names illustrate a generic contract. No named third-party application is a prerequisite. Mail must not contain ticket-specific, CRM-specific, accounting-specific or other application-domain logic.

## 2. Existing decisions and source of truth

Read the current `AGENTS.md` in both repositories and reconcile this PRD with the live versions of the following before coding:

- [Platform PRD 0058 — Integrated mail hosting](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/prds/Todo/0058-integrated-mail-hosting.md): optional self-hosted mail and existing external-provider client independence.
- [Mail PRD 0093 — Two hosting engines behind one interface](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0093-mail-hosting-engines.md): owner-approved two-engine model, private binding, configuration revisions, leases, isolation, durability, hardening, licence and exposure gates.
- [Mail PRD 0094 — Engine B starts from Mailhold](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0094-mail-engine-b-from-mailhold.md): Mailhold is the source for the independent native Rust engine, not a third product; parity and import gates remain.
- [Mail PRD 0076 — Address rewriting, maps and routing](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0076-mail-address-rewriting-maps-and-routing.md), and the adjacent 0075, 0077, 0079, 0085 and 0089 PRDs: SMTP acceptance, durable queue, storage, automation and extensibility in Engine B's roadmap.
- [ADR 009 — Replaceable infrastructure capabilities](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/docs/infrastructure-providers.md) and the [plugin manifest contract](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/contracts/plugin-manifest.md): signed interfaces, admission, selection, authorization, versioning and portability.
- [PRD 0054 — Capability provider administration](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/prds/Todo/0054-capability-provider-administration.md): availability and approved provider binding.
- [Mail scheduling delivery contract](https://github.com/fuzzypeanut/mail/blob/main/prds/Done/mail-calendar-delivery.md) and Mail PRDs 0062–0065: existing authenticated send path, idempotent operations, durable submissions, send authority, ambiguous SMTP outcomes and delivery isolation.
- Platform 0052: independently packaged application repositories; no mirroring code into the former internal Mail implementation.
- Platform 0066, Mail 0067, platform 0095 and the active ARM64 qualification pause: settings, blocking, release and architecture policy.
- [Live shared PRD index](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/prds/README.md) and [Mail PRD index](https://github.com/fuzzypeanut/mail/blob/main/prds/README.md).

Existing documented capabilities do not by themselves establish generic autonomous workload-to-workload email delivery or a multi-destination catalog. Specifically, the Calendar integration is member-initiated; it is not a precedent for impersonating that member in a background plugin worker. The Registry's normal capability binding selects one provider for a capability per organization. A single global receiver capability with a normal single-provider binding is insufficient to implement an administrator's dropdown of multiple independently installed recipients.

This PRD proposes the required new behavior. It does not assert that the contract or engine integrations already exist. Do not weaken or bypass existing gates, infer missing owner approvals, or change the decisions in 0093/0094 to make this feature easier. Follow the prevailing repository state if files moved after this draft.

## 3. Non-goals

- A third hosting engine, second Mail product, separate SMTP gateway service, or new mandatory broker.
- Separate SMTP/IMAP stacks within downstream plugins.
- Making hosted mail a dependency for users of external mail providers.
- An arbitrary HTTP webhook destination, a URL field in the routing UI, or plugin access to the private engine network.
- Exposing Postfix, Dovecot or Rspamd configuration syntax to application developers or administrators.
- Implementing Microsoft Exchange, an unrelated mail hosting product, or a complete replacement of Engine A as part of this increment.
- A specific ticketing or accounting application; use a conformance receiver to prove the generic feature.
- Approving any licence exception, public listener, production exposure, release, engine migration or destructive operation by virtue of this PRD.

## 4. Architecture

### 4.1 Single Mail-owned integration layer

```text
                         MAIL SOURCES
  External provider         Hosted Engine A         Hosted Engine B
  IMAP synchronization      Postfix / Dovecot /      independent Rust
                             Pigeonhole / Rspamd     native mail engine
          |                          |                       |
          +--------------------------+-----------------------+
                                     |
                 Mail-owned canonical intake and policy
                       (durably accepted messages)
                                     |
                      recipient routing + durable jobs
                                     |
              authenticated platform application delivery
                  /                  |                   \
          ProjectThingy             CRM               Accounting
                      (independent plugins)

  Authorized plugins -> Mail outbound submission capability
      -> Mail durable send pipeline -> selected account / engine
      -> SMTP delivery, status and reconciliation
```

All three sources converge on one common dispatch implementation. The active engine must be invisible to consuming applications. Engines retain their existing transport, storage, filtering, configuration, security and protocol responsibilities; they do not own plugin endpoint discovery, routing permissions, application response handling or business-domain logic.

The Mail PostgreSQL schema owns route configuration, canonical intake/recipient mappings, delivery operations, status, retries, and audit references. Use the platform's approved storage and durable jobs/event facilities where appropriate; do not require new infrastructure or bypass owning service boundaries. The raw email remains Mail-owned; downstream applications own the business records intentionally created from authorized delivery. Copies of business data are allowed only for the purpose and scope of the approved route; no bulk mailbox replication.

### 4.2 External providers / no hosting engine

The default installation continues operating with neither hosting engine present.

An administrator selects a shared or designated existing Mail account/mailbox or an externally provisioned dedicated address, and explicitly enables a route for that intake source. Use the existing authorized IMAP synchronization path and the existing SMTP submission pipeline for outbound. The administrator supplies or provisions the external address using their provider; never claim to create an external mailbox or alias absent a separately approved provider provisioning contract.

Receipt is determined by the trusted account/source and reliable recipient information available from that provider. Do not infer delivery to a routing address merely because it occurs in a spoofable To/Cc header. If envelope recipient metadata is unavailable, require a dedicated mailbox or another verified, unambiguous routing source. Never route every personal mailbox or reinterpret historical mail on activation.

A route can operate unattended only with explicitly approved, revocable account and workload authority. Existing member-owned account rules remain in force until that scoped background authority is implemented and qualified. Loss of account authority or synchronization capability suspends the route. Do not use the administrator's browser, replay a member token, or assume continued access after a user leaves.

### 4.3 Engine A — existing reference programs

Engine A remains the optional, pinned, separately deployed Postfix transport, Dovecot CE/Pigeonhole mailbox/protocol/filtering and Rspamd security/scoring stack defined by PRD 0093. Mail remains the sole configuration authority.

- Provision verified hosted domains, local recipient addresses and aliases through existing Mail-owned hosting state and authorized engine configuration revisions.
- Provide a Mail-owned durable local intake endpoint or protected routing mailbox/spool for application-routed deliveries, chosen using the existing engine interface and qualified operations. Prefer reusing a supported durable delivery path over teaching the transport about plugin topology.
- Preserve original envelope recipient, authenticated provenance, accepted-message identity, security verdict and canonical local recipient mapping across the Engine A boundary. Strip or distinguish untrusted copies of internally asserted metadata.
- Use typed, allow-listed configuration generated by Mail. Add any necessary engine interface methods, configuration identifiers, fixtures and renderer checks through 0093 and its existing revision/lease mechanism; do not add arbitrary command execution, config fragments, HTTP callbacks, direct SQL maps to downstream apps or scripts with plugin addresses.
- Only approved local recipients enter the applicable durable path. Rspamd and the configured acceptance/quarantine policy remain authoritative; reject/defer at SMTP when existing policy requires it.
- Plugin downtime is not a reason to lose an already durable accepted message. Use local durable queuing and asynchronous application delivery, rather than making a public SMTP session depend on plugin health.
- Outbound application mail uses Mail's existing durable send path with an approved hosted sender identity, through Engine A's normal authenticated submission/transport path.
- Do not publish, bundle or expose Engine A workloads until the existing digest lock, licence, hardening, qualification and owner gates permit it.

### 4.4 Engine B — standalone native Rust engine

Engine B is the independent native Rust hosting implementation inside the Mail application boundary, using the owner's Mailhold contribution as directed by PRD 0094 and implementing the agreed 0072–0092 parity roadmap.

It must provide the same canonical durable recipient intake and submission semantics through the same internal Mail engine interface. Hook the native engine's authenticated, policy-checked acceptance/local-delivery boundary into Mail's common dispatcher; use the native queue/store and SMTP submission path. Do not embed or shell out to Postfix, Dovecot, Rspamd or another third-party runtime daemon as a requirement of any native component.

- Integrate with the native engine's durable acceptance, recipient routing, queue, mailbox delivery, filtering and policy interfaces. Do not create a separate Rust email engine just for plugins.
- Derive destination selection from Mail's same authorized route records; do not implement a second application routing policy in the native engine.
- Persist accepted messages and recipient identities before acknowledging upstream acceptance. Follow 0077/0093 durability and migration guarantees.
- Preserve one canonical message/recipient delivery identity across retries, restarts and an authorized Engine A-to-B state migration.
- Use Engine A and the existing parity transcript framework as the reference oracle for the shared hosting semantics. Same routing contract, same browser UI, same downstream plugin package and same conformance scenarios on both engines.
- Implement native-only functionality as its existing prerequisites are qualified. Preserve the approved incremental replacement/mixed-engine model if present; no silent engine failover or dual dispatch. Report Engine B as unqualified until tests pass on the real Rust engine.

No engine-specific fields belong in the receiving plugin's portable contract.

## 5. Platform application delivery contract

### 5.1 Discovery and admission [ROUTE-01]

A plugin can opt in to inbound email delivery via a signed, versioned declaration conforming to a platform-owned receiver interface. Mail lists eligible active plugins for the current organization and queries their approved destination catalog.

The mechanism must support multiple receivers concurrently. Use existing authorized extension-point/discovery/routing mechanisms if they satisfy the requirements; otherwise add the smallest compatible platform contract, Registry/Gateway support and generated SDK changes necessary. A normal single-provider capability selection must not be repurposed as a global lookup, and a plugin must not self-authorize based on its declaration.

The approved logical shape is:

- Mail provides the generic outbound submission service and owns the canonical delivery-routing policy.
- An application declares a compatible inbound receiver implementation under its own package identity, bound to its declared route and signed contract; it need not depend on a particular engine.
- Registry/admission verifies interface compatibility, route and permission ownership, approved artifacts and activation, and exposes an authorized catalog of all eligible receiver registrations.
- Mail chooses an explicit receiver by canonical plugin ID, compatible receiver version and an opaque destination ID. Persist the release/binding decision or equivalent versioned identity according to the platform contract; upgrades, rollbacks and incompatibility cause revalidation, not implicit retargeting.
- The receiver lists only destinations the configuring administrator can grant for the specific organization. Destination metadata has an opaque stable ID, human-readable label, capability version, availability, supported limits and required grant.
- Disabled, suspended, uninstalled, unauthorized, incompatible or unqualified receivers are not selectable as active destinations. Existing mappings show the reason and retain their held work.
- No registration requires a source code change in Mail. Provide SDK examples and a minimal test receiver generated from the standard plugin model.

Use the live manifest schema and owned-namespace rules. Exact capability IDs, wire paths, fields and authorization grant names in the eventual implementation are to be defined in the versioned contract and validated against Registry. This PRD deliberately does not invent existing API paths.

### 5.2 Scoped background authority [ROUTE-02]

Automated delivery requires a platform-authorized, organization-bound workload/service principal and narrowly scoped grant established during route activation. Use supported workload Identity, Gateway and Authorization semantics; if the platform does not yet support this call or grant pattern, implement and qualify the matching platform contract before enabling autonomous dispatch.

- Authenticate both workloads using the platform's approved credential mechanism. No copied user credentials, long-lived browser tokens, trust in client-supplied tenant claims or unrestricted service credentials.
- The activation ceremony verifies the administrator's Mail account/domain/routing authority, target destination grant, and operator ceiling. Authorization must govern actual message delivery, not merely access to a settings screen.
- Bind authority to organization, source/mailbox or routed address, exact destination plugin and destination resource, direction, permitted data and limits. An outbound sender grant is separate from an inbound grant.
- Mail revalidates active grants, destination eligibility, current route and policy before every delivery attempt; the receiver independently authorizes the caller, grant and destination before reading content or creating records.
- Permission revocation, disablement and route edits prevent new unauthorized operations within existing policy deadlines. Work that cannot be proven authorized is held, not rerouted or deleted. Recheck authority for attachment retrieval separately.
- Do not transport through a generic user-supplied URL, open network egress, direct service IP, another application's database or unauthenticated event payload. An ordinary platform event may carry an opaque delivery reference, not email contents, and is never itself authority to fetch/process them.

### 5.3 Inbound operation [ROUTE-03]

Publish an OpenAPI contract and generated SDK types. The following is a proposed semantic shape, not an existing endpoint:

| Field | Meaning |
| --- | --- |
| deliveryId | Stable globally opaque identifier for one logical destination delivery; reused for retries |
| messageId | Canonical opaque Mail message reference; distinct from RFC Message-ID |
| routeId / routeRevision | Authorized mapping and the revision that selected it |
| destinationId | Opaque receiver-owned resource ID |
| receivedAt | Canonical ingestion timestamp |
| envelope | Validated permitted envelope sender and recipient metadata; unknown fields explicitly absent |
| headers | Bounded permitted headers, including optional RFC Message-ID, References and In-Reply-To |
| security | Trusted Mail filtering/authentication verdict and applicable provenance, never a sender identity grant |
| content | Bounded permitted subject/body representations, or scoped content references |
| attachments | Opaque authorized references, filename/media type/size/digest as appropriate |
| correlation | Optional opaque conversation or prior correspondence reference scoped to the route |

Prefer scoped references and bounded reads over embedding large bodies or attachments in jobs/events. The receiver may persist necessary normalized business data pursuant to its grant, but must not be able to enumerate the mailbox, retrieve other messages, request arbitrary file paths or access remote content automatically.

The receiver responds only after committing its own durable inbox/deduplication record and business event or business object atomically. Acknowledgment includes deliveryId, disposition, and an optional opaque receiver reference (for example, ticket ID) authorized for exposure. Results distinguish durable accepted, already accepted, retryable failure, permanent rejection, and unauthorized/unavailable. A network timeout is not a refusal or proof of success. Sanitize and bound all exposed diagnostics.

A reference receiver must handle message ingestion without relying on a Mail-specific class hierarchy or knowledge of which hosting engine is active.

### 5.4 Outbound operation [ROUTE-04]

Extend the existing Mail submission pipeline, not a parallel SMTP service. Publish a generic versioned sending capability with:

- Discovery of sender identities authorized for the requesting application and organization.
- Durable submit with caller-provided stable operation ID, allowed sender identity, recipient(s), subject, bounded normalized content or permitted references, attachments, optional reply correlation and scheduling if already supported.
- Status lookup, cancellation where safe, and deliberate resubmission under existing Mail state semantics.
- Per-application, per-route/account and per-organization rate/size/recipient ceilings; audited explicit outbound grants.
- Reply support through Mail-owned message references and allowed thread metadata, preserving Message-ID, In-Reply-To and References as appropriate. No plugin may choose an arbitrary envelope sender, impersonate a member or set restricted transport/authentication headers.

Separate interactive submissions made under a member's authority from autonomous plugin-originated submissions under an approved workload grant. Both must be subject to the same effective sender permissions, revocation policy, anti-relay controls and transport security. An inbound route granting delivery into a service desk does not grant arbitrary access to send as its address.

Return durable status identifiers. The caller may retry request submission with the same idempotency key and same canonical payload digest without creating another queued email; conflicting payload reuse is rejected. Preserve Mail's existing `relayed` meaning (accepted by the submission server, not proof of final delivery), `failed`, `unknown` and deliberate resubmission rules. An ambiguous SMTP acceptance must never cause automatic retransmission. Do not claim delivery receipts or DSN support unless qualified by the existing engine/client pipeline.

Preserve the existing Calendar scheduling contract and member-initiated behavior; it may reuse internals but must not be silently migrated to a broader privilege model.

## 6. Administration and end-user experience [ROUTE-05]

Add a native page in Mail Administration for **Application email routing**. Use existing Shell settings, permission checks and the public design system.

An administrator must be able to:

1. Select a verified hosted domain and create an address or alias, or choose an externally provisioned mailbox/source.
2. Select delivery mode: normal mailbox only, application plus mailbox copy (default when choosing an app), or application-only.
3. Select an eligible installed application from a dropdown populated at runtime.
4. Select one of that application's authorized destinations (for example, Customer Support or Engineering).
5. Review exact source, destination, scope, permitted data, retention and optional independent sender grant.
6. Test connectivity and send a synthetic, conspicuously labelled test message to an approved test destination.
7. Activate the route and see the active revision, pending/failed changes, delivery counts, last success, backlog and actionable errors.
8. Pause, resume, edit or remove the route; inspect and replay held/failed delivery under permission, with duplicate warnings when the outcome is ambiguous.

Address provisioning through either hosted engine must use the same native UI and 0093 revision confirmation. External-provider mode must clearly indicate that the address is externally provisioned. An application-only route still has durable custody and quarantine/retention in Mail even if no human Inbox copy is shown. Do not delete the only copy as a side effect of routing.

Initial scope: exactly one application destination per route, plus an optional ordinary mailbox copy. Aliases, independently routed envelope recipients and approved groups retain their existing semantics; automatic fan-out to arbitrary multiple apps from a single rule is not needed initially. A failed app delivery must not remove or duplicate the ordinary mailbox copy.

Provide a route detail page exposing metadata and states only to authorized administrators. Viewing raw email content requires distinct explicit source access. Never show inaccessible application destination names or content in list, diagnostics or status responses.

## 7. Durable processing and failure behavior [ROUTE-06]

- Define canonical source receipt identity and recipient-level delivery identity. Mail records accepted intake, resolved authorized destination/revision and dispatch intent durably, with transactionally consistent cursor/receipt acknowledgment and outbox or equivalent replay mechanism. Account for each recipient separately; a multi-recipient SMTP transaction can feed different authorized routes.
- Engine A may already have accepted responsibility before Mail consumes its durable local copy. Preserve the existing accepted custody until Mail commits a recoverable intake; never acknowledge or remove that source copy prematurely. In Engine B, reuse its durable recipient acceptance boundary. External IMAP cursor advancement must not lose a selected message across a restart.
- Deduplicate reprocessing with stable, tenant-scoped source identifiers and unique constraints. For IMAP use the existing account/folder/UIDVALIDITY/UID semantics and canonical reconciliation; do not treat UID changes, RFC Message-ID or raw-body hashes alone as proof two separately received messages are the same. Document ambiguous re-ingestion behavior and preserve evidence.
- Use at-least-once dispatch plus receiver-side idempotency. Do not claim network-level exactly-once delivery; the conformance target is one durable business effect per logical delivery ID, including concurrent calls, crash after receiver commit and lost response.
- States must distinguish waiting for authorization/binding, pending, dispatching, accepted/acknowledged, retryable failure, permanent rejection, quarantined/held and dead-lettered (use prevailing Mail naming where possible). Ambiguous receiver outcome is resolved by retrying the same idempotent operation or authorized status reconciliation rather than creating a new operation.
- Bound timeouts, exponential backoff/jitter, concurrency, attempt budgets, per-route and per-org queue sizes, payload and attachment sizes, and storage retention. A slow, disabled or poisoned destination must not starve other routes or normal Mail.
- If the receiver is unavailable, retain accepted work in a hold/backlog; expose delivery status and operator alerts. On exhausted retry budget enter an explicit dead-letter state with safe replay. Never silently discard an accepted message.
- Stop new deliveries under an obsolete/revoked route revision as required by current policy. Do not apply a newly configured destination to old pending work automatically. Authorized operator review/reassignment must be explicit, audited, and protect against a late acknowledgment from the original destination.
- Replay normally preserves deliveryId. An intentional delivery to a different authorized destination is a new logical operation with lineage, never a silent mutation of the original delivery.
- Admission/backpressure honors engine acceptance limits. Hosted SMTP may temporarily defer before acceptance when a durable custody guarantee cannot be met; once a message was accepted, recovery must preserve it. External-provider mail stays in the source until the qualified intake/cursor contract permits progress.
- Do not generate backscatter or automatic replies to spam, null reverse-path, DSNs or bulk/automated messages by default. Detect inbound/outbound routing loops using Mail-owned correlation and bounded policies; enforce recursion limits and prevent automatic reply storms, including loops through multiple applications.
- Define backup, restore, export, reconciliation and retention for routing state, queue, receiver deduplication window and scoped content references. Engine replacement preserves in-flight Mail-owned operations and cannot accidentally dispatch from both engines. Respect 0093/0094 migration and parity gates; no automatic engine migration is authorized.

## 8. Security, privacy and observability [ROUTE-07]

Threat model: hostile external senders, spoofed envelopes/headers, malformed MIME, compromised or malicious plugin, confused deputy, stolen or revoked route grant, cross-tenant data access, attachment traversal, SSRF via message content, replay, queue exhaustion, and automatic email loops.

Requirements:

- Route only by canonical accepted source and trusted envelope/recipient mapping. Email sender, display name, SPF/DKIM/DMARC results and thread headers do not establish a platform identity or grant access. Receiver-owned authorization governs ticket/customer correlation and changes.
- Apply the effective Mail blocking, filtering, abuse, retention and quarantine policy before application dispatch. A quarantined or rejected message is not exposed as normal work; an authorized release enters the same canonical idempotent path. Unknown or unavailable mandatory checks defer/fail closed.
- Sanitize HTML, validate MIME, cap decompressed/decoded sizes, prevent archive bombs and unbounded nesting, prohibit active rendering/tracking requests, and use approved attachment scanning and quarantine policy. Preserve legitimate text and attachments within bounds; unknown/blocked types receive explicit treatment.
- Separate route manage, source read, status/diagnose, test, replay, sensitive content access and outbound send authority as appropriate. Server ceilings, organization policy and personal permissions may narrow but never broaden higher-level restrictions or operator network/secret policy.
- Apply tenant-scoped keys and predicates; prevent cross-tenant route lookup, delivery, reply correlation, replay, content references and diagnostic disclosure. Do not trust caller-supplied organization, route or sender claims.
- Do not log addresses, subjects, bodies, attachments, credentials, tokens or untrusted error strings. Use opaque organization/route/delivery/operation identifiers and stable error codes; append-only content-free audit records for changes, activation, grants, revocation, test, replay, routing and sending outcomes.
- Provide bounded metrics for delivered/held/retried/failed counts, backlog, age, latency, rate limits and processing health. Avoid high-cardinality content-derived labels and personal data. No external telemetry or AI processing of content.
- Maintain existing mTLS, egress restrictions, no open relay, deployment hardening, secure configuration delivery and release scan/licence gates.

## 9. Requirements and acceptance matrix

A requirement is not done until its linked real test evidence passes. Report independently by mode: external provider, Engine A, Engine B. A test-only adapter or mock may prove unit behavior; it cannot certify an engine.

| ID | Required result | Minimum executable evidence |
| --- | --- | --- |
| ROUTE-01 | Generic receiver discovery and versioned contracts | Install two different signed receiver plugins in one org; both appear in dropdown; compatible destinations selectable, unauthorized/inactive/incompatible ones not. Add a third without changing Mail. Validate signed declarations and generated SDKs. |
| ROUTE-02 | Authorized autonomous delivery | Actual platform Identity/Authorization and scoped workload paths, no active member session. Verify unauthorized caller, missing grant, expired/revoked proof, wrong route, disabled plugin, cross-org call and spoofed caller fields fail closed. |
| ROUTE-03 | Canonical inbound handoff | Real SMTP or approved external mailbox message reaches the selected receiver with authorized text and attachment reference; duplicate retries produce one effect; malformed metadata and oversized input refused. |
| ROUTE-04 | Generic outbound | Receiver submits a reply using an approved sender, through the same Mail queue; capture actual SMTP in a test peer. Duplicate request creates one submission; different payload conflicts; unauthorized From denied; hang after DATA yields existing ambiguous state and no automatic resend; existing Calendar tests still pass. |
| ROUTE-05 | Real Mail admin workflow | Browser from Mail Administration creates/selects address, chooses plugin and destination, reviews/grants/activates, sends synthetic mail test, observes status, holds and replays after failure. All controls real; no direct DB seed replacing user flow. |
| ROUTE-06 | Durable asynchronous dispatch | Kill process after accepted source receipt, after durable job commit, after receiver commit before acknowledgment, during retry and after restart; ensure no accepted work is lost and one business effect per ID. Concurrent/replayed messages, multi-recipient routing, disabled/reassigned route and isolated slow receiver tested. |
| ROUTE-07 | Security and privacy | Two orgs, malicious sender and plugin, spoofed headers, expired grant, quota/storage full, malformed MIME, oversized attachment, quarantined message, malicious HTML, mail loop and revoked attachment reference. Audit/log inspection demonstrates no message content or secrets. |
| ROUTE-08 | External provider independence | Real disposable IMAP/SMTP peer, hosted engines absent. Existing source selected and routing succeeds without public hosting or separate plugin mail credentials. UID replay/reconciliation cases and explicit missing recipient metadata behavior. |
| ROUTE-09 | Engine A parity | Qualified pinned real Postfix/Dovecot/Pigeonhole/Rspamd stack, native Mail administration, verified hosted address, SMTP intake and outbound through existing engine. Confirm normal mailbox, mailbox+app and app-only behaviors, policy enforcement, source durability, route configuration revision and engine recovery. |
| ROUTE-10 | Engine B parity | Same black-box contract, UI and signed receiver fixtures against the real independent native Rust engine, without reference program runtime dependencies for the native parts. Run the existing transcript/oracle cases, migration/cutover with pending deliveries, separate per-engine evidence. |
| ROUTE-11 | Operational resilience | Disposable Compose and Helm deployments, signed package installation, backup/restore of pending/dead-letter operations and dedupe data, route lifecycle changes and controlled upgrade. Report measured throughput, p95 latency, retry/backlog age and bounded usage under a multi-tenant load. |
| ROUTE-12 | Regression / release | Preserve normal Mail client, sharing, blocking, current send authority, Calendar scheduling, packaging, compatibility and release gates. No public listener, engine image, native code import or stable artifact outside the existing approvals. |

### Reference end-to-end acceptance scenario

In a disposable environment, install Mail and a minimal signed receiver called ProjectThingy Test (or an equivalent generic fixture). The fixture has two destinations and a durable ticket-like record store.

1. As an authorized administrator, create `support@example.test` in hosted Mail (or select the pre-provisioned external mailbox). Select ProjectThingy Test and its Support destination. Activate both application delivery and mailbox copy.
2. Send an email with subject, plain-text body and attachment from a synthetic external peer.
3. Verify that Mail accepts custody, the selected application creates one record, and Mail displays the acknowledged status. The authorized mailbox copy is still readable.
4. Submit an authorized reply from the receiver using `support@example.test`. A synthetic SMTP peer receives it; no application SMTP credentials or transport are configured.
5. Send another message in that conversation; the fixture associates it with the same record when its own authorized correlation policy permits. Spoofed thread headers cannot reveal or change another record.
6. Stop the receiver and send more email. Mail retains the pending messages and unrelated routes/ordinary mail continue working.
7. Restore the receiver; pending deliveries arrive without duplicating prior records, including a purposely dropped acknowledgment.
8. Disable the route/grant; subsequent attempts are held or denied as policy dictates. Verify no cross-organization delivery when an identically named receiver exists in another organization.
9. Repeat with external-provider-only mode, then with each qualified hosted engine using the same downstream plugin bytes and contract. Demonstrate no engine-specific changes to the receiver.

Use synthetic mail and domains; keep all listeners private except a separately owner-approved qualification deployment already governed by PRD 0058/0093.

## 10. Implementation order and repository coordination

Do not block the useful external-provider slice on Engine B's complete native parity. Conversely, do not mark either engine supported without its actual conformance evidence.

**Increment 1 — Contract and one real vertical slice**

- Recheck live contracts, decide the smallest compatible multi-receiver discovery and scoped background authority mechanism, and publish versioned OpenAPI/manifest extension/SDK changes where necessary.
- Build authorized route administration, one dedicated existing external mailbox source, Mail-owned durable dispatcher and a signed generic receiver fixture.
- Prove actual email-to-record and authorized reply, with no active user session, on the isolated external-provider stack before broadening scope.
- If the required platform grant/binding does not yet exist, implement the necessary platform changes rather than faking worker authority. Track those dependencies explicitly and continue independent implementation/test work.

**Increment 2 — Engine A**

- Extend 0093's shared interface and existing qualified pinned engine adapter/configuration as needed; prove native address provisioning and common dispatch in the real Engine A harness on Compose and Helm.
- Reuse Mail's intake/dispatch/outbound infrastructure. Add reference transport transcripts and retain all existing licence/deployment/security gating.

**Increment 3 — Engine B**

- Carry the same internal interfaces and conformance criteria into the 0094 import/qualification and 0075–0079 routing/queue/storage roadmap, with relevant 0085/0089 cross-references.
- Integrate the actual native Rust intake and outbound path as those components become eligible. Prove parity using the same receiver and mixed/cutover checks where authorized. Do not build a replacement engine in this PRD or shortcut the Mailhold origin/licence requirements.

**Increment 4 — Complete qualification**

- Expand security, failure injection, performance, restore, signed installation and compatibility coverage; document practical operator and plugin developer usage.
- Keep each mode's support visibly accurate. If a later native engine dependency remains open, track it as an explicit separately owned gate or child PRD and keep the parent requirement open until complete; never represent a mock as support.

### Repository ownership

- Platform repository: canonical cross-application PRD, shared numbering/index, platform-owned receiver interface and any necessary manifest/Registry/Gateway/Identity/Authorization/SDK changes, and cross-plugin integration fixtures.
- Mail repository: Mail-owned route settings/state, common dispatch, outbound submission capability, native admin UI, engine adapter integration, Mail migrations, Mail tests, operator/plugin documentation and linked implementation entries.
- Receiver fixture: use the platform's existing signed compatibility fixture conventions; real applications independently adopt the contract.
- Link, do not duplicate, the canonical PRD. No modifications to former internal Mail code or unrelated application repositories. No direct cross-service DB/queue access.

## 11. Definition of done / Claude handoff

1. Allocate the next free shared PRD number at execution time, create a PRD branch, and register it in the current platform index with the appropriate Mail reference. Preserve the current release and PRD execution order; flag any sequencing conflict rather than silently changing owner commitments.
2. Read current source, contracts and tests first; enumerate which existing components will be reused and trace every missing prerequisite to an owning PRD or implementation branch.
3. Implement independently testable increments, signed-off commits and feature branches/PRs; no direct implementation commits to main. Coordinate cross-repository contract changes before consumers move pins.
4. Keep all builds and tests in pinned containers, preserve dual architecture design with the current owner-approved pre-1.0 ARM64 pause, and execute AMD64 qualification without weakening release evidence.
5. Add a requirement-to-test evidence matrix, real commands/results, explicit limitations by engine, operational documentation and a minimal developer example. Include signed install, upgrade, failure recovery and security regression evidence.
6. Never claim an engine is supported or a test passed merely because a mock, fixture or schema check succeeded. Never publish a hosted engine, use real production mail or enable public listeners without the required separate approvals.
7. The feature succeeds when Mail Administration can route email to a newly installed conforming plugin without changing Mail's source, and that plugin can send authorized correspondence through Mail without knowing which engine or external provider supplied transport.

**Product principle:** Mail owns email. Plugins own the business meaning of email. Whether the operator uses an external provider, Engine A or the standalone Rust Engine B must be an implementation choice, not a downstream application dependency.

# PRD 0099 — Mail as the FuzzyPeanut application messaging gateway

Status: **Proposed; not started.** For after 1.0.0. It waits for [0098](0098-background-access.md), for the platform contracts under [section 5](#5-platform-application-delivery-contract), and for the [owner's answers](#12-questions-for-the-owner). Engine B is on hold by the owner since 2026-12-27, so ROUTE-10 can not be met now.

**Repositories:** this is the canonical text. The platform repository owns the contracts between applications. Mail owns the routes, the delivery, the sending and the pages, and links here from [its index](https://github.com/fuzzypeanut/mail/blob/main/prds/README.md).

**Modes:** external mail provider, Engine A and Engine B, with one contract for the receiving application.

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

Read `AGENTS.md` in both repositories and the current text of these before coding:

- [0098](0098-background-access.md), background work follows a member's current access: the first check that a workload makes without a member's request. Must be finished first.
- [0054](../Done/0054-capability-provider-administration.md) (done), one provider for each capability and organization, and [0042](../Done/0042-cross-app-contextual-actions.md) (done), contextual actions.
- [0066](0066-settings-levels.md) and Mail [0067](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0067-mail-settings-and-blocked-senders.md): settings levels, organization records and blocked senders. Both are in progress.
- [Mail scheduling delivery](https://github.com/fuzzypeanut/mail/blob/main/prds/Done/mail-calendar-delivery.md) and Mail 0062 to 0065 (done): the send path, idempotent operations, [send authority](https://github.com/fuzzypeanut/mail/blob/main/prds/Done/0064-mail-send-authority.md), uncertain SMTP outcomes and delivery isolation.
- [0058](0058-integrated-mail-hosting.md), the charter for optional hosted mail, and Mail [0093](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0093-mail-hosting-engines.md), two engines behind one interface. Engine A runs in the test harness only, and nothing is deployed.
- Mail [0094](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0094-mail-engine-b-from-mailhold.md) and the Engine B roadmap 0072 to 0092, with [0076](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0076-mail-address-rewriting-maps-and-routing.md) for routing: on hold.
- [ADR 009](../../docs/infrastructure-providers.md), the [plugin manifest](../../contracts/plugin-manifest.md), the [Registry handoff](../../contracts/registry/handoff-v1.md) and the [security baseline](../../docs/security.md).
- [0052](0052-component-repositories.md): Mail's code lives only in its own repository. [0061](0061-foundation-release-qualification.md) and [0095](0095-stable-releases.md): release gates, and Linux AMD64 only until 1.0 ([#246](https://github.com/fuzzypeanut/fuzzypeanut/issues/246)).
- The [shared index](../README.md) and the [Mail index](https://github.com/fuzzypeanut/mail/blob/main/prds/README.md).

What the code does today, and what follows from it:

| Today | Consequence |
| --- | --- |
| An application calls another one from the member's browser, with the member's session, through the Gateway. The Gateway accepts a session or a connected device's credential, not a workload. On Kubernetes a workload reaches only DNS, PostgreSQL, Authorization and Audit, and only the Gateway and the activator reach it (`platform_egress` in `components/deployment-controller/src/executor.rs`). | Mail can not call a receiver without a member, and a receiver can not call Mail. This needs a platform contract ([5.2](#52-scoped-background-authority-route-02)). |
| A capability has one provider for each organization. | It fits sending through Mail. It does not fit a list of receivers ([5.1](#51-discovery-and-admission-route-01)). |
| The manifest can declare events, but no component publishes or consumes one. There is no shared job service. | Mail keeps its own durable work in its PostgreSQL database, as it does for sending. |
| Every Mail account, hosted mailbox, submission and audit record belongs to a member. Synchronization and sending stop when the owner may no longer use Mail, and after 30 days without a request of theirs (15 minutes for a hosted mailbox). | A route on a member's mailbox stops with that member. See [question 1](#12-questions-for-the-owner). |
| Mail's Calendar integration acts only on a member's deliberate action. | It is no precedent for a worker that acts as a member. |

This PRD proposes new behavior. It does not claim that any of it exists. It changes no decision in 0093 or 0094, lifts no hold and weakens no gate.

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

The Mail PostgreSQL schema owns route configuration, canonical intake/recipient mappings, delivery operations, status, retries, and audit references. It needs no new infrastructure and no shared job or event service, and bypasses no service boundary. The raw email remains Mail-owned; downstream applications own the business records intentionally created from authorized delivery. Copies of business data are allowed only for the purpose and scope of the approved route; no bulk mailbox replication.

### 4.2 External providers / no hosting engine

The default installation has no hosting engine, and this mode comes first.

- **Source.** An administrator selects a mailbox that exists at the provider. Mail never claims to create an address there. Which mailboxes qualify is [question 1](#12-questions-for-the-owner). Mail never routes a member's mailbox without that member's consent.
- **Recipient.** Mail stores only the To and Cc headers (`src/mime.rs`, `src/sync.rs`). IMAP gives no envelope recipient, and headers such as Delivered-To differ by provider and can be forged. So one route takes the whole Inbox of one dedicated mailbox. An address that shares a mailbox with others can not be routed in this mode.
- **Intake.** Use the existing synchronization. New Inbox mail is taken after the blocked-sender check of 0067 and before the owner's rules can move it. Mail in Junk is not routed. As for rules, the first synchronization and a changed UIDVALIDITY start nothing, so activation never sends old mail.
- **Own copy.** Mail's message store is a cache: it follows deletions at the provider, drops a folder when its UIDVALIDITY changes, removes content by retention and does not keep messages over 4 MiB. Intake therefore stores its own copy of the message in the transaction that records the delivery.
- **Application only.** Mail leaves the message at the provider. It means that no member has access to the mailbox in Mail.

When the authority over the source ends or it can not be synchronized, the route pauses. Nothing is lost: the mail waits at the provider.

### 4.3 Engine A — existing reference programs

Engine A is the optional stack of Postfix, Dovecot CE with Pigeonhole and Rspamd defined by 0093. Mail remains the only configuration authority.

- **First step: no change of the engine.** Mail already reads a hosted mailbox through the same account model as an external one. A hosted mailbox used only for a route is therefore a source like any other, with the same intake. Its address is the recipient, because it has no aliases.
- **What is missing.** The engine interface (`src/engine/contract.json`, version 1.1.0, internal to Mail) ties each mailbox to a platform account, and Mail's tables allow a member one mailbox in a domain. A mailbox of the organization needs a change of both. Aliases are in the interface, but Engine A answers them as unsupported. There is no operation that hands accepted mail to Mail directly, and this PRD does not need one.
- An alias as a source needs the alias operation and a trustworthy original recipient for each copy. That is a later change through 0093: a new interface version, contract fixtures, renderer checks and the existing revisions and leases.
- No command execution, configuration text, HTTP callback or script with a plugin's address is added to the engine.
- Rspamd and the acceptance policy stay in charge. Mail filed in Junk is not routed.
- A stopped application never affects an SMTP session. Accepted mail is in the store before Mail takes it.
- Outbound mail of an application uses Mail's existing send path with an approved hosted sender.
- The delivery ID of 0093 names one accepted delivery inside an engine. Ordinary mail does not have it yet. It is not the `deliveryId` of [5.3](#53-inbound-operation-route-03).
- The digest lock, licence, hardening, exposure and owner gates of 0093 stay as they are.

### 4.4 Engine B — standalone native Rust engine

**On hold.** The owner paused 0094 and Engine B on 2026-12-27. Nothing in this section is planned until the owner resumes it. The requirement stays, so that the contract for receivers is not shaped around Engine A.

- Engine B provides the same intake and sending behind the same internal engine interface, on its own store, queue and SMTP path. It needs none of the three reference programs for a native part.
- Mail's route records decide the destination. The engine has no second routing policy and no separate mail path for plugins.
- It accepts a message upstream only after the message and its recipients are stored (0077, 0093).
- A delivery keeps its identity across retries, restarts and an authorized move from Engine A to Engine B. There is no silent failover and no dispatch from both engines.
- Engine A and the transcript tests are the reference. The receiver, its contract and the pages are the same on both engines.
- Engine B is reported as unqualified until the tests pass on the real engine.

No engine-specific field belongs in the receiving plugin's contract.

## 5. Platform application delivery contract

### 5.1 Discovery and admission [ROUTE-01]

A plugin opts in with a signed, versioned declaration of a receiver interface that the platform owns. Mail lists the eligible plugins of the organization and asks each for its destinations.

**What fits.** Each receiver provides a capability in its own namespace with one common local name, proposed `<plugin ID>.mail-receiver`, on its own route. The platform publishes the one OpenAPI contract, as it does for [Office resources](../../contracts/capabilities/office-resources.openapi.json). The manifest allows this today.

**What is missing.** Mail can not list the receivers. A consumer must name each capability ID in its signed manifest, so a new receiver would need a new Mail release. The Registry already finds a provider by local name for CardDAV and CalDAV ([handoff 1.14](../../contracts/registry/handoff-v1.md)), but answers `CAPABILITY_AMBIGUOUS` when there is more than one. Needed: a new handoff version with an operation that returns every eligible provider of a local name, and a Gateway operation that gives Mail this list for the current organization.

**Why not an extension point.** [Contextual actions](../../contracts/contextual-actions-v1.md) do allow several contributors. But the list exists only in a member's browser, follows that member's access, carries only text fields to a frontend handler and grants no call. A worker can not use it.

- The Registry checks namespace, route, permission, contract version, artifacts and activation, as for every capability. A declaration grants nothing.
- Mail stores the plugin ID, the contract's major version and the opaque destination ID. The release that serves is resolved for each delivery. An upgrade or rollback to an incompatible contract pauses the route and never retargets it.
- The administrator's browser reads the destinations from the receiver's own route, with the administrator's session. So the receiver lists only what this administrator may grant. A destination has a stable ID, a label, its availability and its limits.
- Disabled, uninstalled, unauthorized and incompatible receivers can not be selected. An existing route shows the reason and keeps its held work.
- A new receiver needs no change in Mail. The SDKs get an example, and the test receiver comes from the plugin template.

Names and paths marked *proposed* are settled in the versioned contract.

### 5.2 Scoped background authority [ROUTE-02]

Delivery needs authority that belongs to a workload and a route, not to a member.

**What 0098 gives.** An application's workload can ask Authorization which **members** may use **its own** route now. The platform takes the organization and the plugin from the admission of the workload's key. An answer holds for 4 seconds, and without an answer the work stops. Mail uses this for the member who owns a source, if there is one.

**What the platform still lacks**, for calls in both directions (Mail to the receiver, and the receiver to Mail for content and sending):

| Need | Contract to change |
| --- | --- |
| A grant whose holder is an application, not a member: source application, target application and route, destination, direction. An administrator creates and withdraws it. | [Authorization v1](../../contracts/authorization/v1.openapi.json), a new scope and a migration. The specification asks for service accounts; none exist. |
| A call from one workload to another. Proposed: a private Gateway endpoint that takes a workload proof, resolves the target through the Registry and checks the grant. The Registry already refuses the route of a disabled application. | A private Gateway contract, and network access from workloads to it: `platform_egress` and `kubernetes/connected-admission.yaml` in the deployment controller, and the Compose equivalent |
| A delegation that names the calling application and the grant instead of a member, which the receiver can verify | [Identity v1](../../contracts/identity/v1.md) and Authorization v1 |
| Helpers for both sides | A new version of the Rust and Python SDKs. As in 0098 R-8, an older platform refuses the package. |

Rules:

- No copied member credentials, browser tokens, client-supplied organization or unrestricted service credential. No direct connection between applications, and no URL supplied by a user.
- Activation checks the administrator's authority over the source, the destination and the operator's ceiling. The grant belongs to the organization and records who gave it. It does not end when that administrator leaves.
- A grant to send is separate from the grant to receive.
- Before every attempt Mail checks the grant, the route and the source. The receiver checks the caller, the grant and the destination before it reads content or creates a record. Attachment reads are checked again.
- Withdrawal follows the platform's limit of 5 seconds ([security baseline](../../docs/security.md#background-work-for-a-member)). Without an answer nothing is sent and nothing is recorded as refused.
- Work that can not be shown to be authorized is held, not rerouted or deleted.
- If the source is a member's mailbox, the route pauses when that member loses access to Mail and resumes when it returns (0098 R-6). Sharing that mailbox gives other members no authority over the route. An organization's own mailbox does not depend on a member, so it needs the grant in place of the member check that stops its synchronization today.

### 5.3 Inbound operation [ROUTE-03]

The platform publishes the OpenAPI contract in `contracts/capabilities/` and generated SDK types. The following is a proposed shape, not an existing endpoint:

| Field | Meaning |
| --- | --- |
| deliveryId | Stable globally opaque identifier for one logical destination delivery; reused for retries |
| messageId | Opaque reference to the copy that intake stored; distinct from RFC Message-ID and from the row in Mail's cache |
| routeId / routeRevision | Authorized mapping and the revision that selected it |
| destinationId | Opaque receiver-owned resource ID |
| receivedAt | Canonical ingestion timestamp |
| envelope | The routed address. Envelope sender and recipient only where an engine supplies them; absent for an external provider |
| headers | Bounded permitted headers, including optional RFC Message-ID, References and In-Reply-To |
| security | What Mail knows, and what was not checked. For an external provider Mail evaluates no SPF, DKIM or DMARC, so the sender is unverified. Never a sender identity grant |
| content | Bounded permitted subject/body representations, or scoped content references |
| attachments | Opaque authorized references with filename, media type, size, digest and `scanned: false` while the product has no malware scanner |
| correlation | Optional opaque conversation or prior correspondence reference scoped to the route |

Prefer scoped references and bounded reads over large bodies in a call. Mail reads messages of at most 50 MiB, 400 parts and 12 nesting levels. The receiver may persist necessary normalized business data pursuant to its grant, but must not be able to enumerate the mailbox, retrieve other messages, request arbitrary file paths or access remote content automatically.

The receiver responds only after committing its own durable inbox/deduplication record and business event or business object atomically. Acknowledgment includes deliveryId, disposition, and an optional opaque receiver reference (for example, ticket ID) authorized for exposure. Results distinguish durable accepted, already accepted, retryable failure, permanent rejection, and unauthorized/unavailable. A network timeout is not a refusal or proof of success. Sanitize and bound all exposed diagnostics.

A reference receiver must handle message ingestion without relying on a Mail-specific class hierarchy or knowledge of which hosting engine is active.

### 5.4 Outbound operation [ROUTE-04]

Extend Mail's submission pipeline (`src/send.rs`), not a parallel SMTP service. Mail publishes a second capability, proposed `org.fuzzypeanut.mail.submission` 1.0.0, on its own route with its own permission. The existing `org.fuzzypeanut.mail.scheduling` stays as it is. One provider for each organization is right here, so the normal binding fits. The capability has:

- Discovery of sender identities authorized for the requesting application and organization.
- Durable submit with caller-provided stable operation ID, allowed sender identity, recipient(s), subject, bounded normalized content or permitted references, attachments, optional reply correlation and scheduling if already supported.
- Status lookup, cancellation where safe, and deliberate resubmission under existing Mail state semantics.
- Mail's present limits (300 recipients, 20 MiB for an attachment, 25 MiB for a message) as the upper bound, and new rate limits for each application, sender and organization. Mail has none today. Grants are explicit and audited.
- Reply support through Mail-owned message references and allowed thread metadata, preserving Message-ID, In-Reply-To and References as appropriate. No plugin may choose an arbitrary envelope sender, impersonate a member or set restricted transport/authentication headers.

Separate submissions made by a member from those of an application under a grant. Today every submission has a member, and Mail checks that member's right to send in the request and again in the worker (0064). A submission of an application needs a second kind of authority there, checked at the same two places, and a migration. It never borrows a member. Both must be subject to the same effective sender permissions, revocation policy, anti-relay controls and transport security. An inbound route granting delivery into a service desk does not grant arbitrary access to send as its address.

The capability returns durable status identifiers and the same states as today: `scheduled`, `queued`, `sending`, `relayed`, `failed`, `unknown` and `cancelled`. The caller may retry request submission with the same idempotency key and same canonical payload digest without creating another queued email; conflicting payload reuse is rejected. As in the scheduling capability, the key is unique for each organization and calling application, and Mail stores the digest. Preserve Mail's existing `relayed` meaning (accepted by the submission server, not proof of final delivery), `failed`, `unknown` and deliberate resubmission rules. An ambiguous SMTP acceptance must never cause automatic retransmission. Do not claim delivery receipts or DSN support unless qualified by the existing engine/client pipeline.

Preserve the existing Calendar scheduling contract and member-initiated behavior; it may reuse internals but must not be silently migrated to a broader privilege model.

## 6. Administration and end-user experience [ROUTE-05]

Mail has no administration page today. Its server and organization settings appear in the Shell, and records that need Mail's own editor open in Mail ([organization records](../../contracts/settings/README.md#organization-records)). Routes are such records, not settings, and hold no secrets there.

Add the page **Application email routing** in Mail. The manifest declares it as an organization record with `editor: "application"`, so that the Shell's organization settings lead to it. It has its own nested route and permission, proposed `org.fuzzypeanut.mail.routing`, which an administrator grants to a named group. The ordinary mailbox permission does not open it.

An administrator must be able to:

1. Choose a source: an existing mailbox at an external provider, or a hosted mailbox of a verified domain once Engine A is qualified for this.
2. Select delivery mode: application plus mailbox copy (default), or application-only. Without a route it is a normal mailbox.
3. Select an eligible installed application from a dropdown populated at runtime.
4. Select one of that application's authorized destinations (for example, Customer Support or Engineering).
5. Review source, destination, permitted data, retention and the optional, separate sender grant.
6. Test the connection and send a clearly labelled synthetic message to the chosen destination.
7. Activate the route and see its revision, counts, last success, backlog and errors with a next step.
8. Pause, resume, edit or remove the route, and inspect and repeat held or failed deliveries, with a warning when a duplicate is possible.

Hosted addresses are created on the page for mail hosting, which does not exist yet either. Its permission is provisional (0093, [issue 179](https://github.com/fuzzypeanut/fuzzypeanut/issues/179)). For an external provider the page says that the address is managed there. Never delete the only copy as a side effect of routing.

Initial scope: exactly one destination for each route, plus an optional ordinary mailbox copy. No fan-out to several applications. A failed delivery to the application must not remove or duplicate the mailbox copy.

The route's page shows metadata and states only to holders of the permission. Reading a message needs access to the mailbox. Never show names or content of destinations that the viewer can not access.

## 7. Durable processing and failure behavior [ROUTE-06]

- **Intake.** Mail stores the copy of the message, the source identity, the route revision and the delivery in one transaction, before the message counts as taken. The tables are separate from the message cache and do not disappear with it. If the transaction fails, the message is still in the mailbox and is taken at the next synchronization.
- **Source identity** is account, folder, UIDVALIDITY and UID, with a unique constraint. A message that is moved back to the Inbox gets a new UID, and after a new UIDVALIDITY every UID is new. When an earlier intake of the same source has the same Message-ID and content digest, or after a new UIDVALIDITY, Mail holds the message for an administrator instead of guessing.
- **Dispatch** is at least once, and the receiver makes it one business effect for each `deliveryId`, also for concurrent calls, a crash after its commit and a lost answer. Mail does not claim exactly-once delivery over the network.
- **States**, with Mail's words for sending where they fit:

| State | Meaning |
| --- | --- |
| `held` | Waits for a person or for authority: route paused, grant withdrawn, receiver gone, possible duplicate |
| `queued` | Due now or after a pause, with `attempts` and `errorCode` |
| `sending` | Claimed by one worker. An expired claim returns to `queued`, because the same operation may be repeated safely. This differs from SMTP, where the outcome would be `unknown`. |
| `accepted` | The receiver confirmed its commit |
| `failed` | Refused for good, or no attempts left. Kept until an administrator repeats or discards it. |

- Bound time, growing pauses, attempts, concurrency, queue length and stored bytes for each route and organization. Claims work as in 0065. A slow or broken destination must not delay other routes, synchronization or ordinary sending.
- When a limit is reached, Mail takes no more mail for that route and says so. The mail stays in its mailbox. Never silently discard an accepted message.
- A new destination never applies to waiting deliveries by itself. An administrator may reassign them. That creates a new delivery which names the old one, and a late answer of the old destination changes nothing. A normal repeat keeps the `deliveryId`.
- Do not send automatic replies to spam, an empty return path, delivery reports or bulk mail. Detect loops, also through several applications, with Mail's own correlation and a fixed limit.
- **Storage and backup.** Mail keeps content in its PostgreSQL database and has no volume or object storage. The suite's backup covers the databases of all applications at one moment, so waiting deliveries and the receiver's record of them are restored together. If only one is restored, or older, deliveries can repeat: the receiver keeps its record of a `deliveryId` at least as long as Mail can repeat it. Retention is [question 6](#12-questions-for-the-owner).
- Moving a hosted domain keeps waiting deliveries, because they are Mail's. Moves are not part of this PRD.

## 8. Security, privacy and observability [ROUTE-07]

Threat model: hostile external senders, spoofed envelopes/headers, malformed MIME, compromised or malicious plugin, confused deputy, stolen or revoked route grant, cross-tenant data access, attachment traversal, SSRF via message content, replay, queue exhaustion, and automatic email loops.

Requirements:

- Route only by canonical accepted source and trusted envelope/recipient mapping. Email sender, display name, SPF/DKIM/DMARC results and thread headers do not establish a platform identity or grant access. Receiver-owned authorization governs ticket/customer correlation and changes.
- Apply blocked senders (0067) and the filing of spam before intake. Mail has no quarantine: such mail is in Junk and is not routed. The server and organization lists apply only to the mail domains. A message that someone moves from Junk to the Inbox is new Inbox mail and is taken once.
- Sanitize HTML, validate MIME, cap decompressed/decoded sizes, prevent archive bombs and unbounded nesting, and fetch no remote content. **The product has no malware scanning.** It is a later provider ([0059](0059-provider-roadmap.md)), and 0093 leaves it out of its first slice. Mail says so to the administrator and to the receiver ([question 5](#12-questions-for-the-owner)).
- Separate route manage, source read, status/diagnose, test, replay, sensitive content access and outbound send authority as appropriate. Server ceilings, organization policy and personal permissions may narrow but never broaden higher-level restrictions or operator network/secret policy.
- Apply tenant-scoped keys and predicates; prevent cross-tenant route lookup, delivery, reply correlation, replay, content references and diagnostic disclosure. Do not trust caller-supplied organization, route or sender claims.
- Do not log addresses, subjects, bodies, attachments, credentials, tokens or untrusted error strings. Use opaque organization/route/delivery/operation identifiers and stable error codes. Extend Mail's append-only, content-free audit for work without a member, because each record names a member today. It covers changes, activation, grants, revocation, test, replay, routing and sending outcomes.
- Report, in Mail's health data and on the route's page, bounded numbers for delivered/held/retried/failed counts, backlog, age, latency, rate limits and processing health. Avoid high-cardinality content-derived labels and personal data. No external telemetry or AI processing of content.
- Maintain existing mTLS, egress restrictions, no open relay, deployment hardening, secure configuration delivery and release scan/licence gates.

## 9. Requirements and acceptance matrix

A requirement is not done until its linked real test evidence passes. This PRD covers ROUTE-01 to ROUTE-08, ROUTE-11 and ROUTE-12 for the external-provider mode. ROUTE-09 and ROUTE-10 are the same requirements on an engine and belong to later increments ([section 10](#10-implementation-order-and-repository-coordination)). Report each mode separately. A test-only adapter or mock may prove unit behavior; it cannot certify an engine.

| ID | Required result | Minimum executable evidence |
| --- | --- | --- |
| ROUTE-01 | Generic receiver discovery and versioned contracts | Needs the list operation of 5.1. Install two different signed receiver plugins in one org; both appear in dropdown; compatible destinations selectable, unauthorized/inactive/incompatible ones not. Add a third without changing Mail. Validate signed declarations and generated SDKs. |
| ROUTE-02 | Authorized autonomous delivery | Needs the platform contracts of 5.2. Actual platform Identity/Authorization and scoped workload paths, no active member session. A withdrawn grant ends delivery within 5 seconds. A route on a member's mailbox pauses and resumes with that member's access. Verify unauthorized caller, missing grant, expired/revoked proof, wrong route, disabled plugin, cross-org call and spoofed caller fields fail closed. |
| ROUTE-03 | Canonical inbound handoff | A message in a real external mailbox reaches the selected receiver with authorized text and attachment reference; duplicate retries produce one effect; malformed metadata and oversized input refused. |
| ROUTE-04 | Generic outbound | Receiver submits a reply using an approved sender, through the same Mail queue; capture actual SMTP in a test peer. Duplicate request creates one submission; different payload conflicts; unauthorized From denied; hang after DATA yields existing ambiguous state and no automatic resend; the grant withdrawn while a message waits; existing Calendar tests still pass. |
| ROUTE-05 | Real Mail admin workflow | Browser from the Shell's organization settings to Mail's page selects a mailbox, chooses plugin and destination, reviews/grants/activates, sends synthetic mail test, observes status, holds and replays after failure. All controls real; no direct DB seed replacing user flow. |
| ROUTE-06 | Durable asynchronous dispatch | Kill process after accepted source receipt, after durable job commit, after receiver commit before acknowledgment, during retry and after restart; ensure no accepted work is lost and one business effect per ID. Concurrent and repeated messages, a deleted source message, a changed UIDVALIDITY, disabled/reassigned route and isolated slow receiver tested. |
| ROUTE-07 | Security and privacy | Two orgs, malicious sender and plugin, spoofed headers, expired grant, storage limit reached, malformed MIME, oversized attachment, blocked sender and Junk, malicious HTML, mail loop and revoked attachment reference. Audit/log inspection demonstrates no message content or secrets. |
| ROUTE-08 | External provider independence | Real disposable IMAP/SMTP peer, hosted engines absent. Existing source selected and routing succeeds without public hosting or separate plugin mail credentials. UID and UIDVALIDITY cases. The envelope recipient is reported as absent, and a mailbox with several addresses is routed as a whole. |
| ROUTE-09 | Engine A parity | *Later increment; needs 0093.* Qualified pinned real Postfix/Dovecot/Pigeonhole/Rspamd stack, native Mail administration, verified hosted address, SMTP intake and outbound through existing engine. Confirm normal mailbox, mailbox+app and app-only behaviors, policy enforcement, source durability, route configuration revision and engine recovery. |
| ROUTE-10 | Engine B parity | *On hold with 0094; can not be met now.* Same black-box contract, UI and signed receiver fixtures against the real independent native Rust engine, without reference program runtime dependencies for the native parts. Run the existing transcript/oracle cases, migration/cutover with pending deliveries, separate per-engine evidence. |
| ROUTE-11 | Operational resilience | Disposable Compose and Helm deployments on Linux AMD64, signed package installation, backup/restore of waiting and failed deliveries and the receiver's record, route lifecycle changes and controlled upgrade. Report measured throughput, p95 latency, retry/backlog age and bounded usage under a multi-tenant load. |
| ROUTE-12 | Regression / release | Preserve normal Mail client, sharing, blocking, current send authority, Calendar scheduling, packaging, compatibility and release gates. No public listener, engine image, native code import or stable artifact outside the existing approvals. |

### Reference end-to-end acceptance scenario

In a disposable environment, install Mail and a minimal signed receiver called ProjectThingy Test (or an equivalent generic fixture). The fixture has two destinations and a durable ticket-like record store.

1. As an authorized administrator, select the prepared external mailbox `support@example.test` (later, on an engine, a hosted mailbox). Select ProjectThingy Test and its Support destination. Activate both application delivery and mailbox copy.
2. Send an email with subject, plain-text body and attachment from a synthetic external peer.
3. Verify that Mail accepts custody, the selected application creates one record, and Mail displays the acknowledged status. The authorized mailbox copy is still readable.
4. Submit an authorized reply from the receiver using `support@example.test`. A synthetic SMTP peer receives it; no application SMTP credentials or transport are configured.
5. Send another message in that conversation; the fixture associates it with the same record when its own authorized correlation policy permits. Spoofed thread headers cannot reveal or change another record.
6. Stop the receiver and send more email. Mail retains the pending messages and unrelated routes/ordinary mail continue working.
7. Restore the receiver; pending deliveries arrive without duplicating prior records, including a purposely dropped acknowledgment.
8. Disable the route/grant; subsequent attempts are held or denied as policy dictates. Verify no cross-organization delivery when an identically named receiver exists in another organization.
9. In the later increments, repeat with each qualified hosted engine using the same downstream plugin bytes and contract. Demonstrate no engine-specific changes to the receiver.

Use synthetic mail and domains; keep all listeners private except a separately owner-approved qualification deployment already governed by PRD 0058/0093.

## 10. Implementation order and repository coordination

The project closes one PRD for each increment ([conventions](../README.md#conventions)). *Proposed* ([question 2](#12-questions-for-the-owner)): 0099 keeps the shared context and closes with increments 1 and 2. Increments 3 and 4 get their own numbers from the shared index when they can start. No number is reserved here.

**Increment 1: contracts and one real route.** External provider only.

- Platform first: the list of receivers (5.1), the grant, the call and the delegation for workloads (5.2), the receiver contract and the SDKs. Released before Mail moves its pin.
- Then in Mail: the source of question 1, intake, dispatch, the sending capability, the page, and migrations after 0020 and after the one that 0098 adds.
- A signed test receiver built from the plugin template. Prove mail to record and an authorized reply with no member signed in. If a contract is missing, build it; never fake a worker's authority.

**Increment 2: qualification of the external-provider mode.** Security, failures, load, restore, signed installation and upgrade, and the guides for operators and plugin developers.

**Increment 3: Engine A (ROUTE-09).** Needs the first slice of 0093 accepted and a hosted mailbox of the organization (4.3). Same tests on Compose and Helm. No public listener beyond the exposure stages of 0093.

**Increment 4: Engine B (ROUTE-10).** Waits until the owner resumes 0094, and then for 0075 to 0077 and 0079. It does not block the other increments.

### Repository ownership

- **Platform:** this PRD, the index, the receiver contract, the changes in the Registry, Gateway, Identity, Authorization, deployment controller and SDKs, and the tests across applications.
- **Mail:** routes, intake, dispatch, the sending capability and its contract, the page, migrations, engine work, Mail's tests and guides.
- **Receivers:** adopt the contract on their own.
- Link this PRD, do not copy it. No access to another application's database.

## 11. Definition of done

1. The order of work stays as the [index](../README.md#execution-order) says. A conflict is reported, not decided in passing.
2. Before coding, list the components that are reused, and the PRD or branch that owns each missing part.
3. Work in feature branches with signed-off commits and independently testable steps. A platform contract is merged before an application pins it.
4. Builds and tests run in pinned containers. Qualification is on Linux AMD64 until #246 ends the pause. New dependencies pass the licence check.
5. Each requirement links to its test, the command and the result. Limits are stated for each mode. Signed installation, upgrade, recovery and security tests are included.
6. A mock, a fixture or a schema check is never reported as support for an engine or as a passed requirement. No hosted engine is published, no real mail is used and no public listener is opened without its own approval.
7. The feature succeeds when an administrator can route mail to a newly installed conforming plugin without a change in Mail's source, and that plugin can send through Mail without knowing which provider or engine carries it.

**Product principle:** Mail owns email. Plugins own the business meaning of email. Whether the operator uses an external provider, Engine A or the standalone Rust Engine B must be an implementation choice, not a downstream application dependency.

## 12. Questions for the owner

| No. | Question | Recommended answer |
| --- | --- | --- |
| 1 | Whose mailbox can be a source? Every Mail account belongs to a member today. | A new kind of mailbox that belongs to the organization, connected by an administrator. A route on a member's mailbox can follow later, only with that member's consent, and stops with the member's access. |
| 2 | May this PRD close in parts? | Yes. 0099 closes with the external-provider mode. Engine A and Engine B get their own numbers. |
| 3 | When? S-7 of 0095 does not name this PRD. | After 1.0.0, in section F of the execution order. |
| 4 | May one application's workload call another without a member? Today none can. | Yes, only through the Gateway and only with a grant that an administrator gives for one route and direction. No direct network path. |
| 5 | May attachments go to an application although nothing scans them? | Yes, marked as not scanned. The page says so at activation, and the administrator can leave attachments out for a route. |
| 6 | How long does Mail keep its copy of a routed message? | 7 days after `accepted`. `held` and `failed` stay until an administrator decides, within a storage limit for each organization. |
| 7 | What happens to an application's message that became due while its grant was withdrawn? | The same as in 0098 D-6, whose answer is itself provisional: sent if the grant returns within 24 hours, otherwise `failed`. |

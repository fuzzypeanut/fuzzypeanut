# PRD 0002 — Identity, authorization and audit

Implementation in progress on prd/0002-identity-authorization-audit. Verification and release gates remain open.

## Scope and entry gate

Native identity integration, secure edge sessions, tenant membership and grants, audit ingestion and restricted reads.

Dependencies. 0001 deployed and verified; ADR 002 provider contract and ADR 008 service identity and revocation approved.

Non-goals. Registry deployment, application resource APIs and shared search/realtime.

## Contracts and security

OIDC discovery, PKCE, session/logout, authorization checks and audit APIs. Identity owns credential/session data; authorization owns organizations and grants; audit owns append-only records.

Audience-scoped identities, fail-closed decisions, traceable privileged mutations and secret redaction. Enforce the approved revocation target.

## Acceptance and traceability

| Source | Required observation |
|---|---|
| §§7–8, 12; A, B, L | Real offline fp_auth administrator bootstrap, login, MFA, passkey and recovery work. Wrong issuer/audience, expired tokens, replay, cross-tenant grants and audit edits fail. Measure committed revocation through denial on both targets. |

## Verification plan

OIDC provider and database integration, scripted browser journeys, grant-revocation and log/tamper tests in Compose and Helm.

Implement the [provider contract and acceptance requirements](../../docs/identity-providers.md). Sequence canonical identities, adapter interface and conformance, bundled fp_auth, generic OIDC, an independently deployed external provider for verification, then coexistence and migration. PRD 0002 owns attested service identities, audience and scope checks, stale or revoked principal rejection and revocation timing; labels alone confer no identity.

ADR 011 requires scoped user/workload authorization, deny-wins hierarchical policy inputs, secret assignment boundaries and metadata-only audit foundations. Verify lower-level policy cannot widen the administrator ceiling, and assignment references do not disclose secrets.

## Implementation gate and acceptance matrix

| ID | Dependency | Required verification |
|---|---|---|
| I1 | 0001 PostgreSQL and service credential isolation | Canonical identities, unique immutable provider-subject mapping, atomic replay rejection, binding changes preserve actor ID. Real PostgreSQL migrations. |
| I2 | I1 and reviewed credential libraries | Offline administrator provisioning, password, MFA/TOTP and recovery, passkey and revocation flows, replay and brute-force negatives. |
| I3 | I1, approved endpoints and identity trust | Generic OIDC code/PKCE/state/nonce, issuer/audience/signature/expiry and tested independent provider, coexistence, linking and migration; no downgrade on failures. |
| I4 | I1 workload context | Audience-scoped workload auth, tenant and group memberships, hierarchical deny-wins grants, and synchronous fail-closed revocation timing. |
| I5 | I1, I4 and separate audit data | Authenticated append-only audit and restricted queries; workload scope, audit tamper and credential redaction negatives. |
| I6 | Verified I1–I5 | Compose/Helm migrations, bootstrap through authorized operations, negative tests and scan evidence. Controlled development only. |

## Historical Python acceptance evidence

| ID | Status | Evidence and remaining work |
|---|---|---|
| I1 | Verified for implemented scope | PostgreSQL TLS and migrations; stable canonical ID across signed test adapters, atomic replay rejection, provider disable/re-enable, safe errors, explicit operator binding. Native administrative linking and external proof production still need qualification. |
| I2 | Partial verification | Native one-time enrollment, password/TOTP, single-use recovery, passkeys through a software authenticator, browser cookie and logout protocol. Real browser and administrator account lifecycle and secure password-reset/recovery journeys remain open. |
| I3 | Open | No real external OIDC provider was configured. Implement and test discovery, PKCE/state/nonce, federated coexistence, organization-specific admission, secure migration and outage behavior. |
| I4 | Partial verification | PostgreSQL current-policy authorization, deny-wins groups, isolated tenants and request-bound fixture tokens. Attested production issuance/delegation, administrative endpoints and revocation measurements under representative load/degraded conditions remain open. |
| I5 | Partial verification | Scoped append/read, event replay and runtime database rejection of update/delete/truncate. Integrate producers, retention, externally anchored checkpoints and privileged audit read/management verification. |
| I6 | Partial verification | Four local development images built; Compose config and Helm strict lint/render passed. Live Helm and complete cross-service/gateway deployment, browser journeys and security qualification remain open. |

See [commands, findings and limits](../../docs/verification-prd-0002.md). The development-only approval for PRD 0001 does not integrate PRD 0002. No production gate is satisfied by fixture evidence.

## Rust-first execution checkpoint

The implementation evidence above is historical Python prototype evidence at commit 7e46e7a. It does not certify any Rust implementation. ADR 012 supersedes the prototype as a production implementation path. Implement directly in Rust. Preserve schema semantics, independent migrations, public contracts, security cases and history without introducing a Python compatibility layer or migration tool. [First Rust slice](rust-qualification.md)

Direct API/fixture conformance, real DB and protocol verification and service security controls can be tested without the Shell. The gateway validates integrated access in 0003, Shell/provider and account UX in 0004, and 0005 verifies the full installation and browser product workflow. Keep the unresolved acceptance rows open using the [dependency graph](../../docs/prd-dependencies.md).

RQ-01 adds the Rust audit component. The [verification report](../../docs/verification-rq01.md) supersedes the prototype evidence for the directly tested Rust audit paths in I5. I5 remains open for production signer and privileged reader integration, anchor custody and retention. I6 remains open for live dual-target deployment and release qualification. ADR 015 assigns workload identity and revocation here and integrated routing/egress controls to PRD 0003. Workload labels and network locations confer no identity.

## Rust service acceptance evidence

| ID | Verified Rust scope | Remaining obligation |
|---|---|---|
| I1 | Two independently signed fixture providers map to the same canonical UUID, and PostgreSQL transactionally consumes assertions. Unmapped email, wrong workload, forged and expired proofs, stale provider revisions, unlink and unauthorized DB mutation were rejected. | Apply organization-specific provider admission and prove live provider coexistence and migration. |
| I4 | Default deny, exact actor/resource/delegation binding, tenant and group ceilings, stale revision rejection and live uncached policy evaluation passed with signed fixture proofs in an isolated PostgreSQL Compose project. A 32-request burst after committed denial returned only denies. | Attested issuance, real administration, degraded and distributed revocation cases, and session/realtime propagation. |
| I5 | The AMD64 audit image signs and verifies external checkpoints and detects privileged chain replacement. The existing append, read and role-isolation tests also passed. | Independently operated anchor custody, governed retention and connection to real producers. |

The Rust component tests used dedicated PostgreSQL databases and fixture keys over HTTPS. No gateway or Shell was required for these tests. See [the audit evidence](../../docs/verification-rq01.md) and [raw Rust identity and authorization evidence](../../docs/evidence/prd-0002/rust/).

The subsequent identity suite passed organization-specific provider restrictions at delegation and verified the signature and exact resource binding of the emitted short-lived proof. End-to-end ingestion of that proof by authorization, attestations and integration revocation timing remain open. The native Rust and generic OIDC code at the pre-reboot checkpoint have outstanding acceptance recorded in [STATUS.md](../../STATUS.md).

| ID | Additional verified scope | Remaining obligation |
|---|---|---|
| I2 | Fresh PostgreSQL and private HTTPS passed on AMD64 for bootstrap, password/TOTP, software-authenticator passkey, recovery, browser origin/cookie policy, logout and rate enforcement. | Authenticator/browser diversity, native account management and complete recovery journeys. |
| I3 | Real, digest-pinned Dex passed HTTPS discovery, code with S256 PKCE, canonical actor mapping, wrong state, replay and pinned-provider outage checks on AMD64. | Prove coexistence and migration end to end, expanded claim/egress negatives. |
| I6 | Live AMD64 Compose and K3s foundation installations passed separate migrations and validated private HTTPS and unauthorized route denial. Authorization failed closed during a Compose DB outage; K3s denied an unlabeled pod at the network boundary. Updated SBOMs and scans are recorded. | ARM64, complete attestation and revocation flows, and release verification. |

[Verification commands and evidence](../../docs/verification-prd-0002.md#rust-provider-verification)

## Follow-up qualification

| Requirement | Verified observation | Remaining scope |
|---|---|---|
| ARM64 and packaging | Five ARM64 scratch images built from locked AArch64 musl binaries. QEMU verified native auth, OIDC, audit, identity and authorization behavior against real TLS PostgreSQL. AMD64 and ARM64 ELF inspection showed no dynamic loader or shared libraries. | Native ARM64 runtime and resource validation need a suitable runner. A Raspberry Pi is optional. |
| I1/I2/I3 recovery and migration | Operator replacement credentials recover the original actor. Atomic migration rejects occupied bindings, retires the previous session path and lets real Dex authenticate the same actor after a cutover from a signed previous-provider fixture. | Native admin UX remains with its owning PRD. The protected operator must verify both the actor and new subject before migration. |
| I4 scoped proofs and revocation | Compose and Helm exercised deployed keys from native recovery to exact-resource authorization. Wrong signer, scope and resource were denied. Revoked sessions stopped minting new proofs. Existing proof denial took at most 4.602 s in those deployed samples. Separate policy changes denied an existing proof in 13 ms on AMD64 and 141 ms under ARM64 emulation from policy operation start. | Managed key rotation and trust withdrawal, wider load/degraded verification and later downstream revocation coverage. |
| I5 audit custody and retention | Independent read-only custodian signed and verified a retained anchor outside the runtime and database. Continuation rejects rewrites and signs an honest successor. | Approve product retention and immutable custody. Keep records and anchors under hold until an approved archive/purge workflow can preserve verifiability. |
| I6 deployment and resource evidence | AMD64 eight-workload default Compose profile warm restart reached its wait condition in 6.944 s. Per-service size, memory, CPU and SQL connection evidence recorded. Current image and lock scans retained. | Integration readiness remains pending. Production security release gate remains blocked. |

See the [qualification report](../../docs/verification-prd-0002.md#qualification-follow-up).

### Owner retention and custody decision follow-up

| Gate | Current development evidence | Remaining acceptance |
|---|---|---|
| I1 Canonical identity | Verified actor preservation, provider binding conflict rollback and session revocation in the integrated tests. | Browser journeys remain with the Shell integration gate. |
| I2 Native credentials and recovery | Reverified one-time enrolment, passkey, MFA/recovery and operator migration on AMD64. | Native administrative UX and hardware authenticator/browser coverage are later integration obligations. |
| I3 External federation | Reverified real Dex HTTPS, PKCE, callback replay, actor mapping and pinned-provider outage on AMD64. | Broader provider qualification is independent follow-on work. |
| I4 Authorization and workload keys | Scoped signed proofs, operator-managed named key overlap and withdrawal, malformed bundle denial, stale proof, authorization restart and concurrent denial exercised. | Verify managed trust publication across verifier replicas and both deployment targets, timeout and failure combinations under representative load, and downstream cache and subscription behavior in the owning integration gates. |
| I5 Audit retention and custody | Append-only runtime, privileged rewrite detection, signed external anchors and local publication. Default 90-day expiry planning, alternate windows, indefinite retention, holds and administrative journaling verified. | Implement independent archive/export, confirmed manual purge and policy execution, and signed retention boundaries. Verify that holds block destructive operations and that authorized deletion preserves retained-record verification, with evidence of what historical verification remains possible. |
| I6 Deployment and security | Interim AMD64 Compose/K3s and ARM64-emulated evidence remains accepted. Updated AMD64 component conformance, live Compose measurements, ARM64-emulated conformance and artifact evidence are recorded. | Requalify the changes on live Kubernetes, perform native ARM64 qualification when available, and resolve the existing production security gate. |

The exact verification scope and commands are recorded in the [owner-decision follow-up report](../../docs/verification-prd-0002.md#owner-retention-and-custody-follow-up). PRD 0002 remains unmerged. I5 is open for controlled development integration review. Native ARM64 remains an outstanding qualification and is independent of the AMD64 development gate.

### Signed retention boundary follow-up

| Gate | Evidence and disposition |
|---|---|
| I1–I3 Identity and providers | Preserve accepted native authentication, recovery, migration and Dex evidence. |
| I4 Revocation | Two identity replicas sharing one atomically replaced trust directory passed withdrawal and invalid-bundle negatives. A locked policy database failed closed under concurrent checks. The live two-replica K3s Secret withdrawal exceeded five seconds. Bounded fail-closed withdrawal and partition qualification remain open and block integration. |
| I5 Audit | AMD64 and emulated ARM64 audit suites passed signed expiration and purge, independent archival, hold precedence, denied runtime mutation, durable evidence surviving a rejected transaction, concurrent idempotent retries, and retained suffix verification against rewrites. Operator credentials and checkpoint custody remain separate. |
| I6 Deployment and release | Rebuilt AMD64 audit image and scan evidence recorded. Live K3s migrations, Helm readiness and private network probes passed. Native ARM64 and production qualification remain open. |

[Verification results and reproduction](../../docs/verification-prd-0002.md#signed-retention-boundary)

### Authoritative workload-key withdrawal acceptance

| Requirement | Measurable evidence |
|---|---|
| ADR 008 and I4 | Every tested replica denies a retired signing key within five seconds of the authority commit, including while its mounted trust file still contains the key. Record both command-to-denial and commit-to-denial. |
| I4 degraded operation | Valid signed requests fail closed within the request deadline during database timeout, outage or partition. Restart and recovery do not restore withdrawn authority. Verify overlap and retirement with new and previously valid proofs. |
| I4 and I6 boundaries | Verify independently deployed Compose and Kubernetes replicas. Each audience checks its own service database synchronously. Record errors, latency and resource impact separately from successful withdrawals. |

| Final PRD 0002 gate | Result for controlled development review |
|---|---|
| I1 Canonical identities | AMD64 identity and recovery passed. Provider migration and tenant restrictions retain their verified canonical identity behavior. |
| I2 Native authentication | Fresh AMD64 password, TOTP, recovery and passkey tests passed. Browser authenticator and Shell coverage follows its owning PRDs. |
| I3 External federation | Real Dex code flow, canonical mapping, replay and unavailable-provider negatives passed. |
| I4 Authorization and emergency revocation | Synchronous admission passed with old key files still mounted on two live replicas in Compose and K3s. Commit-to-denial was bounded by 255.0 ms and 258.6 ms respectively. Concurrent requests, partition, PostgreSQL outage, restart and recovery passed in both deployment fixtures. |
| I5 Audit | Signed archive and retention qualification was preserved and rerun against the new workload admission requirement. |
| I6 Deployment and release | AMD64 Compose and live K3s requalified for the measured paths. Changed services cross-built and passed emulated ARM64 component tests. Ready for owner review for controlled development integration. Native ARM64 and production release qualification remain open. |

The multi-replica tests exercised the identity audience. Audit and authorization passed their independent conformance suites. Cross-node database failover, broader downstream cache/subscription revocation and sustained production-scale verification remain separate obligations.

### Owner disposition

The owner approved `4660cc9` for controlled AMD64 development integration and accepted the tested 255.0 ms Compose and 258.6 ms K3s commit-to-denial bounds. Production release stays blocked. PRD 0003 owns cross-authority workload-key lifecycle integration and must record per-authority commits, partial failures, bounded enforcement, quarantine and recovery without resurrection. Phase 2 owns affected search and subscription paths. Native ARM64, cross-node database failover and existing infrastructure vulnerabilities remain tracked release obligations.

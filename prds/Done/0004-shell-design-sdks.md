# PRD 0004 — Shell, design system and SDKs

Owner-approved private controlled development gate passed. [Current-build evidence](../../docs/verification-prd-0004.md#current-build-controlled-development-qualification). Verification and release are separate gates. Record exact commands, results and artifacts before review.

## Scope and entry gate

Svelte shell, shared components and interactive catalog, independently released Rust, Python and TypeScript SDKs and dynamic trusted modules.

Dependencies. Published 0002–0003 contracts, ADR 007 and reviewed theme tokens for component work. Verified identity, gateway and catalog are required for browser integration.

Non-goals. Application feature implementations and untrusted UI isolation.

## Contracts and security

Mount ABI, typed contribution schemas, SDK compatibility fixtures and per-user layout preferences. Preserve published API error, resource, idempotency and cursor behavior.

Trusted digest consent, authorization-filtered contributions, CSP, strict browser context and artifact invalidation.

## Acceptance and traceability

| Source | Required observation |
|---|---|
| §§6, 10, 13; C, E, K, L | Dynamic modules mount without shell rebuild, errors contain failed mounts, disable tears down views/listeners/subscriptions and optional contribution loss is handled. Test keyboard, screen reader, responsive widths, themes, densities and SDK range parity. |
| ADR 002 provider linking | Link a real OIDC identity to the current canonical account after proving control of both in the same browser. Verify that subsequent provider sign-in resolves to that actor, an existing binding cannot be reassigned, session substitution fails, and the link produces one attributed journal entry. |
| ADR 002 provider unlinking | Unlink a verified OIDC identity from a session authenticated through an alternate provider. Deny retirement when the session uses the target provider. Verify that retirement revokes issued sessions and prevents new sign-in through the retired binding while preserving access through the alternate provider. |
| PRD 0003 retained uninstall | Require a current organization uninstall grant and explicit retained-uninstall confirmation after disablement. Reuse Registry's operation, preserve rollout target boundaries, resume an exact request after reload, and require explicit cleanup of fenced workloads before declaring completion. Retain data and journal both transitions. |
| PRD 0003 signed admission | Admit a signed manifest only with current organization admission permission. Reuse strict manifest, publisher signature and local OCI artifact validation. Verify origin and tenant boundaries, tampered inputs and duplicate admission, and record the candidate and admitting actor without publishing an application. |
| PRD 0003 installation and activation | Review an organization's admitted candidate permissions and frontend trust. Confirm against the observed generation and atomically create an attributed, fenced deployment intent. Keep publication dependent on the existing readiness and activation protocol. |
| PRD 0003 controller reconciliation | Verify an already running protected controller selects only its organization and adapter's browser-created installations. After credentials are projected, verify unattended deployment, readiness, activation, and owned cleanup when approval is withdrawn. |
| PRD 0003 release transitions | Require separate organization grants and explicit confirmation for upgrade, rollback and re-enablement. Apply the existing stateless compatibility and rollback history checks. Verify fresh fences, unpublication during replacement, predecessor cleanup before activation, and re-enablement only of the last disabled release. |

## Verification plan

Local recovery-code rotation must require fresh password and TOTP verification for the current platform session's native account. Verify that wrong credentials, foreign origins, and credentials for a different account cannot rotate codes. A successful operation replaces old codes atomically, returns new codes once, preserves the actor, and records a credential event. Verify that a replacement works once and that unused old codes are rejected.

Local password change requires the current native provider session and fresh password and TOTP verification. Verify that wrong credentials, foreign origins, and another account's credentials are denied. A successful change records one credential event, preserves the actor, and rejects the old password for subsequent sign-ins.

Individual passkey removal must list only the current local binding's opaque management identifiers and require fresh password and TOTP verification for the selected key. Verify that the removed key and pending enrollments are denied, another enrolled key still signs in as the same actor, and remove-all behavior continues to work.

Native passkey removal requires fresh local password and TOTP verification for the current session's account. Verify that all registered passkeys and pending registrations from that credential generation become unusable, while password and TOTP sign-in still reaches the same actor. Record one credential event.

Native organization authentication policy must allow an authorized installation account administrator to review configured providers and update one organization's allowlist. Verify cross-tenant and foreign-origin denial, stale and changed replay rejection, durable attribution, and rejection of a change that would exclude the administrator's current provider.

Native discovery testing must reach the deployment-configured adapter and validate its real OIDC issuer without accepting network destinations from the browser. Verify permission and origin denial and run a separate Dex sign-in to verify that an already issued platform session loses and regains organization access when the configured provider is excluded and reinstated.

Native staging must register the deployment-approved OIDC profile disabled. Activation requires its own organization grant, current installation account administration, and explicit confirmation of the provider revision. Verify that Identity requires a successful sign-in test from the same session and running adapter profile, rejects stale changes, and records one attributed receipt for each successful operation.

Native plugin disablement must let an administrator review approved plugins and explicitly withdraw one organization's approval through Registry. Verify current organization grants and scoped Registry key admission, confirmation, stale generations, exact replay, actor attribution, application withdrawal, and retained data. The native and protected operator paths must use the same catalog transition.

Chromium on AMD64 Compose and through the Restricted K3s Gateway verified passkey removal, organization provider allowlists, native Registry disablement and native signed admission with real OCI bytes. The Shell can test discovery for the deployment-configured OIDC adapter. Chromium verified pre-activation OIDC sign-in testing with a disabled provider. Native staging and activation of the deployment-approved OIDC profile passed with real Dex. General provider configuration and native binding migration remain open. On live Compose, Chromium confirmed a fenced install after reviewing permissions and frontend trust, then opened the application after protected controller readiness and activation. Native retained uninstall also passed against a real Compose controller deployment. Browser-driven upgrade, rollback and re-enablement passed against the unattended controller on live Compose and Restricted K3s. Native purge passed on live Compose and Restricted K3s with explicit browser confirmation and an independently authorized data-owner receipt. Native configuration passed in Chromium against a signed application fixture with application-owned schema, validation, persistence and audit. [Verification](../../docs/verification-prd-0004.md#browser-driven-installation-with-a-live-compose-controller)

Initial native enrollment was verified in Chromium on Compose and through the Restricted K3s Gateway. The workflow issues a time-limited invitation for one existing unbound canonical account and one configured native provider. The fixtures verified that the recipient set a password and proved control of a TOTP authenticator, then signed in as the original canonical actor. They covered administrative and origin denial, invalid tokens, login conflicts, exact invitation retry, and rejection of enrollment replay after credentials commit.

Chromium verified that authorized organization administrators can assign and remove existing permission-bearing application groups and grant or revoke exact application resource entitlements. Both fixtures covered stale revisions, changed replays, canonical journal attribution, cross-tenant denial, and rejection of changes that would give another member access the administrator lacks. Reserved administrative permissions remain at the operator boundary. Native role definition editing passed separately.

Role definition edits must modify only unassigned application groups. Adding a rule requires the current installation and organization ceilings. Verify rule addition and removal, rejection of edits to assigned or protected groups, cross-tenant denial, stale revision and replay fencing, and actor attribution. Role assignments continue to check effective access before writing.

Protected account administrator management must require a current operator-appointed administrator and fresh local password and TOTP verification for that session. Native grants apply only to eligible canonical accounts. Native withdrawal must preserve operator-appointed accounts. Verify that a browser-appointed administrator can perform account administration and cannot appoint administrators, and that withdrawal takes effect on the existing session.

Run SDK unit/contract tests, browser functional and visual tests plus manual screen-reader and keyboard checks. Use deployed identity and catalog for browser integration.

Publish SDK/client compatibility matrices, generated-client checks and migration notes. Before stable public release, documented breaking changes may replace old interfaces. After stable public release, verify the previous major during the six-month support window and document any security exception.

Implement native administration of authentication provider presets, generic configuration, test before enable, discovery, organization policy, linking, migration and supported account actions. Hide unsupported controls. Verify that neither SDK nor loaded plugin contexts receive upstream tokens or provider-specific identifiers.

Expose provider-independent SDK contracts, capability status and native provider administration for configuration, testing, policy, limitations, audit and approved replacement. Demonstrate a conforming provider switch without rebuilding a consuming plugin. Publish provider author contracts and conformance instructions.

Reserve provider-neutral AI SDK hooks and the optional Work with AI contribution. Verify reactive availability and absence/disable cleanup. Implement shared prompt/stream/preview/confirmation and AI preferences only with AI-08 and verified APIs.

Test generated clients against the same public wire contracts across Rust, Python and TypeScript. Optional framework evaluation belongs to DX-02 and cannot gate the standard Svelte/API path.

### Universal native enrollment

Use the shared invitation or protected bootstrap flow for initial administration, ordinary accounts, and organization invitations. Verify in Chromium that the account owner can scan a locally rendered QR or use the manual setup key, choose their password, verify the authenticator, save recovery codes, and sign in as the expected canonical actor. Reject invalid, expired and consumed invitations, protect setup material from redisplay after completion, and retain the existing passkey enrollment path. Authorized resets and authenticator additions or replacements must use the same interaction with current reauthentication and policy. Preserve the configured federation path.

### Implementation acceptance slices

| Source | Verification gate |
|---|---|
| Identity and browser session contract | Use same-origin secure cookie authentication through the gateway. Browser tests sign in and out with the deployed authority and reject invalid credentials and foreign origins. |
| Catalog and trusted mount ABI | Test dynamically published and withdrawn contributions without rebuilding Shell. Confirm tenant and permission filtering, verified artifacts, abort and teardown. |
| Design and SDKs | Verify accessible keyboard and responsive behavior and all three SDKs against shared versioned fixtures. |
| Platform administration | Confirm supported mutations against audited platform authorities. Track missing foundation operations explicitly. |

### Current acceptance matrix

| Acceptance | State | Evidence or remaining requirement |
|---|---|---|
| Local browser session | Verified on AMD64 Compose fixture | Real native sign-in, recovery, replay rejection, sign-out, revoked cookie and WebAuthn registration and assertion with a Chromium virtual authenticator. |
| Browser federation and account management | Partial | Canonical account ID, session expiry, passkey enrollment, Dex OIDC redirect/callback and provider-scoped organization selection passed the Compose browser fixture. Organization policy editing and self-service linking and unlinking are verified with Dex. Staging and activation passed for the deployment-approved Dex profile. General provider configuration and native binding migration remain open. |
| Tenant navigation and independently trusted module | Verified on controller-deployed fixture | Current identity and policy membership, authorized application discovery, signed entry artifact, mount and teardown, rejected mount containment and approval withdrawal. HTTP/2 authenticated forwarding delivered real fixture API responses. The controller deployed and activated the signed fixture on Compose and K3s. Chromium mounted it, reached its running API and removed the mount after permission withdrawal. The independent active ingress probe measured 982.8 ms on Compose and 1980.9 ms on K3s from policy commit to stream termination. Native browser lifecycle administration remains open. |
| Optional capability and AI controls | Partial | Signed optional providers are checked against current route authorization and readiness. Chromium verified contribution withdrawal without unmounting the application in the isolated Compose and Restricted K3s Gateway fixtures. Inference and inference-provider qualification remain with the AI PRDs. |
| Design system and accessibility | Partial | Independent theme tokens and shared Svelte components with authenticated catalog. Tested focus return, Escape, skip navigation, 320 px and 1440 px reflow, selected light/dark and system theme switching. Chromium also passed 200% text scaling at 320 px and forced colors with reduced motion at 768 px. Manual screen-reader and broader accessibility qualification remain open. |
| Official SDK contracts | Partial | Initial TypeScript, Rust and Python packages and shared fixture. Independent local package builds and shared HTTPS transport conformance passed. The same optional capability decision cases passed across all three SDKs. Generated workload authorization clients passed shared HTTPS conformance in TypeScript, Rust and Python. Generated capability status models use a common schema, and contradictory status reports suppress optional contributions across the three SDKs. Remaining generated API coverage, broader capability/resource behavior and public release qualification remain open. |
| Native platform administration | Partial | A separate hostname serves the Audit view and group creation. Compose and K3s verified a service-owned write with positive, negative and concurrency evidence. Confirmed empty-group removal passed on both targets. Membership changes for groups with no permission rules passed with current authorization, revision checks and durable actor attribution. Organization profile updates use scoped authorization and preserve the organization identifier. Confirmed removal of a member without group assignments or permission rules was verified. Addition of an eligible canonical account uses a target-bound Identity delegation and grants no roles or permissions. Native account creation, suspension and restoration passed on Compose and through the Restricted K3s Gateway. Broader credential administration, organization provisioning, broader reserved policy management, provider configuration and binding migration, catalog and lifecycle, audit management and other settings writes remain open. |
| Runtime, security and deployment | Partial | AMD64 scratch build and live Compose browser fixture. AArch64 scratch cross-build, static ELF inspection and emulated browser conformance passed. Live restricted K3s passed HTTPS asset delivery, public-port exclusion and network denial. Live K3s controller deployment, activation, browser forwarding and withdrawal passed for the signed fixture. Native ARM64 deployment and complete deployment resource evidence remain open. Existing production blockers remain. |

[Browser, SDK and image evidence](../../docs/verification-prd-0004.md)

### Administrative write acceptance

The owner authorized narrowly scoped, versioned administrative writes in each operation’s owning service. Browser isolation, existing lifecycle fences and confirmation, audit attribution, and recovery protections remain acceptance requirements.

| Boundary | Required evidence |
|---|---|
| Browser separation | Application-origin scripts cannot write to the administrative origin. The administrative origin never loads signed application modules or forwards application requests. Both origins use host-only sessions. |
| Authorization policy | Verified on Compose and K3s. Creating an empty group requires a current organization-scoped resource grant. Verify ordinary-user, cross-tenant, revoked-session and revoked-grant denial, compare-and-swap on a stale revision, and exactly one journal entry on replay. Group creation grants no authority or membership. |
| Subsequent service-owned writes | Qualify each identity, policy, registry, lifecycle and audit mutation, including scoped delegation, escalation prevention, recovery and existing destructive-operation confirmation where applicable. |
| Native retained-data purge | Allow preparation and confirmation only for an eligible retained uninstall and verified owner scope. Require a purge grant distinct from uninstall, an exact unexpired single-use confirmation and current organization generation. Chromium must verify denial for a caller with only uninstall permission, cross-organization denial, cancellation without deletion, and rejection of stale or replayed confirmation. Show completion only after Registry verifies the independent data owner's signed receipt. Check deletion and preservation of unrelated data through the owner path. |
| Native plugin configuration | Render supported settings from the application-owned schema. The application validates and persists organization-scoped writes, checks current authorization and revision, and records actor-attributed audit evidence. Verify valid edits, schema violations, stale revisions and cross-organization denial. Accept secret references where the schema permits them and keep secret values out of the Shell and audit records. |
| Account suspension and restoration (Identity) | Suspension rejects existing handles and new establishment. Restoration requires an enabled binding on an enabled provider and preserves the canonical actor. Previously issued handles stay invalid after restoration. Record both operations in the Identity journal and verify them over HTTPS against PostgreSQL. Native administration must separately prove installation-wide authority and administrator recovery protections before exposing these operations. |
| Group permission review | Verified in Chromium on Compose and through the Restricted K3s Gateway. The administrative origin requires a current organization-scoped grant to list groups and inspect explicit allow and deny rules for one group at a time. Both fixtures denied ordinary members and cross-tenant requests. The view displays rules as one input to the authorization decision. |
| Native account suspension and restoration | Verified in Chromium on Compose and through the Restricted K3s Gateway. Lookup and confirmed status changes require a current installation account administrator session and dedicated workload admission. The fixtures covered cross-origin and ordinary-member denial, protection of administrator accounts, stale revision and replay handling, actor attribution, and old session rejection after restoration. |
| Native canonical account creation | Verified in Chromium on Compose and through the Restricted K3s Gateway. Installation account administrators can create and look up a canonical account. Exact replay returns the same ID. Ordinary members, foreign origins and changed replays were denied. The fixtures recorded the canonical creator and target and confirmed the account had no provider binding or organization membership. Initial enrollment is verified separately. Broader credential administration remains open. |
| Native recovery-code rotation | Verified in Chromium on Compose and through the Restricted K3s Gateway. Foreign origins, wrong credentials, and another native account's credentials were denied. Old codes stopped working, a replacement worked once for the same canonical actor, and fp_auth recorded exactly one rotation event. |

### Visual review acceptance

| Surface | Required observation |
|---|---|
| Shared look and navigation | Verified in Chromium. Both Shells use the same compact, keyboard-operable navigation with a visible current page and readable organization labels. |
| Administrative workflows | Verified on Compose and through the K3s Gateway. Groups and audit use structured shared tables. Group creation, denied access and result messages remain connected to the existing authority. |
| Catalog and themes | The catalog is available from Account under developer tools. [Running light and dark captures](../../docs/evidence/prd-0004/visual/README.md) include both Shells, the component examples and representative administrative workflows. |

### Workspace navigation acceptance

| Boundary | Required observation |
|---|---|
| Authorized destinations | Verified in the Compose workspace and on the isolated administration origin. Installed applications with eligible modules appear directly in navigation. Selecting one fills the workspace. Plugin destinations are absent on the administration origin. |
| Address and history | Verified in Chromium. Direct entry, reload and Back/Forward resolve the same authorized organization, application and internal destination. Invalid or unauthorized destinations never mount a module. |
| Module lifecycle | Verified in the signed Compose fixture. Navigation changes abort and tear down mounts. A withdrawn application loses its navigation entry and rendered content, including after address replay. |
| Layout preferences | Verified across reloads. Navigation can collapse without hiding accessible destination labels. Density persists across reloads. |
| Empty group removal | Verified on Compose and through the K3s Gateway. A distinct administrative permission and current revision are required. Confirm the selected group in the Shell, journal one successful write per request, and reject removal if the group has members or any permission rules. |

### SDK transport follow-up

| Boundary | Required evidence |
|---|---|
| Shared HTTPS transport | Passed in containers for TypeScript, Rust and Python. The same HTTPS fixture verified wire bodies, cursor encoding, idempotency headers, error correlation, redirect denial and credential handling. |
| Reactive optional bindings | Passed in Chromium with a signed capability provider and Registry approval withdrawal through Compose and the Restricted K3s Gateway. The optional contribution disappeared within five seconds while the consumer remained mounted. |

### Controlled development integration

The owner approved this split for private AMD64 development. The original observations above remain the traceability baseline. The following follow-ups own the outstanding portions identified here. Existing security and application-facing checks continue to apply to every enabled route. Production release remains blocked.

| Retained gate | Required current-build evidence |
|---|---|
| Application contracts | Independent signed artifact builds, verified registration and navigation, typed scoped authorization and shared SDK transport for the application-facing surface. |
| Browser and administrative security | Native bootstrap and ordinary sign-in, canonical actor and host-only sessions, distinct origins, current authorization, explicit trust consent, dynamic mount/teardown and withdrawal. |
| Application lifecycle | Signed admission, install, readiness and activation, disablement, upgrade, rollback, re-enablement, retained uninstall and separate confirmation/authorization for purge. Maintain exact fences, tenant boundaries, attribution and receipt-backed completion. |
| Deployment | Live scoped controller reconciliation on Compose, applicable Restricted K3s/Helm checks and documented exact-fence credential projection. The existing fixture and owner-dev projection limitation stays explicit. |
| Accessibility | Preserve automated browser accessibility regression checks. Manual screen-reader verification remains mandatory for release, outside the private integration and Contacts entry gates. |

| Original criterion | Follow-up owner |
|---|---|
| Universal enrollment beyond bootstrap and ordinary account enrollment | [Universal native enrollment completion](../Todo/0008-native-enrollment-completion.md) |
| Generic authentication configuration, presets and browser binding migration | [OIDC profile and binding administration](../Todo/0019-oidc-profile-and-binding-administration.md) |
| Broader platform administration and subsequent service-owned writes | [Organization and audit administration](../Todo/0018-organization-and-audit-administration.md) |
| Provider-independent capability management, replacement and optional AI interfaces | [Capability provider administration](../Todo/0023-capability-provider-administration.md) |
| Remaining generated coverage, SDK parity, publication and compatibility policy | [SDK contract completion](../Todo/0021-sdk-contract-completion.md) |
| Manual and broader accessibility, native ARM64, production deployment and security qualification | [Foundation release qualification](../Todo/0009-foundation-release-qualification.md) |

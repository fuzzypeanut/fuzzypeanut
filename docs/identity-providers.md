# Identity provider contract 1.0.0 for PRD 0002

The platform owns immutable opaque user IDs, profiles and preferences, organization membership and policy, application permissions, resource ownership, capability grants, audit principals, sessions, and workload authorization. The bundled independently deployable fp_auth is the default. Local login works offline. Provider credentials and tokens terminate at the identity boundary. Applications and both SDKs use the platform actor and authorization APIs exclusively. External federation, human sessions, workload credentials and delegation have distinct trust policies.

## Provider interface

The versioned adapter accepts operator-owned configuration references, a server-owned authentication transaction identifier, and protocol input. Required operations are config validation, capability discovery, begin/complete authentication, verified identity resolution, normalization, provider health, session lifecycle hooks and supported account-action discovery. Link and unlink are audited platform operations performed after adapter verification. Provider-specific actions advertise a target type and require the appropriate user or administrator authorization. Optional operations are provisioning, group sync, upstream revocation, federated logout, token exchange, credential management and recovery. Report unsupported with typed UNSUPPORTED_CAPABILITY. Report degraded availability separately and never substitute a weaker flow.

Completion resolves a verified provider identity and minimal allowlisted claims. OIDC mappings use exact verified issuer and subject. Other protocols require a documented stable verifying authority and subject. Store provider configurations independently from identity mappings. Enforce uniqueness of each verified external key and bind it to one immutable internal ID. Never link based on email, username or display name. Linking requires authenticated proof of both identities or a separately authorized audited migration; unlinking requires step-up or authorized migration with a recovery path. Provider removal revokes eligibility without altering users or resources. Log initiator, affected principal, operation and outcome without tokens, secrets or claims. Use persisted replay protection and atomic link mutations.

Run multiple configurations concurrently with installation defaults and stricter organization allowlists. Add, validate, test before enable, restrict, disable, migrate and remove through native administration. Explicit strongly authenticated audited break-glass access is an operator policy; outages never authorize fallback. Reevaluate active platform sessions when policies, mappings or grants are revoked. Document upstream logout/revocation limitations independently of platform guarantees.

The Shell discovery check invokes the deployment-configured OIDC adapter's discovery validation. The adapter uses its deployment-approved IP and TLS trust to check the issuer and endpoint metadata and retrieve the published signing keys. The browser receives a discovery outcome. Authorization requires a current installation account administrator with permission to manage sign-in policy for the selected organization.

To admit self-service account linking for a configured adapter, enable `accountLinking` in the Gateway federation configuration, set `FP_OIDC_ACCOUNT_LINKING=1` on the wrapper, and explicitly allow its admitted Identity key the `identity:link-federated-account` scope. The authenticated account starts the link in its Account view and signs in at the provider. The callback checks the original platform session and submits a one-time proof for the verified issuer and subject. Identity creates the binding and journals the actor in one transaction. Linking preserves the platform session and rejects reassignment of an existing provider identity.

Moving sign-in to another provider is separately admitted with Gateway `accountMigration` and the destination adapter's `identity:migrate-federated-account` scope, again under `FP_OIDC_ACCOUNT_LINKING=1`. From a live session on its current provider, the account chooses an enabled provider and proves ownership of the replacement identity there. In one transaction Identity consumes the one-time proof, binds the proven issuer and subject to the same canonical actor, retires the current session's binding, revokes that binding's sessions (including the initiating one) and journals both changes. An identity already bound to any account is refused and nothing changes. A replayed proof, an expired proof, or a session that is no longer current is denied. Grants, memberships and history keep the actor ID, so they are unaffected. The protected operator `migrate-binding` command remains the procedure for an operator-run migration (PRD 0005).

Unlinking is separately admitted with Gateway `accountUnlinking` and the adapter's `identity:unlink-federated-account` scope. The wrapper uses `FP_OIDC_ACCOUNT_LINKING=1` for both account operations. The user starts from an active session on a different provider and verifies the identity being retired using the OIDC flow. Identity disables that exact binding and revokes its sessions while preserving the alternate sign-in. The retired identity key stays reserved to prevent reassignment. The protected operator and migration commands share the retirement function.

A sign-in, a link and every other flow with the provider ends at a page of the Shell, also when the provider is slow. The provider has six seconds to confirm it. After that nothing was changed, and the page offers to try again. When Identity did not answer in time, the page says that the result is not known.

## Installing without fp_auth (PRD 0041)

fp_auth is the default, not a requirement. An installation may select an external OpenID Connect provider instead (`FP_IDENTITY=oidc` with Compose, `identity.provider: oidc` with Helm; see [INSTALL.md](../INSTALL.md#using-an-external-identity-provider)). It then runs no fp_auth workload and has no fp_auth database. Two generic OIDC adapters, one per Shell origin, share one provider registration (`oidc`), one proof key and one database.

- **Invitations.** Bootstrap, organization and recovery invitations are accepted by signing in at the provider. Identity binds the verified issuer and subject to the invited account and consumes the invitation in one transaction (`identity:accept-federated-invitation`). It never links by email, username or display name.
- **Appointing an administrator** requires a fresh provider sign-in: `prompt=login` and `max_age=300`, with the ID token's `auth_time` at most 300 seconds old, and the configured `acr` when the adapter sets `FP_OIDC_STEP_UP_ACR` (`identity:step-up-account-administrators`). Otherwise the change is refused with `STEP_UP_REQUIRED`. Multi-factor authentication is the provider's job. When the ID token reports neither `mfa` or two methods in `amr` nor the required `acr`, the administrative Shell warns that multi-factor authentication was not reported. Owner decision 2026-12-17, open to revision.
- **Device credentials.** CardDAV and CalDAV device passwords are fp_auth credentials. Without fp_auth, creating one answers 409 `DEVICE_CREDENTIALS_UNAVAILABLE`, and the Contacts and Calendar panels explain it. Owner decision 2026-12-17, open to revision.
- **Native credentials** (password, TOTP, passkeys, recovery codes) are not offered: `/api/v1/auth/local/*` answers 404 except sign-out and `devices` (409 above), and the Shell hides their controls.

Tested against Keycloak 26.4 (digest-pinned, test-only, in `tools/installer/tests/oidc.sh`).

## Provider families and delivery

| Provider | Planned integration |
|---|---|
| fp_auth | Local credential store, reviewed password hashing, WebAuthn/passkeys, TOTP, recovery codes, secure recovery, administrator/user and session management, revocation, rate limits, brute-force controls, audit and one-time administrator bootstrap. Reuse reviewed libraries. Publishing a general-purpose OIDC/SAML server is outside this contract. |
| Keycloak, Authentik, Authelia, ZITADEL, Pocket ID, Okta, Microsoft Entra ID, Google Workspace | Standards adapters with qualified configuration presets where applicable. Vendor-specific implementation only when protocol or security semantics require it. |
| Generic OpenID Connect | Supported authorization code with PKCE, state and nonce. Verify issuer, subject, audience, signature, expiry and applicable claims, prevent replay, constrain redirects and securely rotate keys. Verify discovery egress and redirects under SSRF policy. |
| Generic SAML 2.0 | Later standards adapter with reviewed assertion validation, relying-party boundaries and conformance fixtures. |
| Cloudflare Access | Access gateway integration. Authenticate cryptographically verified assertions from the configured authority. Reject unsigned and untrusted headers. |

Implement canonical identities, interface and common conformance suite first, then fp_auth and generic OIDC. Qualify at least one independently deployed external OIDC provider as an end-to-end test dependency. Demonstrate coexistence, organization policy and migration, then deliver remaining presets/protocol families in dependency-ordered work. Document which adapters were actually tested.

## Acceptance for PRD 0002

1. A fresh local installation using only fp_auth and required local infrastructure authenticates and accesses an authorized resource.
2. A configured external OIDC provider authenticates into the same canonical actor representation, with unchanged plugin source or configuration contracts.
3. Multiple providers coexist; organization policy denies disallowed providers. Migration preserves identifiers, resources, grants and audit continuity.
4. Adapters reject forged, expired, replayed, wrong-audience, incorrectly scoped or improperly signed assertions. Unsafe automatic linking and outage downgrade are denied.
5. Audit configuration, linking, unlinking and migration. Demonstrate adapter conformance and capability-aware account management for each implemented provider.

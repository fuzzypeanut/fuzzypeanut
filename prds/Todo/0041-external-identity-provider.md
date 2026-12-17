# PRD — External identity provider without fp_auth

Status: **Approved 2026-12-17 ([decision register](../../docs/decisions.md#identity-contextual-actions-component-repositories-and-mail-hosting-owner-directed-2026-12-17)). Implementation not started.** It closes divergence D-1 of the [architecture gap analysis](../../docs/architecture-gap-analysis.md).

## Decision

The owner's words (2026-12-12): "There HAS to be an identity provider, it doesn't have to be fp_auth, it could be keycloak, etc".

The [decision register](../../docs/decisions.md#product-architecture-directive-answers-owner-directed-2026-12-12) records it. An identity provider is required, but it need not be fp_auth. Keycloak or another conforming IdP is acceptable. An installation configured with an external IdP must work with no fp_auth workload. The ADR 002 owner condition "fp_auth is mandatory in the default install" now covers only the default install, so fp_auth stays the default.

## Problem

Identity, the Gateway and the generic OIDC adapter already support an external IdP that runs alongside fp_auth ([PRD 0002](../Done/0002-identity-authorization-audit.md), [PRD 0019](../Done/0019-oidc-profile-and-binding-administration.md), tested against real Dex). Identity doesn't need fp_auth: `FP_ENROLLMENT_PROVIDER_ID` is optional (`components/identity/src/main.rs`), and so is the Gateway's `localAuth`. The installation, however, hard-wires fp_auth:

| Place | What is hard-wired |
|---|---|
| `tools/installer/plan.py` | `CORE` contains `fp-auth`. `COMPOSE_IMAGES` maps `fp-auth` and `admin-auth`. |
| `tools/installer/suite.sh` | `platform=(… fp-auth admin-auth …)`. It always provisions the `fp_auth` database, runs `fp-auth … migrate`, registers the provider (`add-provider fp_auth urn:fp:auth:local fp.local.provider`) and bootstraps the first administrator with `bootstrap-enrollment "$actor" fp_auth`. `recover-administrator` retires fp_auth credentials. |
| `tools/installer/compose.yaml` | Always renders `fp-auth` and `admin-auth`. |
| `components/deploy/helm/suite/templates/platform.yaml` | Always renders `fp-auth` and `admin-auth`. Identity gets `FP_ENROLLMENT_PROVIDER_ID=fp_auth`. The installer configures no OIDC adapter (`oidcProviders: []`). |
| `admin-auth` | The administrative Shell origin signs in only through this second fp_auth instance. |
| Gateway (`components/gateway/src/main.rs`) | `accountRoleAdministration` is refused without `localAuth`, because appointing an administrator needs fresh local password and TOTP ([PRD 0004](../Done/0004-shell-design-sdks.md)). Authenticator reset and local enrollment use fp_auth. CardDAV and CalDAV device credentials are forwarded to `local_auth` (`carddav.rs`). |
| [PRD 0052 R-6](0052-component-repositories.md) | Says fp-auth is needed before any administrator exists. |

## Goal

An operator chooses the identity provider at installation: bundled fp_auth (the default) or an external OIDC IdP such as Keycloak. With an external IdP, the Compose and Helm installations run no fp_auth workload and have no fp_auth database. The first administrator enrolls through the IdP, manages users and opens all seven applications.

## Design

### Choosing the provider

- **Compose.** `FP_IDENTITY=fp_auth` (the default) or `FP_IDENTITY=oidc`. With `oidc`, the operator also supplies `FP_OIDC_ISSUER`, `FP_OIDC_CLIENT_ID` and `FP_OIDC_CLIENT_SECRET_FILE`, plus `FP_OIDC_EGRESS`, the approved IdP addresses. `suite.sh` writes the [PRD 0019](../Done/0019-oidc-profile-and-binding-administration.md) profile catalog from these inputs. It then runs two OIDC adapter instances, one per Shell origin (`app` and `admin`). `suite.sh` prints the two redirect URIs to register at the IdP.
- **Helm.** `identity.provider: fp_auth | oidc`. With `oidc`, `oidcProviders` must contain an `app` entry and an `admin` entry (`shell: admin`). Otherwise `helm template` fails with a message that names the missing entry. The existing `oidc.yaml` template, profile catalog and egress NetworkPolicy are reused as they are.
- **Preflight.** Before it changes anything, the installer fetches the issuer's discovery document over HTTPS from an approved address. It checks that the `issuer` matches exactly and that the code flow with PKCE `S256` is supported. A failure stops the install with a stable message and leaves nothing behind.
- **No switch in place.** The installer refuses to change `FP_IDENTITY` on an existing installation. Adding an external IdP to an fp_auth installation already works (PRD 0019 coexistence and binding migration). Removing fp_auth from a running installation is a follow-up.
- **Provider independence (ADR 009).** Only standard OIDC is used. Keycloak, Authentik and others are configurations of the generic adapter. No vendor SDK and no vendor-specific code are added.

### What is omitted and what is kept

| With `oidc` | Omitted | Kept |
|---|---|---|
| Workloads | `fp-auth`, `admin-auth` | Identity, Authorization, Audit, Registry, fetcher, Gateway (`app`, `admin`), Shell, controller, activator, storage, and two `oidc-<id>` adapters |
| Databases | `fp_auth` database and roles | Every other module's own database, including the adapter's (ADR 001, D-7) |
| Images | `fp-auth` (not built or pulled) | All others. `plan.py` makes `fp-auth` part of the selection, not of `CORE`. |
| Identity setup | `add-provider fp_auth …` | `add-provider <id> <issuer> oidc-<id>` and `enable-provider`. `FP_ENROLLMENT_PROVIDER_ID` names the OIDC provider. |
| Gateway | `localAuth`; all `/api/v1/auth/local/*` routes answer 404 | Federation routes; account administration with IdP step-up (below) |
| Backup, restore, update | The fp_auth database | Every remaining database, same procedure |

### First administrator

- **Bootstrap.** `suite.sh install` creates the anchor administrator's canonical account as it does today. It then runs `bootstrap-enrollment "$actor" <oidc-provider-id>`, which already takes a provider ID (`components/identity/src/operator.rs`). It prints the same single-use, one-hour invitation link.
- **New: federated invitation acceptance.** Opening the link starts the OIDC flow. On the callback, Identity binds the verified issuer and subject to the invited account in one transaction and consumes the invitation. Today a federated identity can only be linked from an existing session, so this is the one new Identity path. It never links by email, username or display name ([identity providers](../../docs/identity-providers.md)). The same path accepts [PRD 0008](../Done/0008-native-enrollment-completion.md) organization invitations, so the administrator can add members whom the IdP authenticates.
- **Administrator step-up.** Appointing an administrator needs fresh authentication. With fp_auth that means password and TOTP. With an external IdP, the Gateway starts a new authorization request with `prompt=login` and `max_age=300`. Identity accepts the result only when the ID token's `auth_time` is at most 300 s old (OIDC Core requires `auth_time` when `max_age` is sent). A missing or stale `auth_time` refuses the change with `STEP_UP_REQUIRED`. The profile may also name a required `acr` value. Requiring MFA is the IdP's job, and an operator who needs it configures it there. The Gateway's `accountRoleAdministration` check accepts `localAuth` or a step-up-capable OIDC adapter.
- **Recovery ([PRD 0006](../Done/0006-initial-administrator-recovery.md)).** With `oidc`, `suite.sh recover-administrator` contains the account through the existing Identity `recover-account`: it retires the binding and revokes sessions and device credentials. It issues a federated recovery invitation instead of an fp_auth one and skips fp_auth retirement. Accepting the invitation binds the IdP identity that signs in. Recovering the IdP account itself (a lost password or MFA) is the IdP's job.

### Features that need fp_auth

- **Native credentials** (password, TOTP, passkeys, recovery codes, authenticator reset, local enrollment): not offered. The Shell hides their controls (PRD 0019 AC9), and their routes answer 404.
- **CardDAV and CalDAV device credentials**: refused with `DEVICE_CREDENTIALS_UNAVAILABLE` (HTTP 409). The Connected devices panels in Contacts and Calendar explain that the installation's identity provider doesn't support them. Whether to move device credentials out of fp_auth is an owner question (below).

### Not in this PRD

IdP group mapping (D-8) is a separate new PRD in the gap analysis ("New: IdP group mapping"). It is a follow-up here, because nothing in this PRD reads group claims. Others: SAML, SCIM, and removing fp_auth from a running installation.

## Requirements

| ID | Requirement |
|---|---|
| IDP-R1 | Compose and Helm choose `fp_auth` (default) or `oidc` at install, with preflight and the input checks above. |
| IDP-R2 | With `oidc`, no fp_auth workload, image, database, role or provider registration exists. Everything else in the table is kept. |
| IDP-R3 | Federated invitation acceptance binds a verified IdP identity to an invited canonical account: bootstrap, organization and recovery invitations. |
| IDP-R4 | Administrator appointment works through IdP step-up (`prompt=login`, `max_age`, `auth_time`, optional `acr`). |
| IDP-R5 | Features that need fp_auth are hidden and refused with documented responses. |
| IDP-R6 | The default fp_auth installation is unchanged. |
| IDP-R7 | Documentation: [INSTALL.md](../../INSTALL.md), [identity providers](../../docs/identity-providers.md) and PRD 0052 R-6, which changes to "when the installation selects fp_auth". |

## Acceptance criteria

| ID | Criterion | Measure |
|---|---|---|
| IDP-1 | `FP_IDENTITY=oidc suite.sh install` against Dex completes unattended. `docker ps -a` shows no `fp-auth` or `admin-auth` container. No `fuzzypeanut-fp-auth` image is present. `\l` lists no `fp_auth` database, and no `fp_auth*` role exists. | Installer CI, Compose |
| IDP-2 | `helm install` with `identity.provider: oidc` against Dex runs no `fp-auth` or `admin-auth` Deployment or Secret on Restricted K3s. A values file that lacks an `admin` adapter entry fails `helm template` with the documented message. | Installer CI, Helm |
| IDP-3 | Preflight refuses a wrong issuer, an HTTP issuer, an unapproved address and a provider without PKCE `S256`. Each refusal happens before any container, Pod or database exists. | Installer unit tests and one CI case |
| IDP-4 | The bootstrap invitation, opened in a browser with no cookies, signs in at Dex and lands the anchor administrator in the administrative Shell. The canonical actor ID is the one `suite.sh` created. Reusing the link, or using it after one hour, is refused, and nothing changes. A second Dex user can't consume it. | Installer Chromium; Identity tests |
| IDP-5 | The administrator invites a member. The member accepts by signing in at Dex and joins the organization once, with no scopes. | Installer Chromium `members` phase in `oidc` mode |
| IDP-6 | Appointing an administrator with a fresh IdP sign-in succeeds. With `auth_time` older than 300 s or missing, it is refused with `STEP_UP_REQUIRED` and nothing changes. | Gateway and Identity tests; Chromium against an IdP that honours `max_age` |
| IDP-7 | The administrator and the invited member open all seven applications with live APIs. | Installer Chromium `apps` phase in `oidc` mode |
| IDP-8 | Every `/api/v1/auth/local/*` route answers 404. The Shell shows no password, authenticator, passkey or recovery-code control. Creating a CardDAV/CalDAV device credential answers 409 `DEVICE_CREDENTIALS_UNAVAILABLE`, and the panel shows the explanation. | Gateway tests; Chromium |
| IDP-9 | `suite.sh recover-administrator` in `oidc` mode makes earlier sessions answer 401 at both Shell origins. Its invitation binds the Dex identity that accepts it, to the same actor ID. A rerun is safe. | Installer recovery phase in `oidc` mode |
| IDP-10 | With Dex stopped, sign-in shows an error and falls back to no other provider. Signed-in sessions behave as ADR 008 requires, and the applications keep serving. Sign-in works again after Dex restarts. | Installer CI case |
| IDP-11 | `suite.sh update`, backup and restore pass in `oidc` mode. | Installer CI `upgrade` phase in `oidc` mode |
| IDP-12 | IDP-1, IDP-2, IDP-4, IDP-5 and IDP-7 pass on AMD64 and ARM64. The existing fp_auth jobs keep passing unchanged. | `installer.yml` |

## Test plan

- **IdP in CI.** Dex at the digest already pinned in `components/oidc-wrapper/tests/run.sh` and `components/shell/tests/run-browser.sh`, with static test users. It runs as its own container outside the suite, on Compose, and outside the release namespace on K3s, so it is reached as an external IdP over approved egress. Dex is a test dependency and doesn't ship.
- **Jobs.** An `oidc` variant of the `clean-install`, `helm` and `upgrade` jobs in `installer.yml` on AMD64 and ARM64. The installer Chromium phases run with an IdP sign-in step instead of local enrollment.
- **Step-up.** IDP-6 needs an IdP that honours `max_age` and returns `auth_time`. Increment 1 checks whether the pinned Dex does. If not, that one case runs against a digest-pinned Keycloak container, also test-only. Keycloak is the owner's named example. Either way, the platform code stays generic OIDC.

## Increments

1. **Federated invitation acceptance and step-up** in Identity and the Gateway, with service tests against Dex. Settles the step-up IdP for CI. IDP-R3, IDP-R4; IDP-4 and IDP-6 at service level.
2. **Installer and Helm selection** with preflight, omission and recovery, and the CI `oidc` jobs. IDP-R1, IDP-R2, IDP-R5 to IDP-R7; IDP-1 to IDP-12.

## Traceability

| Requirement | Acceptance | Implementation | Verification |
|---|---|---|---|
| IDP-R1 | IDP-2, IDP-3 | `tools/installer/suite.sh`, `plan.py`, `compose.yaml`; Helm `values.yaml`, `platform.yaml`, `oidc.yaml` | Installer unit tests; `installer.yml` `oidc` jobs |
| IDP-R2 | IDP-1, IDP-2, IDP-11 | Same files, conditional on `FP_IDENTITY` / `identity.provider` | `installer.yml` `oidc` jobs |
| IDP-R3 | IDP-4, IDP-5, IDP-9 | Identity invitation acceptance (new migration); Gateway federation callback; `suite.sh recover-administrator` | Identity and oidc-wrapper tests; installer Chromium |
| IDP-R4 | IDP-6 | Gateway `accountRoleAdministration` condition and step-up request; Identity `auth_time`/`acr` check | Gateway and Identity tests; Chromium against the step-up IdP |
| IDP-R5 | IDP-8 | Gateway local routes; `carddav.rs`; Shell, Contacts and Calendar device panels | Gateway tests; Chromium |
| IDP-R6 | IDP-12 | No change to the default path | Existing `installer.yml` jobs |
| IDP-R7 | — | INSTALL.md, identity-providers.md, PRD 0052 R-6 | Review |

## Dependencies

- [PRD 0019](../Done/0019-oidc-profile-and-binding-administration.md) adapter, profile catalog and Helm template. [PRD 0008](../Done/0008-native-enrollment-completion.md) invitations. [PRD 0006](../Done/0006-initial-administrator-recovery.md) recovery.
- [PRD 0031](../Done/0031-installation-from-sources.md) increment 7 PR B and [PRD 0040](0040-official-container-distribution.md) change the installer at the same time. This PRD lands after them, or rebases onto them. It doesn't block the vertical slice (gap analysis section 4).

## Owner answers (2026-12-17)

Both questions below take the recommendation, open to revision later: device credentials are refused in `oidc` mode with a documented code, and a fresh IdP sign-in is the step-up for appointing administrators, with MFA left to the IdP and a warning in the administrative Shell when the IdP does not report MFA (`amr`/`acr`).

1. **Device credentials without fp_auth.** CardDAV/CalDAV device passwords live in fp_auth. This PRD refuses them in `oidc` mode with a documented code, so phones can't sync contacts or calendars on such an installation. The alternative is to move device credentials into Identity, which is a separate PRD. Is refusal acceptable for now?
2. **Step-up.** Is a fresh IdP sign-in (`prompt=login`, `max_age=300`, verified `auth_time`) an acceptable equivalent of fp_auth's password-plus-TOTP for appointing administrators, with MFA left to the IdP's configuration?

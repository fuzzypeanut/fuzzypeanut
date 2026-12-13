# Follow-up PRD — OIDC profile and binding administration

Status: **Done** (definition of done, 2026-12-13). Implemented and CI-verified on AMD64. ARM64 and Restricted K3s browser runs moved to [PRD 0061](../Todo/0061-foundation-release-qualification.md); the screen-reader review is on the [owner checklist](../../docs/owner-checklist.md#screen-reader-reviews).

Owner-approved transfer from [PRD 0004](../Done/0004-shell-design-sdks.md#controlled-development-integration).

## Dependencies

PRD 0002 canonical ownership, generic OIDC adapter and PRD 0004 approved-reference and pre-activation workflows.

## Acceptance and traceability

- Implement native administration of authentication provider presets, generic configuration, test before enable, discovery, organization policy, linking, migration and supported account actions. Hide unsupported controls. Verify that neither SDK nor loaded plugin contexts receive upstream tokens or provider-specific identifiers.
- Complete browser selection and editing of deployment-approved endpoint and isolated credential references. Reject unapproved, HTTP and arbitrary destinations and inline secret values. Preserve origin and session binding, separate activation authorization, tested revision, attributed journaling and replay protection.
- Verify browser binding migration with proof of ownership, rejection of a claimed destination, old session withdrawal and preserved actor, grants and audit history. PRD 0005 retains the actual provider migration exercise through the protected operator operation.

## Approved implementation decisions (owner, 2026-12-10)

1. One adapter per approved catalog profile, chosen by the operator. The browser picks which configured profile to stage, test and activate; there is no hot reload.
2. Editing means choosing among existing approved catalog entries. The browser never sends a URL, address, client ID or secret.
3. Each profile has a stable ID derived from provider ID, profile name, issuer, endpoint reference, credential reference and client ID. A changed configuration yields a new ID and invalidates earlier tests.
4. Browser migration: signed in through the old provider, the user proves the new identity; one transaction links it, retires the old binding, revokes its sessions and journals. A claimed destination is refused. Actor, grants and history are kept. The old provider stays enabled. PRD 0005 keeps the operator migrate-binding exercise.
5. Identity migration 0021 belongs to this PRD.
6. No upstream token or provider-specific identifier reaches SDK or plugin contexts.
7. Verification runs in GitHub CI.

## Measurable acceptance criteria

| ID | Criterion |
|---|---|
| AC1 | `GET /api/v1/admin/authentication-providers` lists every configured profile with provider ID, issuer, endpoint and credential aliases, profile ID, generation and state, without secrets, file paths or addresses. The profile ID is stable across restarts. |
| AC2 | Stage, discovery, sign-in test and activation under `/{providerId}` reach only that configured adapter. An unknown provider returns 404; any request body (issuer, URL, address, client ID, secret) returns 400. |
| AC3 | Activation needs `.activate`, a session-bound test of the same revision and profile, and the profile recorded at staging; a changed catalog entry returns 409. An exact replay returns the same result; a conflicting reuse returns 409. |
| AC4 | Each stage and activation journal entry records actor and provider; its receipt records profile ID and endpoint and credential references. |
| AC5 | The adapter still rejects unapproved and HTTP endpoints, unknown credential references and inline secrets when it loads. |
| AC6 | Browser migration keeps the actor ID, memberships and earlier journal entries, disables the old binding, revokes its sessions, and the new identity can sign in. |
| AC7 | Migrating to an identity already bound returns 409 and changes nothing. |
| AC8 | Migration without a live session, with a replayed proof, or with an expired proof or flow is denied and changes nothing. |
| AC9 | The sign-in page and the admin UI offer only enabled providers and supported actions. |
| AC10 | Browser bootstrap data and plugin mount contexts contain no upstream token, issuer or subject. |

Traceability and results: [verification record](../../docs/verification-prd-0019.md).

## Verification status

Dex discovery, pre-activation testing, activation of a deployment-managed profile, organization policy, linking and unlinking passed browser verification under PRD 0004. Multi-profile selection, profile-bound activation and browser migration are implemented on `prd/0019-oidc-profile-binding-administration`; their hosted CI results are in the [verification record](../../docs/verification-prd-0019.md).

**Release-gate run on main `7ee047e` (2026-12-11).** `platform-identity`, `platform-oidc-wrapper`, `unit (gateway)`, `sdk` and `shell-browser` passed on AMD64 in [48699052928](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699052928).

**Chromium migration cases passed** on `76abd67` (pull request #77): `shell-browser` with `FP_TEST_PROVIDER_MIGRATION=1` on AMD64, [run 48813928354](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48813928354/job/150097350495). Proof of ownership, claimed-destination refusal, tampered routing denial, old session withdrawal, and preserved actor, memberships and journal history. [Evidence](../../docs/verification-prd-0019.md#browser-migration-run-76abd67)

Moved out under the 2026-12-13 definition of done:

- ARM64 and Restricted K3s/installer runs of the browser cases, including migration, to [PRD 0061](../Todo/0061-foundation-release-qualification.md). `shell-browser` is AMD64 only and the installer configures no OIDC adapter.
- The manual screen-reader review, to the [owner checklist](../../docs/owner-checklist.md#screen-reader-reviews).

[Evidence](../../docs/verification-prd-0019.md#release-gate-run-on-main-7ee047e) [Original acceptance](../Done/0004-shell-design-sdks.md) · [Verification record](../../docs/verification-prd-0004.md)

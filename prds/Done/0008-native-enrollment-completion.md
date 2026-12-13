# Follow-up PRD — Universal native enrollment completion

Status: **Done** (definition of done, 2026-12-13). Implemented and CI-verified; the manual screen-reader review is on the [owner checklist](../../docs/owner-checklist.md#screen-reader-reviews).

Owner-approved transfer from [PRD 0004](../Done/0004-shell-design-sdks.md#controlled-development-integration).

## Dependencies

PRD 0004 shared invitation, canonical identity and existing credential flows.

## Acceptance and traceability

- Complete organization invitations, authorized authenticator resets, and subsequent authenticator enrollment or replacement using the shared interaction. Future native creation paths must reuse it.
- Keep invitations expiring and single-use. Restrict account access until policy is satisfied. Require fresh reauthentication for existing credential changes and verify the new authenticator before activation. Preserve canonical identity, password ownership, recovery and passkeys, prevent secret redisplay, and never send setup material to external services or logs. Preserve federated access where policy permits it.
- Verify invalid, expired and consumed invitations and setup replay, reset authorization and secret isolation, recovery, passkey continuity and federation in Chromium.

## Agreed adjustments (owner-approved plan)

1. **Organization invitation** is one invitation. It is issued from the organization's membership view. When enrollment completes, the account joins the inviting organization as a plain member, with no scopes or groups. Authorization owns membership, so Identity delivers it after completion through a typed internal contract. Authorization re-checks the inviter's `platform.organizations.members.add` permission at admission.
2. **Authenticator reset of another account** is open to installation account administrators. The anchor administrator (`operator_managed`) is never a target and keeps `suite.sh recover-administrator`. A non-anchor administrator may reset another non-anchor administrator, and the reset is audited. Resetting yourself is refused; use self-service replacement instead. The administrator reauthenticates with password and authenticator code at the moment of the reset.
3. **A reset** keeps federated bindings. It disables native bindings and retires every native factor: password, TOTP, recovery codes and passkeys. It revokes all sessions and device credentials. It then issues a one-hour, single-use reset invitation, completed through the shared Enrollment interaction.
4. **Federated-only accounts** add native credentials through an administrator's ordinary or organization invitation. Self-service native enrollment by a federated user is out of scope.

Implementation choices made while building, recorded here because they differ from the plan's first draft:

- Identity signs the membership admission with its existing delegation key (scope `authorization:check`, action `platform.organizations.members.add`, the inviter as subject). Authorization already trusts that key, so no new workload key or trust entry is needed. Identity only gains Authorization's origin and CA.
- The Authorization migration is `0014_invited_member.sql`, because PRD 0018 owns 0013.
- fp_auth needs migration `0010_administrator_reset.sql`. The runtime role could not previously disable a credential account, and Audit needs the administrator as actor of the retirement.
- The reset route takes an `Idempotency-Key` but no `If-Match`. A reset is not a compare-and-set of a visible revision; a disabled or changed target is refused under lock.

## Acceptance criteria

- **AC1 Organization invitation.** Only an administrator who passes the Authorization `platform.organizations.members.add` check for the organization can issue one. Completing it makes the account a member exactly once, with empty scopes and groups. If the inviter lost the permission before delivery, no membership is added and a `denied` audit event is recorded.
- **AC2 Single use and expiry.** A reset or organization invitation cannot be accepted twice. Expired, revoked, consumed, unknown and replayed setup or finish requests are refused, and nothing changes.
- **AC3 Reset authorization.** A reset needs an administrator session and fresh correct password and authenticator code for that session's exact binding. It is refused for:
  - a non-administrator;
  - the anchor administrator as target;
  - a self-target;
  - stale or wrong credentials;
  - a disabled target;
  - a request ID reused with a different body.

  An exact retry returns the same result.
- **AC4 Reset containment.** After a reset, the target's old password, TOTP, recovery codes, passkeys, sessions at both Shell origins and device credentials are all refused. The canonical account ID, organization membership, data and federated bindings are unchanged.
- **AC5 Reset completion.** The reset invitation binds a new native subject. The new authenticator is verified with a code before it activates, and new recovery codes are shown once. The original canonical account signs in afterwards and can enroll a passkey.
- **AC6 Self-service replacement** still requires fresh reauthentication and leaves passkeys and the other credentials working.
- **AC7 Federation.** A federated-only account completes native enrollment through an invitation, and its federated binding is kept. A reset keeps federated bindings too, so federated sign-in still works wherever the organization's authentication policy allows that provider.
- **AC8 Secret isolation.** The browser response to a reset or invitation contains only `expiresAt`. TOTP seeds, passwords, recovery codes and invitation tokens never appear in Audit payloads, service logs or any outbound request except to the issuing native provider and Identity. Setup material is never shown again after finish.
- **AC9 Audit.** Each new mutation writes metadata-only outbox records: reset request, containment, session revocation, device revocation, credential retirement, reset completion, invitation issue, and membership admitted or denied.
- **AC10 One interaction.** Every enrollment path (bootstrap, ordinary, organization, recovery, reset) uses `Enrollment.svelte` and `AuthenticatorSetup.svelte`. There is no second setup UI.

## Traceability

| AC | Implementation | Verification |
| --- | --- | --- |
| AC1 | Identity 0020 `issue_account_invitation(... organization)`, `membership_outbox`, `src/membership.rs`. Authorization 0014 `admit_invited_member` and `POST /internal/v1/authorization/invited-members`. Gateway pre-check in `admin_account`. Shell `OrganizationMembers.svelte` | Authorization `tests/run.sh` (idempotent admission, denied inviter). Installer Chromium `members` phase (organization invitation leads to membership) |
| AC2 | Identity 0020 `accept_account_invitation` | fp-auth `FP_TEST_ADMIN_RESET` (consumed, replayed and expired reset invitations). Installer Chromium (invalid and consumed invitation, setup replay) |
| AC3 | Identity 0020 `reset_account_authenticator`. fp_auth `PasswordOperation::ResetAuthenticator`. Gateway `local_auth` route | fp-auth `FP_TEST_ADMIN_RESET` denial matrix and exact retry. Installer Chromium (wrong credentials refused) |
| AC4 | Identity 0020 containment. fp_auth `credentials::retire_subjects` | fp-auth `FP_TEST_ADMIN_RESET`. Installer Chromium (old sessions and factors refused) |
| AC5 | Shared enrollment routes, unchanged | fp-auth `FP_TEST_ADMIN_RESET`. Installer Chromium (re-enrollment, same canonical account, data kept) |
| AC6 | Existing code, unchanged | `FP_TEST_REPLACE_AUTHENTICATOR`. Installer Chromium (replacement) |
| AC7 | Identity 0020 provider-scoped invitation and reset rules | fp-auth `FP_TEST_ADMIN_RESET` (federated binding survives a reset; a federated-only account enrolls natively). Shell Chromium `FP_TEST_FEDERATED_ENROLLMENT` against Dex |
| AC8 | fp_auth reset response filter. Token digests only in Identity | fp-auth `FP_TEST_ADMIN_RESET` (response keys, outbox columns, service log scan). Installer Chromium (response keys) |
| AC9 | Identity 0020 audit trigger and membership outcome. fp_auth `admin_retire` event | fp-auth `FP_TEST_ADMIN_RESET` outbox assertions. Authorization `tests/run.sh` |
| AC10 | `Accounts.svelte` and `OrganizationMembers.svelte` hand out codes only. `Enrollment.svelte` is the only setup UI | Installer Chromium (each path goes through the same Enrollment screen) |

## Verification status

The first administrator and an ordinary user passed the shared QR invitation path on Compose. Results for organization invitations and authenticator reset are recorded in the [verification record](../../docs/verification-prd-0008.md).

**Release-gate runs on main `7ee047e` (2026-12-11).** The installer Chromium `members` phase passed on Compose, Helm on Restricted K3s and the 4 GiB host, on AMD64 and ARM64. `platform-auth`, `platform-authorization` and `shell-browser` passed too. Runs: [48699046453](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699046453), [48699049764](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699049764) and [48699052928](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699052928). [Evidence](../../docs/verification-prd-0008.md#release-gate-runs-on-main-7ee047e)

**AC7 federation in Chromium passed** on `76abd67` (pull request #77): `shell-browser` with `FP_TEST_FEDERATED_ENROLLMENT` against real Dex on AMD64, [run 48813928354](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48813928354/job/150097350495). A federated-only account enrolled natively through an invitation and kept Dex; a reset kept Dex sign-in and the reset invitation re-enrolled the same account. [Evidence](../../docs/verification-prd-0008.md#federation-in-chromium-76abd67)

Moved out under the 2026-12-13 definition of done:

- The manual screen-reader review, to the [owner checklist](../../docs/owner-checklist.md#screen-reader-reviews). [Original acceptance](../Done/0004-shell-design-sdks.md) · [PRD 0004 verification record](../../docs/verification-prd-0004.md)

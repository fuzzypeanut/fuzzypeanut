# Initial administrator credential recovery

Status **Approved requirement. Implementation and deployment verification pending. Production release blocker.**

Customer-zero [issue #19](https://github.com/fuzzypeanut/fuzzypeanut/issues/19) identified an exposed TOTP seed with no supported same-account replacement flow. This is an independent Identity and fp_auth workstream with Gateway and Shell integration. The [complete-suite installer](0007-installation-complete-suite.md) must point operators to the qualified recovery procedure. Installation qualification under [issue #2](https://github.com/fuzzypeanut/fuzzypeanut/issues/2) can proceed independently.

| ID | Required behavior and acceptance evidence | Owner |
| --- | --- | --- |
| AR-1 | From an authenticated Account session, require fresh verification of the bound native credential using password and current authenticator or a valid single-use recovery code. Start a short-lived, single-use replacement ceremony. Show a locally generated QR and manual setup key only in that ceremony. Demonstrate cross-account, replay, expired challenge and CSRF denial. | fp_auth, Identity, Gateway and Shell |
| AR-2 | Confirm possession with a valid code from the new seed before replacing the active seed. On successful rotation invalidate the old seed and all prior recovery codes, generate new codes and disclose them once. Race concurrent confirmations and assert only one succeeds. Cancelled and expired self-service attempts must preserve a usable credential. Test old and new credentials over native sign-in. | fp_auth |
| AR-3 | Protect the operator-managed initial administrator using the separately authenticated installation operator boundary. Document containment, independent administrator ownership verification and a scoped, expiring, single-use recovery ceremony. Enrollment must verify the new authenticator and issue fresh recovery codes before access is restored. Preserve canonical identity, organization memberships, owned resources and authorized grants. Test the workflow after loss of every browser-held factor. | Identity and fp_auth |
| AR-4 | Revoke existing platform sessions on compromise containment and successful credential replacement. Verify across origins and replicas that old sessions cannot establish new authority. Measure denial of previously issued scoped proofs and preserve existing revocation obligations. Verify failed or interrupted recovery stays contained and supports safe retry. | Identity and authorization consumers |
| AR-5 | Record metadata-only events for recovery request, containment, credential change, revocation and completion with canonical target and attributable actor or operator. Verify audit persistence, restart behavior and absence of secrets in logs, exports and evidence. Test on Compose and Helm. | Identity, fp_auth and Audit |

Reuse the authorization, rate limits, enrollment, canonical binding and session mechanisms in [PRD 0002](../Done/0002-identity-authorization-audit.md). The existing audited operator binding migration is a separate recovery operation with a new provider login and subject. It does not establish that authenticator replacement or full compromise containment is implemented. Validate the operator procedure before documenting it as supported for initial administrator recovery.

No recovery endpoint may permit an unauthenticated MFA bypass, redisplay an active seed, or expose stored recovery codes. Do not add a deployment backdoor. The complete-suite installer will retain only the operator documentation and tooling entry point needed to invoke qualified recovery.

## Implementation status

Self-service authenticator replacement (AR-1, AR-2 and the session-revocation part of AR-4) is implemented in fp_auth, Identity (`sessions/revoke-others`), Gateway and the Shell Account screen. The native TLS conformance suite (`FP_TEST_REPLACE_AUTHENTICATOR=1` in `components/fp-auth/tests/rust-conformance.py`) passed against fresh PostgreSQL: fresh password plus TOTP or recovery-code verification, exact-origin denial, cross-account and cross-session denial, superseded, cancelled, expired and replayed ceremonies, one winner among concurrent confirmations, old seed and recovery-code rejection, new seed and code acceptance, revocation of the account's other sessions only, and metadata-only `credential_event` rows. Shell browser verification, multi-replica and cross-origin revocation measurement, previously issued scoped proofs, Audit service events (AR-5) and Helm qualification remain open.

Operator recovery of the initial administrator (AR-3) is implemented as `suite.sh recover-administrator` ([INSTALL.md](../../INSTALL.md#recovering-the-first-administrator)):
- **Containment.** Identity's `recover-account` operator command, at the database-owner operator boundary, contains the account in one transaction. It retires the provider binding, revokes every platform session and device credential, advances the session generation, and withdraws open invitations. It then issues a single-use, one-hour recovery invitation.
- **Credential retirement.** fp_auth's `retire-account` disables the old credential, deletes its recovery codes, passkeys and replacement ceremonies, and frees the sign-in name. Rerunning it is safe.
- **Re-enrollment.** The owner enrolls through the ordinary ceremony, which verifies the new authenticator and issues fresh recovery codes. The canonical account, its operator-managed administrator role, memberships and grants are unchanged.
- **Conformance.** `FP_TEST_ACCOUNT_RECOVERY=1` covers:
  - containment of a live session, and refusal of an unknown account;
  - old-factor rejection, and safe retry;
  - wrong-code rejection, single use, and fresh recovery codes;
  - preservation of the administrator role, and journal entries.
- **Installer qualification.** The installer qualification runs the procedure on Compose after every browser-held factor is discarded.

Audit events (AR-5, Identity part): Identity records metadata-only account security events in `identity_audit_outbox` and delivers them to the installation organization's Audit ledger with its own signed writer key (`owner-identity`). The events are:
- the recovery request, containment and session revocation of `recover-account`;
- recovery completion;
- self-service revocation of other sessions.

Audit accepts identical replays, so retries and replicas are safe. The fp-auth conformance checks the outbox rows; the installer qualification reads the events back through the administrative Audit API after recovery. fp_auth delivers its credential changes the same way, with its own writer key (`owner-auth`): enrollment, authenticator replacement, password change, recovery-code rotation, passkey removal, operator retirement, and incomplete session revocation. They target the canonical account, which fp_auth learns from Identity when it establishes a session. owner-dev and the installer configure both writers; `owner-dev.sh start` and `update`, and `suite.sh` install and start, create any missing writer key first, so existing installations keep starting. Still open: Helm. The Helm chart deploys infrastructure only, so this depends on the complete-suite Helm deployment.

# Initial administrator credential recovery

Status **Done** (definition of done, 2026-12-13). Implemented and CI-verified on Compose and Helm (see Implementation status). The recovery-specific multi-replica measurement (AR-4) moved to [PRD 0061](../Todo/0061-foundation-release-qualification.md); owner acceptance is on the [owner checklist](../../docs/owner-checklist.md#owner-acceptances-and-approvals).

Customer-zero [issue #19](https://github.com/fuzzypeanut/fuzzypeanut/issues/19) identified an exposed TOTP seed with no supported same-account replacement flow. This is an independent Identity and fp_auth workstream with Gateway and Shell integration. The [complete-suite installer](../Todo/0051-installation-complete-suite.md) must point operators to the qualified recovery procedure. Installation qualification under [issue #2](https://github.com/fuzzypeanut/fuzzypeanut/issues/2) can proceed independently.

| ID | Required behavior and acceptance evidence | Owner |
| --- | --- | --- |
| AR-1 | From an authenticated Account session, require fresh verification of the bound native credential using password and current authenticator or a valid single-use recovery code. Start a short-lived, single-use replacement ceremony. Show a locally generated QR and manual setup key only in that ceremony. Demonstrate cross-account, replay, expired challenge and CSRF denial. | fp_auth, Identity, Gateway and Shell |
| AR-2 | Confirm possession with a valid code from the new seed before replacing the active seed. On successful rotation invalidate the old seed and all prior recovery codes, generate new codes and disclose them once. Race concurrent confirmations and assert only one succeeds. Cancelled and expired self-service attempts must preserve a usable credential. Test old and new credentials over native sign-in. | fp_auth |
| AR-3 | Protect the operator-managed initial administrator using the separately authenticated installation operator boundary. Document containment, independent administrator ownership verification and a scoped, expiring, single-use recovery ceremony. Enrollment must verify the new authenticator and issue fresh recovery codes before access is restored. Preserve canonical identity, organization memberships, owned resources and authorized grants. Test the workflow after loss of every browser-held factor. | Identity and fp_auth |
| AR-4 | Revoke existing platform sessions on compromise containment and successful credential replacement. Verify across origins and replicas that old sessions cannot establish new authority. Measure denial of previously issued scoped proofs and preserve existing revocation obligations. Verify failed or interrupted recovery stays contained and supports safe retry. | Identity and authorization consumers |
| AR-5 | Record metadata-only events for recovery request, containment, credential change, revocation and completion with canonical target and attributable actor or operator. Verify audit persistence, restart behavior and absence of secrets in logs, exports and evidence. Test on Compose and Helm. | Identity, fp_auth and Audit |

Reuse the authorization, rate limits, enrollment, canonical binding and session mechanisms in [PRD 0002](../Done/0002-identity-authorization-audit.md). The existing audited operator binding migration is a separate recovery operation with a new provider login and subject. It does not establish that authenticator replacement or full compromise containment is implemented. Validate the operator procedure before documenting it as supported for initial administrator recovery.

No recovery endpoint may permit an unauthenticated MFA bypass, redisplay an active seed, or expose stored recovery codes. Do not add a deployment backdoor. The complete-suite installer will retain only the operator documentation and tooling entry point needed to invoke qualified recovery.

## Acceptance criteria

Each criterion is met only by a named check that ran and passed. "Reused" means the evidence comes from the shared PRD 0002 mechanism, not from a recovery-specific run.

| ID | Measurable criterion | Check |
| --- | --- | --- |
| AC-1 | Starting a replacement needs the current session, the exact browser origin, the password and a current TOTP code or unused recovery code. Cross-account, cross-session, superseded, cancelled, expired and replayed ceremonies are refused. | fp-auth conformance `FP_TEST_REPLACE_AUTHENTICATOR=1` (CI `platform-auth`) |
| AC-2 | In Chromium, the Shell Account screen verifies the password and a current code, shows a new setup key, confirms a code from it and lists new recovery codes. Afterwards the old seed is refused, the new one signs in, the session that performed it stays signed in and an earlier passkey still works. | Installer browser phase `members` on Compose and Helm |
| AC-3 | Of concurrent confirmations, exactly one succeeds. Success rejects the old seed and every prior recovery code, and discloses new codes once. Cancelled or expired attempts leave the current authenticator usable. | fp-auth conformance `FP_TEST_REPLACE_AUTHENTICATOR=1` |
| AC-4 | `suite.sh recover-administrator` contains the account in one Identity transaction: binding retired, sessions and device credentials revoked, generation advanced, open invitations withdrawn. It issues a single-use invitation that expires after one hour. fp_auth retires the old password, authenticator, recovery codes and passkeys. Both steps are safe to rerun. | fp-auth conformance `FP_TEST_ACCOUNT_RECOVERY=1`; installer `qualify.sh` and `helm.sh` run the command three times |
| AC-5 | A browser holding no cookies or factors re-enrolls with the invitation. Enrollment verifies a new authenticator code and requires saving fresh recovery codes. Sign-in reaches the same canonical actor ID. The administrator still reads the administrative Audit API, opens all seven applications and finds the seeded data. | Installer browser phases `recover`, `apps` and `verify` on Compose (`qualify.sh`) and Helm (`helm.sh`) |
| AC-6 | After containment, the sessions held before recovery at both Shell origins answer 401, the old administrative session cannot read Audit, and the old password and authenticator answer 401. | Installer browser phase `recover` on Compose and Helm |
| AC-7 | Previously issued scoped proofs stop working within their four-second lifetime (`exp = iat + 4`, `components/gateway/src/main.rs`). Session validity is checked against PostgreSQL on each request, so every replica sees the revocation at commit. | Reused: PRD 0002 I4 (existing proof denial at most 4.602 s after native recovery on Compose and Helm) |
| AC-8 | Audit, read through `GET /api/v1/admin/audit`, holds the recovery request, containment, session revocation, credential retirement, re-enrollment and completion for the canonical target. The installer is the actor for the first three and the session revocation, `operator` for the retirement, and the account itself for re-enrollment and completion. Each event carries only the eight metadata fields. | Installer browser phase `recover` on Compose and Helm |
| AC-9 | On Helm, the recovery events persist while Audit, Identity and both fp_auth instances are stopped during `recover-administrator`, and reach Audit after those services restart. | `helm.sh` recovery stage |
| AC-10 | No invitation token, password, seed or recovery code appears in a service log or in an Audit or membership outbox record. | fp-auth conformance log and outbox scan |

## Traceability

| Requirement | Criteria | Implementation | Evidence |
| --- | --- | --- | --- |
| AR-1 | AC-1, AC-2 | [`fp-auth/src/authenticator.rs`](https://github.com/fuzzypeanut/fp-auth/blob/main/src/authenticator.rs) and `main.rs` (`/api/v1/auth/local/authenticator/replace`, `/confirm`, `/cancel`); Gateway allow-list in `components/gateway/src/browser.rs` and `main.rs`; Shell `components/shell/src/RecoveryCodes.svelte` | `platform-auth`; installer `members` phase |
| AR-2 | AC-3, AC-2 | [`fp-auth/src/authenticator.rs`](https://github.com/fuzzypeanut/fp-auth/blob/main/src/authenticator.rs) | `platform-auth`; installer `members` phase |
| AR-3 | AC-4, AC-5 | Identity `recover-account` in `components/identity/src/operator.rs`; fp_auth `retire-account` in [`fp-auth/src/credentials.rs`](https://github.com/fuzzypeanut/fp-auth/blob/main/src/credentials.rs); `recover-administrator` in `tools/installer/suite.sh` (Helm through `operator_file` and `operator` in `tools/installer/kubernetes.sh`); [INSTALL.md](../../INSTALL.md#recovering-the-first-administrator) | `platform-auth`; `qualify.sh`; `helm.sh` |
| AR-4 | AC-6, AC-7, AC-4 | Identity `sessions/revoke-others` and the session generation in `recover-account` | Installer `recover` phase; PRD 0002 I4 (reused) |
| AR-5 | AC-8, AC-9, AC-10 | `components/identity/src/audit.rs` (`identity_audit_outbox`, writer `owner-identity`); [`fp-auth/src/audit.rs`](https://github.com/fuzzypeanut/fp-auth/blob/main/src/audit.rs) (writer `owner-auth`); Helm delivery in `components/deploy/helm/suite/templates/platform.yaml` (PR #66) | Installer `recover` phase on Compose and Helm; `platform-auth` |

## Implementation status

Status on 2026-12-10, from `origin/main` at `7ee047e` plus this branch.

**Already on main and verified in CI** (native qualification `platform-auth`, run 48655650769; complete-suite installer, run 48672456568, Compose on AMD64 and ARM64):
- Self-service authenticator replacement (AR-1, AR-2) in fp_auth, Gateway and the Shell Account screen. The Shell browser check runs in the installer's `members` phase on Compose and Helm (AC-2).
- Operator recovery `suite.sh recover-administrator` (AR-3): Identity `recover-account` containment, fp_auth `retire-account`, then ordinary re-enrollment with a single-use one-hour invitation. The Compose qualification runs it after restore, discards every browser-held factor, and re-enrolls the same canonical administrator with its data (AC-4, AC-5). Session revocation at both Shell origins (AC-6).
- Audit events (AR-5) from Identity (`owner-identity`) and fp_auth (`owner-auth`), read back through the administrative Audit API in the Compose qualification (AC-8). Log and outbox secret scan in conformance (AC-10).
- Helm delivery of Identity and fp_auth events to Audit (PR #66). Before this branch it was configured but not exercised by any recovery check on Helm.

**Added on this branch:** the Helm qualification (`tools/installer/tests/helm.sh`) now runs operator recovery on Restricted K3s after restore. It stops Audit, Identity and both fp_auth instances while `recover-administrator` runs, restarts them, then runs the browser `recover`, `apps` and `verify` phases and two more reruns. This verifies AR-3, AC-6 and AC-8 on Helm, the delivery configured by PR #66 and AR-5's restart persistence (AC-9). INSTALL.md already listed `recover-administrator` among the commands that work on Helm; this is the first check of that claim.

**Moved out under the 2026-12-13 definition of done:**
- AR-4 multi-replica measurement specific to recovery, to [PRD 0061](../Todo/0061-foundation-release-qualification.md). The chart and Compose run one replica of each platform service. AC-7 relies on PRD 0002's evidence for the same session and proof mechanism, not on a recovery-specific run.
- Production qualification and the PRD 0002 production blockers, to [PRD 0061](../Todo/0061-foundation-release-qualification.md). Owner acceptance, to the [owner checklist](../../docs/owner-checklist.md#owner-acceptances-and-approvals).


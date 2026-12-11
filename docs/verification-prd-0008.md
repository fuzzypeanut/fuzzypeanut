# PRD 0008 verification

[PRD 0008](../prds/Todo/0008-native-enrollment-completion.md) adds organization invitations and administrator authenticator reset on the shared enrollment interaction. This record lists the exact commands and their results. Checks that did not run are listed as open, not as passed.

## Service conformance

Both suites run on GitHub-hosted runners through the qualification workflow on pull request #57.

```bash
bash tools/distribution/qualify-ci.sh platform fp-auth
bash tools/distribution/qualify-ci.sh platform authorization
```

The fp-auth suite builds the fp_auth and Identity images and runs `components/fp-auth/tests/run.sh`, which now sets `FP_TEST_ADMIN_RESET=1`. The administrator reset scenario checks:

- The account lookup offers a reset only for another enabled account with a native enrollment, never for the anchor administrator or yourself.
- A reset is refused for a non-administrator, a self-target, the anchor administrator, another account's session, a wrong password or authenticator code, a missing or invalid request ID and a suspended account. A non-anchor administrator can reset another non-anchor administrator.
- The browser response carries only `expiresAt`. A replayed authenticator code and a changed request under the same request ID are refused. An exact retry returns the same expiry.
- Containment revokes the target's sessions, password, authenticator, recovery codes, passkey and device credential. The canonical account, its federated binding and federated sign-in through a signed OIDC fixture proof remain.
- The reset invitation enrolls a verified new authenticator, fresh recovery codes and a passkey for the same canonical account. Consumed, replayed, unknown and expired invitations and setups are refused. A second reset after a lapsed reset invitation is accepted.
- A federated-only account enrolls native credentials through an organization invitation, keeps its federated binding, and leaves a pending membership delivery row.
- The Identity and fp_auth audit outboxes hold only metadata, with the administrator as the actor of the request, containment and retirement events. The invitation tokens, passwords, TOTP seeds and recovery codes do not appear in service logs or outbox rows.

The Authorization suite installs a policy revision granting `platform.organizations.members.add` and checks invited-member admission. It covers the new revision, receipt replay, a body that differs from the signed proof, a foreign organization, an untrusted issuer, an existing member, and an inviter whose permission was revoked before delivery (refused, nothing added).

### Results

| Check | Commit | Result |
|---|---|---|
| `platform-authorization` | `706f453` | Passed |
| `platform-auth` | `706f453` | Failed at the exact-retry assertion: 503 instead of the saved expiry |
| `platform-auth` | `5cdef27` | Passed |
| `platform-authorization` | `5cdef27` | Passed |

The `706f453` failure was a defect in this change. In the replay branch of `reset_account_authenticator`, `administrator` named both the PL/pgSQL variable and a column of `account_invitation`, so PostgreSQL rejected the query as ambiguous. `5cdef27` returns the receipt's actor instead.

The fix was reproduced and confirmed against the pinned PostgreSQL image with no network. All Identity migrations were applied, and fixture rows exercised:

- the first reset and its exact retry, which now return the same saved row;
- reset acceptance, binding and replay;
- an organization invitation, its replay and acceptance into `membership_outbox`;
- `record_membership_outcome`, which takes effect once only;
- the resulting audit actions.

## Browser qualification

The complete-suite installer workflow runs `bash tools/installer/tests/qualify.sh` on AMD64 and ARM64. Its Chromium `members` phase (`tools/installer/tests/suite-browser.mjs`) covers:

- unknown and consumed invitation codes, and a setup replay;
- passkey enrollment with the CDP virtual authenticator, and the passkey surviving self-service authenticator replacement;
- an administrator reset where a wrong password is refused, then a correct one succeeds;
- after the reset, the old session, password, authenticator and passkey are all refused;
- re-enrollment of the same canonical account with a new passkey, with organization membership kept;
- audit attribution;
- an organization invitation completing into membership with its audit event.

### Results

On `5cdef27`, both `install-4gib` runs (AMD64 and ARM64, Docker capped at 4 GiB) resumed and completed the install after five interruptions. Peak memory was 2165 MiB, with no OOM kills. They then passed the following in Chromium:

- enrollment, invalid and consumed invitations, and setup replay;
- passkey enrollment, and the passkey surviving replacement;
- the administrator reset with a wrong password refused;
- refusal of the member's old session and factors.

Both runs then failed one assertion in this change's test. The audit check required every reset-era event for the member to have the administrator as actor. That included `fp.identity.account.sessions.revoke-others` from the member's own earlier replacement, whose actor is correctly the member. `bc96ebc` checks attribution only for the administrator's actions, and does the same for the invitation events.

On `5cdef27`, the `clean-install` runs failed before the browser phase with `ARTIFACT_MISMATCH`, on resume after a kill during package staging. That is an installer defect on main, fixed in pull request #60, not this change.

The final results of the complete browser phase are on pull request #57.

## Release-gate runs on main (7ee047e)

On 2026-12-11 the owner authorized these runs. They were dispatched on `main` at `7ee047e726e1bfa575b3ac7ce3f95b27430113c1` on GitHub-hosted runners.

| Run | Job | Architecture | Result |
|---|---|---|---|
| [Complete-suite installer 48699046453](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699046453) | `clean-install` (Compose) | AMD64 ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699046453/job/149693665511)), ARM64 ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699046453/job/149693665540)) | Passed |
| same | `helm` (Restricted K3s) | AMD64 ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699046453/job/149693665476)), ARM64 ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699046453/job/149693665002)) | Passed |
| [Small-host 48699049764](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699049764) | `install-4gib` | AMD64 ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699049764/job/149693675277)), ARM64 ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699049764/job/149693674846)) | Passed, 0 OOM kills |
| [Native qualification 48699052928](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699052928) | `platform-auth` ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699052928/job/149693686555)), `platform-authorization` ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699052928/job/149693686695)), `platform-identity`, `shell-browser` (including the `FP_TEST_ACCOUNT_ADMIN` and enrollment modes) | AMD64 | Passed |

All six installer jobs passed every Chromium `members` assertion for this PRD, with no failures:

- unknown and consumed invitations and a replayed setup were refused;
- passkey enrollment worked, and the passkey survived self-service authenticator replacement;
- the administrator reset refused a wrong password, then succeeded. The member's session and old factors were refused, and the answer carried only the invitation expiry;
- the member re-enrolled through the reset invitation as the same account, with a new passkey. Organization membership was kept, Audit attributed the reset to the administrator, and the old passkey was refused;
- an organization invitation enrolled a new account that joined as a plain member, with the invitation and admission attributed to the administrator.

That covers AC2, AC4, AC5, AC6, AC8 (the browser response) and AC10 on Compose, Helm and the 4 GiB host, on both AMD64 and ARM64. The `platform-auth` service suite passed the `FP_TEST_ADMIN_RESET` matrix (AC2–AC5, AC7–AC9 at service level). `platform-authorization` passed invited-member admission (AC1, AC9).

## Federation in Chromium (76abd67)

Pull request #77 adds the `FP_TEST_FEDERATED_ENROLLMENT` mode to the Shell's Dex browser suite (`components/shell/tests/browser.mjs`, `serve_browser.py`) and enables it in CI. The `shell-browser` job passed on AMD64 on the PR head `76abd677bbacbc1a31452e615d384d274f18c8b2` ([run 48813928354, job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48813928354/job/150097350495)). Against real Dex, Chromium verified:

- A federated-only account enrolled native credentials through an administrator invitation and signed in natively as the same canonical account, keeping its Dex binding.
- An administrator reset revoked its old sessions and native factors and kept Dex sign-in working.
- The reset invitation re-enrolled the same canonical account.
- The Dex binding stayed enabled, and both invitations were attributed to the administrator.

The first run of this mode failed with 401 `AUTHENTICATOR_RESET_REJECTED`. The conformance fixture granted fp-auth the `identity:reset-account-authenticator` scope only under `FP_TEST_ADMIN_RESET`, while deployments always grant it (`components/deploy/owner-dev-secrets.py:20`). `76abd67` fixed the fixture; the product did not change.

This closes AC7 in Chromium.

## Local checks

Run in containers:

- `cargo check` for identity, authorization, fp-auth and gateway.
- Shell `svelte-check`: 0 errors and 1 warning that was already present.
- Shell `vite build`.
- SDK `tsc` build and `wire.mjs`: 0 failures.
- `node --check tools/installer/tests/suite-browser.mjs`.
- `helm template` of identity-foundation with `membershipDelivery` off and on.

## Open

- Manual screen-reader verification of the reset dialog and the invite section remains part of the release gate, as for PRD 0004.

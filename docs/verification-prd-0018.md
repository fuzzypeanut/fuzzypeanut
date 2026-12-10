# PRD 0018 verification — organization and audit administration

Scope follows the [owner decisions](../prds/Done/0018-organization-and-audit-administration.md#owner-decisions-2026-12-10): assigned application role rule edits, filtered Audit reads and scoped JSON Lines export. Organization provisioning, reserved `platform.*` policy, Audit retention and holds, group entitlements and the sharing directory remain operator-only and are not exposed.

All commands ran in Docker on an AMD64 development host on 2026-12-10 from the worktree root. Images were built from the branch with the same awk step as `tools/distribution/qualify-ci.sh` (`CARGO_BUILD_JOBS=4`) and tagged `fp-0018-*:local`. The host's predefined Docker address pools were exhausted by unrelated projects, so the local runs used copies of the runners with one extra Compose file that only pins the `postgres` network to an explicit `10.218.x.0/24` subnet. The runners are otherwise unchanged.

## Results

| Check | Command | Result |
|---|---|---|
| Authorization unit tests (AC7) | `rust@sha256:c0a38f…` `cargo test --locked -j 4` in `components/authorization` (as `qualify-ci.sh unit authorization`) | 11 passed, 0 failed |
| Gateway unit tests (AC9, AC10) | same, in `components/gateway` (`qualify-ci.sh unit gateway`, newly in the CI matrix) | 3 passed, 0 failed |
| Audit build | same, in `components/audit` | compiles without warnings (no unit tests) |
| Authorization conformance (AC2–AC4, AC7, AC8) | `FP_TEST_AUTHORIZATION_IMAGE=fp-0018-authorization:local bash components/authorization/tests/run.sh` | exit 0, 6 PASS lines including the new assigned-role case |
| Audit black-box with custody (AC9, AC10) | `FP_TEST_AUDIT_IMAGE=fp-0018-audit:local bash components/audit/tests/run.sh` (runner from PR #53, `FP_TEST_CUSTODY=1`) | exit 0, 7 PASS lines; the byte cap stopped at 7,189 padded records, the record cap at 10,000 |
| TypeScript SDK wire tests | `node --test components/sdk-typescript/tests/wire.mjs` after `npm ci && npm run build` | 7 passed, 0 failed |
| Shell type check and build | `npm run check && npm run build` in `components/shell` | 0 errors, 1 pre-existing warning (`AuthenticatorSetup.svelte` canvas role) |
| OpenAPI | `openapi-spec-validator==0.7.1 contracts/shell/v1.openapi.yaml` | OK |
| Chromium, Audit filters and export (AC5, AC6, AC9, AC10) | `FP_TEST_ADMIN_SHELL=1 FP_TEST_GROUP_REMOVAL=1 bash components/shell/tests/run-browser.sh` | exit 0, 10 PASS lines |
| Chromium, assigned role rule edits (AC1–AC5, AC7, AC8) | `FP_TEST_ADMIN_SHELL=1 FP_TEST_APPLICATION_ACCESS=1 bash components/shell/tests/run-browser.sh` | exit 0, 3 PASS lines |
| Chromium, application origin (AC6) | `bash components/shell/tests/run-browser.sh` | `PASS the application origin does not serve Audit export`; the whole mode passed in hosted CI after the merge with main (see Hosted CI) |

## What the checks establish

- **AC1** Chromium assigned `calendar-reader` and a resource entitlement to the ordinary member, then added a deny rule to the assigned role through a confirmation that stays disabled until the administrator acknowledges the effect on holders. The fixture's independent Authorization check for that member flipped from allow to deny, and back to allow after the rule was removed.
- **AC2–AC4** Resending the browser's own key and command returned 200 with no new receipt. The same key with a changed command or changed expected revision returned 409. A new key with a stale revision returned 409. The conformance suite asserts the same against the authority directly.
- **AC5** The ordinary member received 403 for the rule edit, the filtered read and the export, and saw neither the Audit navigation nor the export control.
- **AC6** Another organization returned 403 for the role edit, filtered read and export. A foreign `Origin` returned 403 for the role edit and the export. The application origin returned 404 for the export.
- **AC7** Unit tests and the conformance suite refuse, without changing policy, edits to a role the administrator holds; adding an allow the administrator lacks; removing a deny without holding the action; actions outside the ceiling; edits that would expose an entitlement neither the holder nor the administrator could reach (an account entitlement and a group entitlement behind a deny); and roles or actions under `platform.*`. Chromium repeats the held-role, unheld-allow, unheld-deny-removal and reserved cases. The SQL function also refuses a holder editing their own role when called directly by the runtime role.
- **AC8** The Chromium fixture read the owning database and found exactly one receipt per successful change, in order (`grant, role, grant, grant, role, rule, rule, role, grant, rule, rule, rule`), each joined to one journal row naming the canonical actor. The conformance suite checks the same for its four edits.
- **AC9** The Audit suite inserted 10,005 and 9,000 padded fixture rows. Exports stopped at 10,000 records and at 8 MiB respectively, carried `FP-Audit-Next-Sequence`, and resumed from it with no gap. Headers were `application/x-ndjson`, `attachment` and `no-store`. A Gateway unit test confirms an upstream body over the relay limit returns 503, and that Audit's 400 stays a 400. Chromium downloaded the export as `audit-org-household-1.jsonl` and checked its contents and headers.
- **AC10** Actor, action, `since` and `until` filters, alone and combined, returned exactly the scoped organization's matching records in sequence order. Paging with `nextSequence` continued correctly, a matching record in another organization never appeared, and nine kinds of malformed input returned 400. Chromium checked the filter form, the empty-result state and Gateway 400s.

## Hosted CI

After PR #53 merged, this branch took `origin/main` (merge 9c1c8b2) and adopted its narrow-layout navigation helper, which resolves the earlier default-mode wait at 320 px. It also added the `FP_TEST_ADMIN_SHELL=1 FP_TEST_APPLICATION_ACCESS=1` mode to the CI browser matrix. On that commit, PR #58's hosted run passed every check, including `platform-audit`, `platform-authorization`, `unit (gateway)` and `shell-browser`, which ran all seven browser mode sets. `signed-compose` and `restricted-k3s-probe` were skipped by their workflow conditions.

## Remaining release-gate items

- ARM64 and Restricted K3s runs of the new browser cases.
- Manual screen-reader review of the filter form, export status and assigned-role confirmation.

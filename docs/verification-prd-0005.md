# PRD 0005 verification

## Contacts Starter owner-dev increment

The independent Rust and Svelte builds succeeded. Registry `verify-package` accepted the signed manifest, frontend and real local OCI bytes in a disposable signing check. The persistent installation separately staged the package against its admitted development publisher and explicitly approved frontend execution. The protected controller reconciled the immutable digest with only its assigned internal bridge and exact-fence credentials. The activator verified authenticated readiness and published the application. Both owner-dev Shell authentication-method endpoints passed the health check.

```bash
docker build -f components/contacts-starter/Dockerfile -t fuzzypeanut-contacts:starter .
docker build -f components/contacts-starter/Web.Dockerfile -t fuzzypeanut-contacts-web:starter .
FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:controlled-0004 bash components/contacts-starter/tests/run.sh
bash components/deploy/owner-dev.sh contacts
bash components/deploy/owner-dev.sh health
```

The disposable CRUD test exited 0. The same actor was denied foreign-organization contact IDs, and a second authorized actor in the same organization was denied another user's contact IDs. Exact replay returned the same record, changed replay returned conflict and stale edit returned precondition failure. An application record survived restart. The runtime role could neither delete the attributed journal nor connect to the Authorization database.

The Chromium smoke test loaded the signed bundle through the persistent Shell at `/apps/owner-contacts/org.example.contacts`. The synthetic account signed in through the native provider with a one-time recovery code, created, viewed, edited and reloaded a synthetic contact, then deleted it and observed the empty address book. No credentials or screenshots were recorded. The temporary test membership was removed and the identity disabled. The owner database was backed up privately before the update. Existing account credentials, the PostgreSQL volume and the Calendar organization were retained.

The browser runner is `components/contacts-starter/tests/browser.mjs`. Run it in the pinned Shell browser container with the synthetic account's private login, password and recovery input mounted at `/fixture`. Use temporary account membership scoped solely to the Contacts route.

PRD 0005 remains in progress. This increment leaves the full Compose and Helm Contacts conformance matrix, independent scaffold and negative package qualification, stateful upgrade and recovery, retained uninstall and purge with real Contacts-owned data, provider migration and optional-capability application tests open. The existing exact-fence credential projection limitation and mandatory release accessibility and security gates remain.

## Contacts presentation and official artwork

Contacts `1.0.0-dev.2` uses shared page header, button, status, toolbar and dialog components. The workspace uses a two-pane contact list and detail view at desktop widths and a single pane with a return action on narrow screens. The signed JavaScript entry carries the built, scoped stylesheet. Mounting adopts it and unmounting removes it under the existing Shell CSP.

Built the Contacts frontend and both Shells in Docker. Registry accepted the revised signed frontend and unchanged backend image. `bash components/deploy/owner-dev.sh contacts-refresh 1.0.0-dev.2` made a private Contacts database backup, withdrew the predecessor, verified exact fenced cleanup and retained uninstall, then reconciled and activated the new signed release. The same Contacts database remained attached and no schema migration ran.

The live Chromium workflow in `components/contacts-starter/tests/browser.mjs` verified styled controls, padding, the address-book navigation icon, create/view/edit/reload/delete, a 320 px viewport in dark theme without horizontal overflow, and Escape dismissal of the shared confirmation dialog. Both Shell health endpoints passed.

Regenerating the PNG derivatives with pinned Pillow produced identical hashes and preserved the source file SHA-256 `9c3fa1b06746de1d3f57cf27fb7dbdd4369e3c1db24d9bd67a87f5b35d48577d`. Chromium decoded the transparent artwork and received `image/png` for all four favicon sizes on both running origins. The rendered headers were inspected in both themes. [Workspace light](evidence/prd-0005/contacts-review/app-light.png) · [Workspace dark](evidence/prd-0005/contacts-review/app-dark.png) · [Administration light](evidence/prd-0005/contacts-review/admin-light.png) · [Administration dark](evidence/prd-0005/contacts-review/admin-dark.png)

[Contacts desktop](evidence/prd-0005/contacts-review/contacts-desktop.png) · [Contacts mobile dark](evidence/prd-0005/contacts-review/contacts-mobile-dark.png)

The [proposed product sequence](prd-dependencies.md#proposed-contacts-product-increments) preserves the approved Contacts requirements and the separate PRD 0005 conformance gate.

## Contacts search and sorting

The first approved product increment adds case-insensitive server-side search across name, email, and telephone, ascending and descending name order, and 50-row keyset pages. PostgreSQL owns filtering and ordering. The short-lived continuation is bound to the current canonical account, organization, search and sort. The additive migration indexes name order and preserves existing records.

Built the backend with `docker build -f components/contacts-starter/Dockerfile -t fuzzypeanut-contacts:browse .` and ran `FP_TEST_CONTACTS_IMAGE=fuzzypeanut-contacts:browse bash components/contacts-starter/tests/run.sh`. The disposable test passed CRUD, persistence, authorization and audit ownership. Against 25,000 synthetic contacts, 40 requests at eight-way concurrency alternated selective substring queries and sorted list reads through TLS and real Authorization. The run measured p95 274.2 ms and maximum 287.7 ms. It also verified both sort directions, page boundaries, literal wildcard handling and rejection of cursor reuse for a different account, organization, search or order. These timings describe the disclosed local fixture.

The signed backend and frontend were staged and verified. The owner-dev update backed up the Contacts database privately, fenced and retired the prior release with retained data, applied migration 0002, and reactivated using the unchanged database and credentials. The final frontend adjustment retained search controls while viewing a contact on desktop and reused the same backend digest.

Both live Shells use the new tile-free artwork. The original `logo.png` still hashes to `9c3fa1b06746de1d3f57cf27fb7dbdd4369e3c1db24d9bd67a87f5b35d48577d`. Chromium verified theme-specific transparent marks, all favicon variants and larger login and enrollment artwork. Visual evidence contains empty form fields only. [Workspace light](evidence/prd-0005/contacts-browsing/app-light.png) · [Workspace dark](evidence/prd-0005/contacts-browsing/app-dark.png) · [Enrollment dark](evidence/prd-0005/contacts-browsing/admin-enrollment-dark.png)

Chromium on the final signed owner-dev release verified a zero-result search, email matching, changing name sort, clearing the filter, and the ordinary contact CRUD workflow at desktop and narrow widths. The synthetic test membership was removed and its identity disabled.

## Structured Contacts profiles

The signed `1.0.0-dev.5` profile release adds given and family names, organization, job title, notes, and labeled additional email addresses, phone numbers and multiline postal addresses. The display name and existing primary fields remain available. The additive migration leaves legacy rows intact, and an older edit that omits the profile preserves it. The search API finds additional emails and phone numbers, names and work details in the current personal address book. Contact photos remain an outstanding product requirement.

Built independent backend and frontend images and verified the signed package with Registry. `FP_TEST_CONTACTS_IMAGE=fuzzypeanut-contacts:profiles bash components/contacts-starter/tests/run.sh` passed typed profile round trips, invalid label rejection, older-client compatibility, exact replay, authorization, persistence and search regression. Against 25,000 synthetic contacts, the mixed workload measured p95 407.0 ms and maximum 424.0 ms for 40 requests at eight-way concurrency. These figures describe the disposable fixture.

Owner-dev used retained uninstall, a private database backup and the additive 0003 migration before activating the signed release. The deployment also included the original-color logo correction from `d095ee4` in both Shells. The source `logo.png` remained byte-for-byte unchanged.

Chromium on persistent owner-dev created a profile with a job title, labeled email, phone and postal address, verified those values after reopening the edit form, searched by the additional email, reloaded and deleted the synthetic contact. Both Shell health checks and favicon delivery passed. The original-color dark and light artwork rendered without a tile. [Profile](evidence/prd-0005/contacts-profiles/profile-desktop.png) · [Sign-in light](evidence/prd-0005/contacts-profiles/app-light.png) · [Sign-in dark](evidence/prd-0005/contacts-profiles/app-dark.png)

## Contact photos and recent order

Signed Contacts `1.0.0-dev.6` is active in owner-dev following a private backup, retained uninstall and additive migration 0004. The migration recovers edit time from the existing contact mutation journal. Indexed recently edited pages use contact ID to break ties and the same scoped cursors as name order.

Contact photos use a locally cropped 128-pixel raster. Contacts stores fixed-size RGB pixels in its private database, with no original file, metadata or remote link. Chromium added a synthetic PNG, reopened the contact, switched to recently edited order and removed the photo. The disposable API suite checked malformed photo rejection, profile persistence and recent-order cursor pagination. Its 25,000-contact mixed request run measured p95 363.0 ms and max 401.2 ms.

## Personal and organization address books

Signed Contacts `1.0.0-dev.8` is installed in owner-dev with additive migration 0005. Existing contacts remain in the default personal book. Owners can create additional books, share a book with Contacts-authorized organization members as viewers or editors, and withdraw that access. A book's owner alone can change its sharing. Existing tenant, actor and cursor boundaries apply to each book.

The disposable service test verified readable and editable grants from a second canonical account, write denial for readers, owner-only settings, stale revision and exact replay, cross-organization denial and access withdrawal. On owner-dev Chromium created, switched and renamed a book through the signed Shell and passed the normal contact workflow. In the disposable 25,000-contact profile, the mixed eight-way load measured p95 698.7 ms.

## Groups, labels and bulk operations

Signed Contacts `1.0.0-dev.9` is live in owner-dev with migration 0006. Contacts can be organized and filtered by groups and labels in each book. Selection persists across loaded pages up to the disclosed operation limit of 100 contacts. Bulk add and remove operations and separately confirmed deletion recheck every contact's current revision, book and writer access in one transaction.

Disposable tests verified group and label filters, cross-actor and cross-organization denial, stale selection rollback, exact replay and bulk deletion. Chromium selected a synthetic contact and applied a label through the live workspace. The 25,000-contact fixture measured p95 704.7 ms on the same mixed eight-way load.

## CSV and vCard exchange

Signed Contacts `1.0.0-dev.10` is active in owner-dev with migration 0007. The selected book supports validated previews, possible-duplicate warnings and explicit confirmation for up to 100 contacts per import. The scope, normalized input digest and idempotency key are verified on apply. CSV downloads neutralize spreadsheet formulas, vCard exports fold content lines, and exports page through the authorized book. These exchange formats omit photo payloads.

Disposable tests passed both formats, input validation, replay, cross-actor confirmation rejection and foreign-book export denial. At 25,000 records the same mixed load measured p95 700.5 ms. Owner-dev Chromium imported a synthetic CSV and downloaded a vCard from the selected book.

## Duplicate review and merge

Signed Contacts `1.0.0-dev.11` is active in owner-dev with migration 0008. Duplicate review suggests same-book matches by normalized display name or primary email. The confirmation chooses the surviving contact and which alternate fields to take. Group and label memberships combine, and the old identifier resolves to the surviving contact within the same book.

Disposable tests covered discovery, cross-scope denial, revision rejection, field choices, replay, label preservation and historical lookup. Chromium reviewed two synthetic duplicates and merged them through the signed interface. A 25,000-contact regression measured p95 699.9 ms for the mixed eight-way workload.

## Recipient lookup and remaining CardDAV gate

The signed Contacts recipient lookup capability supplies up to 20 matching names, addresses and contact identifiers. It rechecks the current caller and selected book, supports primary and additional emails, and omits unrelated profile data. Its OpenAPI artifact is independently declared in the signed manifest. The disposable service suite verified cross-account and tenant denial, restricted output and shared-book withdrawal. Wiring the capability into native Mail and Calendar remains part of those application integrations.

Signed Contacts `1.0.0-dev.12` passed package verification and was deployed to persistent owner-dev. Chromium checked that the authenticated Gateway returned the one expected recipient from a synthetic imported contact and exposed only the three contract fields. Both Shell health checks passed. The final disposable 25,000-contact mixed fixture measured p95 790.2 ms at eight-way concurrency. The production and Phase 1 conformance gates remain open.

## CardDAV connected devices

Signed Contacts `1.0.0-dev.15` ran on loopback owner-dev. A private Identity backup preceded migration 0014. The Contacts database was retained through replacement and expanded to migration 0009. The Gateway resolves the installed signed workload through Registry and checks Authorization and workload readiness before DAV traffic. Identity journals credential issuance, use and revocation. Credentials remain scoped to their canonical account, organization and selected books.

Run `FP_TEST_CONTACTS_IMAGE=fuzzypeanut-contacts:carddav-reports bash components/contacts-starter/tests/run.sh` after building the Contacts image. The disposable run passed scoped discovery, unsafe XML rejection, multiget, conditional reads and writes, changed-only sync and deletion tombstones. A condition for a deleted resource could not modify a replacement at the same URL. Multiget and each sync page load requested cards in one bounded batch. The existing independent app storage, CRUD, book sharing, exchange and merge regressions passed. The representative 25,000-contact browse workload measured p95 739.0 ms at eight-way concurrency. The DAV application fixture used synthetic signed actor assertions with real Authorization, PostgreSQL and mTLS.

The owner-dev Chromium smoke with `FP_TEST_CARDDAV=1` issued a scoped device credential after native password and TOTP verification, saw the password once, discovered the selected collection over HTTPS, verified that the credential gave no browser session and revoked it. The subsequent DAV request returned HTTP 401. The same signed workspace passed contact CRUD. Both localhost Shell authentication-method endpoints returned successfully. The fixture account was disabled and its temporary membership withdrawn.

`FP_TEST_SHELL_IMAGE=fuzzypeanut-shell:owner-dev FP_TEST_CARDDAV=1 bash components/shell/tests/run-k3s-packaging.sh` passed in a disposable restricted K3s deployment. The approved ingress probe reached discovery over TLS, followed the redirect and received a Basic challenge. The unlabeled probe failed to reach the ClusterIP service. This run exercised Helm deployment and the Gateway's discovery boundary. Authenticated Kubernetes sync and the complete Contacts lifecycle still need integrated qualification.

Actual client testing used vdirsyncer 0.19.3 in a disposable container with the trusted owner-dev CA and a fresh synthetic account. `vdirsyncer discover contacts` found the selected personal collection. `vdirsyncer sync contacts` uploaded a synthetic vCard and `vdirsyncer sync --force-delete contacts` deleted it from that fixture's book. Chromium also verified that account suspension caused immediate rejection of the credential, that unselected book requests were denied and that oversized bodies received HTTP 413. Thunderbird, Apple Contacts and DAVx5 remain unverified.

Remaining qualification includes comprehensive DAV property, filter and collection-method coverage, Thunderbird, Apple Contacts and DAVx5, optional provider reauthentication, and the outstanding Compose, Helm and Phase 1 conformance cases. CardDAV currently exchanges the represented vCard 3.0 profile fields. Photos and arbitrary client-specific vCard properties are outside this increment's round-trip coverage. The development workload credential provisioning limitation and the production release gates still apply. [CardDAV RFC 6352](https://www.rfc-editor.org/rfc/rfc6352.html) · [WebDAV Sync RFC 6578](https://www.rfc-editor.org/rfc/rfc6578.html)

## CardDAV client qualification

Built Contacts as `fuzzypeanut-contacts:carddav-limits`. `FP_TEST_CONTACTS_IMAGE=fuzzypeanut-contacts:carddav-limits bash components/contacts-starter/tests/run.sh` passed. With more than 25,000 synthetic contacts, a client requesting two changes received a two-change first page and a distinct two-change continuation page. Truncated pages included the DAV limit condition. The suite verified principal discovery, a read-only book's privilege set and HTTP 403 on write, incremental updates and tombstones. The ordinary eight-way Contacts benchmark measured p95 824.3 ms. Registry verified the signed build and persistent owner-dev activated `1.0.0-dev.16` with retained data. The browser device and workspace regression passed.

The offline Registry commands against the same Contacts bundle accepted `verify-package` on the independently signed artifacts. Local negative variants returned `INVALID_MANIFEST` for an unknown manifest field, `SIGNATURE_INVALID` for tampering, `DEPENDENCY_MISSING` for an unresolved required package, and `REFERENCE_UNKNOWN` for an undefined permission. The live catalog admission cases, including an incompatible SDK and a validly declared but unauthorized capability, remain open.

The current owner-dev platform images passed the disposable administrator enrollment and sign-in browser run using `FP_TEST_ADMIN_SHELL=1 FP_TEST_ENROLLMENT=1 FP_TEST_BOOTSTRAP_ENROLLMENT=1 bash components/shell/tests/run-browser.sh`. The additional run with `FP_TEST_ADMIN_K3S=1` also passed with the Gateway deployed by Helm in Restricted K3s. The Kubernetes run exercised the Gateway with fixture-process authorities. Full Kubernetes Contacts lifecycle and canonical provider migration with Contacts-owned records remain open. [Retained gates](../prds/Done/0005-conformance-plugin.md#controlled-development-qualification)

Thunderbird 153.8.0 ESR, installed as Debian package `1:153.8.0esr-1~deb13u1` in a disposable virtual display container, exercised its actual CardDAV client code. A private temporary profile trusted the owner-dev CA. Its discovery function found the address book, populated the profile from a synthetic server contact and picked up a subsequent conditional server edit through incremental sync. Chromium ran with `FP_TEST_CARDDAV=1` after deployment and verified requests carrying the exact same Origin, foreign and null Origin denial, scoped credentials, revocation and ordinary Contacts use. Both Shells remained on loopback.

Thunderbird's attempted edit sent a PUT without `If-Match`, received HTTP 412 and left the existing server contact intact. This Thunderbird release remains unqualified for bidirectional sync. Apple Contacts and DAVx5 remain untested. Contacts `1.0.0-dev.23` accepts an unconditional PUT on an existing card by owner decision, so this result applies only to earlier releases. Thunderbird must be re-run against dev.23. The native API still requires revisions. [CardDAV client gates](https://github.com/fuzzypeanut/contacts/blob/main/prds/Done/0005-2-contacts-carddav.md#remaining-carddav-work-by-gate)

<a id="carddav-protocol-conformance-dev23"></a>

## CardDAV protocol conformance (dev.23)

Contacts `1.0.0-dev.23` with migration `0014` implements the mandatory RFC 6352 protocol row of PRD 0005 on top of PRD 0017 sharing. The Gateway forwards the extra methods and headers for Contacts only. Supported scope:

- WebDAV Class 1 and 3 with RFC 3744 access-control reporting. No Class 2: LOCK, UNLOCK and MKCOL get 405, and lock-token `If` conditions evaluate false.
- Stored vCard 3.0 and 4.0, each returned in its stored version. A request for the other version gets 403 `CARDDAV:supported-address-data-conversion`; no conversion is offered.
- Both required collations.

The headers and properties advertise exactly this scope.

### Acceptance criteria and traceability

| AC | Requirement | Implementation | Verification | Status |
|---|---|---|---|---|
| AC1 | `DAV: 1, 3, access-control, addressbook, sync-collection` on every response. Per-resource Allow. OPTIONS follows the read decision. LOCK, UNLOCK and MKCOL get 405. | `dav/mod.rs` `handle`, `fixed`, `collection`, `card` | `crud.py carddav_options` | CI |
| AC2 | PROPFIND accepts named, allprop (with include) and propname forms. Unknown properties get a 404 propstat. Infinity or missing Depth gets 403 `propfind-finite-depth`. | `dav/props.rs` `Wanted`, `response`; `propfind_depth` | `props_*` unit tests, `carddav_properties` | Unit passed; service case CI |
| AC3 | Books carry supported-report-set (7 reports), address-data 3.0 and 4.0, both collations and max-resource-size 204800. Cards carry supported-report-set. Principal properties are present, and the root principal collection answers principal-search-property-set. | `dav/props.rs` `value`, `reports` | `props_book_reports_and_privileges`, `carddav_properties` | Unit passed; service case CI |
| AC4 | Unconditional PUT and DELETE succeed. A mismatched or weak `If-Match`, `If-None-Match: *` on an existing card, or a false `If` header gets 412. An ETag is returned only when the stored card is octet-equal to the request. Preconditions return `DAV:error` bodies. | `dav/conditions.rs`, `put`, `check_write` | `if_header_*` unit tests, `carddav_conditions`, `carddav_preconditions` | Unit passed; service case CI |
| AC5 | Query: anyof/allof, any property name including grouped ones, the four match types, negation, both collations (unicode is the default), param-filter, is-not-defined. An unsupported collation gets 403. The limit element is honored, and truncation gives 207 with a 507 entry. Address-data supports property subsets. | `dav/query.rs`, `members` | `filter_*`, `collation_*` unit tests, `carddav_query` | Unit passed; service case CI |
| AC6 | Nonstandard properties and parameters, groups, and full N and ADR survive byte for byte. Native edits replace only the edited values. Export includes the preserved lines. | `vcard.rs`, `contact.vcard_source`, `exchange::parse_vcard_import` group stripping | `vcard_lines_*` unit tests, `carddav_vcard` | Unit passed; service case CI |
| AC7 | ACL properties on every resource; DAV:acl gets a 403 propstat. Another owner is never disclosed. acl-principal-prop-set gets 403. principal-match and principal-property-search work. The ACL method gets 403. Every authorization 403 carries need-privileges. | `dav/props.rs`, `DavError::render`, `report` | `carddav_acl` | CI |
| AC8 | COPY and MOVE across selected books with Destination, Overwrite, `If`, UID conflicts and privileges. MOVE keeps the contact id and leaves a sync tombstone. Each operation is journaled. | `transfer`, migration `0014` trigger | `carddav_copy_move`, `run.sh` journal check | CI |
| AC9 | expand-property, three levels deep. | `props::expand` | `props_expand_three_levels`, `carddav_expand` | Unit passed; service case CI |
| AC10 | Adversarial table. An unindexed text-match over 25,000 contacts finishes in under 10 s. | `dav/xml.rs` limits, filter budget, paged scan | `xml_*` unit tests, `carddav_adversarial` | Unit passed; service case CI |
| AC11 | Every earlier `run.sh` case still passes, including 0017 sharing and the upgrade through migration 0014. | Updated `carddav`, `can_write`, `sharing_before`, `legacy_books` | `qualify-ci.sh service contacts-starter` | CI |
| AC12 | The Gateway forwards PROPPATCH, COPY, MOVE, ACL, LOCK, UNLOCK and MKCOL, and the `If`, Destination, Overwrite and Accept headers, for Contacts only. A foreign Destination gets 502; a malformed one gets 400. Calendar is unchanged. | `gateway/src/carddav.rs` `allows`, `headers`, `destination` | `methods_*`, `destination_*` unit tests | Unit passed |
| AC13 | Docs record what ran, the open gates, the absence of LOCK and the cross-adapter limitation. | This section, PRD 0005, STATUS and prd-dependencies | Review | Done |

### Commands and results

The full service suite was not run locally because the local Docker address pools are exhausted. It runs in GitHub CI. These ran in the pinned build image `rust@sha256:c0a38f56…` from each Dockerfile:

- `cargo test --locked` in `components/contacts-starter`: 29 passed.
- `cargo test --locked` in `components/gateway`: 8 passed, 5 of them new.
- `cargo clippy --locked --all-targets` reported nothing in new or changed code. The remaining warnings predate this change: five in Contacts (`books.rs`, `exchange.rs` import, `sharing.rs`, `main.rs`) and one in Gateway `browser.rs`. Clippy and rustfmt were added to a throwaway container because the pinned image lacks them.
- `rustfmt --edition 2024 --check` passed for the new modules `src/vcard.rs` and `src/dav/`.
- `TMPDIR=… bash docs/licenses/generate.sh` added `icu_casemap`, `icu_casemap_data` (Unicode-3.0), `utf16_iter` and `write16` (Apache-2.0 OR MIT). `icu_normalizer` was already in the shipped inventory.

The CI results are recorded in the PR.

### Release-gate runs on main (7ee047e)

On 2026-12-11 the owner authorized the automatable release-gate runs. All three workflows were dispatched on `main` at `7ee047e726e1bfa575b3ac7ce3f95b27430113c1` on GitHub-hosted runners. That revision pins Contacts `1.0.0-dev.23` in `tools/installer/suite.sh`.

| Run | Job | Architecture | Result |
|---|---|---|---|
| [Complete-suite installer 48699046453](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699046453) | `clean-install` (Compose) | AMD64 ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699046453/job/149693665511)), ARM64 ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699046453/job/149693665540)) | Passed, 76 PASS lines each, 0 FAIL |
| same | `helm` (Restricted K3s) | AMD64 ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699046453/job/149693665476)), ARM64 ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699046453/job/149693665002)) | Passed, 73 PASS lines each, 0 FAIL |
| same | `upgrade` from `1ab014b` (Compose) | AMD64 ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699046453/job/149693665681)), ARM64 ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699046453/job/149693665499)) | Passed, 39 PASS lines each, 0 FAIL |
| [Small-host 48699049764](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699049764) | `install-4gib` (Compose, Docker capped at 4 GiB) | AMD64 ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699049764/job/149693675277)), ARM64 ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699049764/job/149693674846)) | Passed, 77 PASS lines each, 0 OOM kills |
| [Native qualification 48699052928](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699052928) | `service (contacts-starter)` ([job](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48699052928/job/149693686830)) | AMD64 | Passed, including all 13 CardDAV conformance cases (AC1–AC11) |
| same | `unit (contacts-starter)`, `unit (gateway)`, `frontend (contacts-starter)` | AMD64 | Passed |

What these runs show for Contacts dev.23:

- On Compose, Helm on Restricted K3s and the 4 GiB host, on both AMD64 and ARM64, the signed Contacts workload installed with the suite. It mounted in the workspace for the administrator and a member, and answered its live API through the Gateway. Its sharing directory found the member, and removal from `members` revoked access on the next request.
- The seeded contact survived a no-op reinstall, stop and start, a Docker daemon restart, backup, `remove --delete-data` and restore. The Helm job ran the same stages.
- In the upgrade run, the seeded contact survived a failed update with automatic rollback, an interrupted update, the update to `7ee047e`, refused rollback and restore, and the rollback to `1ab014b`.
- An administrator reset revoked the member's devices (`fp.identity.account.devices.revoke` in Audit).

What these runs do not show:

- The installer browser test makes no CardDAV request and creates no connected device. CardDAV discovery, device credentials, book selection and suspension, and Gateway forwarding of the new DAV methods and headers, did not run on either complete-suite target. The CardDAV conformance cases ran only in the `service` fixture on AMD64.
- In the same Native qualification run, `signed-compose` and `restricted-k3s-probe` failed. Neither one exercises Contacts. See the PRD 0005 gate table for the details, and [the fixes below](#signed-compose-and-restricted-k3s-probe-fixes).

The first and third points above were closed by the [complete-suite CardDAV runs](#complete-suite-carddav-runs-87c3407).

### Complete-suite CardDAV runs (87c3407)

Pull request #78 adds a `carddav` phase to `tools/installer/tests/suite-browser.mjs`. `tools/installer/tests/qualify.sh` and `helm.sh` run it after `members`. Both runs were on the PR head `87c340742ae188296b2019f788a56d4c849d0c79`, on GitHub-hosted `ubuntu-24.04` (AMD64) and `ubuntu-24.04-arm` (ARM64) runners.

| Run | Jobs | Result |
|---|---|---|
| [Complete-suite installer 48817954875](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48817954875) | `clean-install` and `upgrade` (Compose), `helm` (Restricted K3s), each on AMD64 and ARM64 | Passed, including `carddav` |
| [Small-host 48817954707](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48817954707) | `install-4gib`, AMD64 and ARM64 | Passed, including `carddav` |

The phase, through the Gateway of the installed suite:

- After a fresh password and TOTP, Contacts issued a connected-device application password for two selected books and showed it once.
- Discovery returned 308. An anonymous request got a Basic challenge. PROPFIND Depth 1 listed exactly the two books; Depth infinity got 403.
- PUT with `If-None-Match: *` created a card and a repeat got 412. GET returned it. A stale `If-Match` got 412, and an edit with the current `If-Match` was visible in the Contacts API.
- REPORT `addressbook-query` and `addressbook-multiget` returned the card. PROPPATCH was refused.
- COPY with `Destination` and `Overwrite: F` got 412. A foreign `Destination` got 502 from the Gateway.
- MOVE with a false `If` got 412 and with a true `If` got 201. LOCK got 405. DELETE removed the card.
- After revocation in Contacts, the next request got 401.

This closes the complete-suite connected-device and CardDAV gate and end-to-end Gateway forwarding of the DAV methods and headers, on Compose and Helm on Restricted K3s, AMD64 and ARM64. CardDAV on ARM64 is now exercised. Suspension and shared-reader denial are not in this phase; they remain covered by the controlled-development Helm qualification below.

### Signed Compose and Restricted K3s probe fixes

Pull request #76 (head `47e6982`) fixed both failing jobs. Neither gates this PRD.

- `restricted-k3s-probe` now waits for a registered node, then for it to be Ready, then for the namespace's default service account.
- `signed-compose`: the signed Mail and Files fixture `components/mail/tests/signed/files-interop.sh` configured the Gateway with the signed index reference instead of the approved platform manifest from the controller handoff. Every route check failed closed, so the Shell showed "The authorized application catalog is unavailable". This was a test defect, not a product defect; the installer fixed the same defect in `8ffdbb2`.

Dispatch [48811320573](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48811320573) on `47e6982`: `restricted-k3s-probe` and `signed-compose` both passed.

Correction: in the earlier dispatch 48494762715, `signed-compose` failed at enrollment ("Enter the setup key manually"), not on the catalog as the PRD 0005 gate table said.

### Not claimed

- Thunderbird, Apple Contacts and DAVx5 interoperability, including the Thunderbird re-run against unconditional PUT.
- Signed dev.23 in owner-dev.
- Release accessibility and security.

Known behaviors for client qualification:

- PROPPATCH changes nothing, so Apple's me-card PROPPATCH is refused.
- A PUT whose stored form differs from the request, for example LF line endings, returns no ETag. The client fetches it.
- A submitted PHOTO takes the place of the native photo in DAV output.
- Query and listing costs grow with book size.

## Contacts workspace and logo

`FP_TEST_CONTACTS_IMAGE=fuzzypeanut-contacts:workspace bash components/contacts-starter/tests/run.sh` passed the server-side multi-category filtering, category scope and previous regressions. The ordinary 25,000-contact mixed workload measured p95 729 ms at eight-way concurrency. Registry verified the signed package. The browser smoke on persistent Contacts `1.0.0-dev.17` checked three desktop panes, keyboard-accessible selectors, creation and removal of group choices, debounced search, 320 px dark layout, connected credentials and the existing contact workflows.

Computed styles in live Chromium showed no filter, normal blending and a 19 by 30 CSS pixel header mark. Before the change, dark mode served a distinct PNG with a bright exterior contour and both assets reported `Cache-Control: no-store`. The contour visibly dominated the small mark in the dark header. Both themes now serve the same transparent PNG from both Shell origins. Every fully opaque RGB pixel matched the corresponding crop of the original artwork, whose SHA-256 remains `9c3fa1b06746de1d3f57cf27fb7dbdd4369e3c1db24d9bd67a87f5b35d48577d`. The live browser showed the corrected mark in both themes at header size.

## Contact photo collection

Signed Contacts `1.0.0-dev.18` is active in the existing owner-dev project. Contacts owns the gallery data. Editors can add up to four photographs, caption or reorder them, choose the primary and remove individual photographs. The browser previews and enlarges the normalized images. The server accepts only bounded normalized RGB data. vCard export and DAV address data use a PNG of the primary. CSV and list or suggestion APIs omit the photographs. Importing photos embedded in external vCards remains unverified.

`FP_TEST_CONTACTS_IMAGE=fuzzypeanut-contacts:gallery bash components/contacts-starter/tests/run.sh` passed gallery validation, scope isolation, primary-only vCard export and the existing Contacts and DAV regressions. The 25,000-record browse fixture measured p95 695.4 ms at eight-way concurrency. On owner-dev, a synthetic contact created before migration retained its exact primary photo bytes and advanced its revision. Chromium with `FP_TEST_GALLERY=1` verified upload, captions, ordering, primary selection, removal and the enlarged view alongside the established workspace smoke.

The disposable `FP_TEST_OPTIONAL_BINDINGS=1 bash components/shell/tests/run-browser.sh` run passed authorized optional contribution withdrawal without unmounting the consumer. It used a fixture consumer and provider with the current Shell images. The complete PRD 0005 Contacts and optional-AI scenarios on both targets remain open.

## Guided file migration

Built Contacts as `fuzzypeanut-contacts:migration-final`. `FP_TEST_CONTACTS_IMAGE=fuzzypeanut-contacts:migration-final bash components/contacts-starter/tests/run.sh` passed CSV column discovery and mapping, destination isolation, skip-policy confirmation, retained source UID behavior, repeat import and the prior regressions. The 25,000-contact browse fixture measured p95 802.5 ms at eight-way concurrency.

Registry verified the signed bundle, and the existing owner-dev project applied migration 0011 and activated Contacts `1.0.0-dev.19` with retained data. Chromium selected the Outlook file guide, inspected an Outlook-style synthetic CSV, chose destination fields and the address book, reviewed and imported the contact, verified the recipient lookup, downloaded a vCard and removed the synthetic record. Both Shell health checks passed on loopback. The provider guides link to documented export workflows. Direct provider and handset synchronization still need live qualification. [Migration guide and registration requirements](https://github.com/fuzzypeanut/contacts/blob/623fd85f299ea53f02c4a1cb58037d40d98e9181/migration.md)

`FP_TEST_WORKSPACE_K3S=1 FP_TEST_OPTIONAL_BINDINGS=1 bash components/shell/tests/run-browser.sh` passed with the Restricted K3s Gateway, the current Shell and an optional-provider fixture. It verified optional contribution withdrawal without unmounting the consumer. The complete Contacts lifecycle and configured optional-AI qualification remain open.

## Frozen dev.19 controlled-development qualification

The owner accepted Contacts `1.0.0-dev.19` as interim product delivery. The new qualification used an isolated Compose archive of `1f6b9fa` and the signed dev.19 release inputs, with fresh synthetic data and distinct loopback ports. It did not update owner-dev.

| Gate | Observed result | Still required |
|---|---|---|
| Compose bootstrap and tenant isolation | Real administrative invitation, enrollment and app sign-in. Chromium reached Contacts and created a record with AI absent. After separate activation in a second organization, its workspace was empty and foreign detail and write requests returned 404. | Repeat the actual Contacts workflow and device scope matrix on fresh Helm. |
| Compose lifecycle | Withdrawal denied API access. Exact fenced reconciliation verified uninstall with data retained. A fresh execution reactivated Contacts and Chromium found the original record. Registry rejected an in-place change for the stateful release with `STATEFUL_RELEASE_CHANGE_REQUIRES_RECOVERY`. | Exercise failed stateful upgrade recovery and scoped, separately authorized application-owned purge, including preservation of a second tenant's records. |
| Package admission | Signed negative variants rejected with `INVALID_MANIFEST`, `GRANT_REQUIRED` and `DEPENDENCY_MISSING`. A candidate declaring TypeScript SDK `>=99.0.0 <100.0.0` was accepted through install intent. Its execution was never prepared. | Enforce SDK compatibility at admission using actual release evidence. The SDK package metadata and Contacts manifest disagree on supported major versions. Reproduce the independent scaffold through package verification. |
| Kubernetes controller | The signed ingress conformance fixture ran under the unattended controller on Restricted K3s. Browser installation, readiness mTLS, authenticated routing, approval withdrawal and exact cleanup passed. The harness supplied the exact execution credential. | Repeat with Contacts itself and qualify workload credential provisioning without the fixture. |
| Canonical identity and capability resilience | Ordinary Contacts operation with AI absent passed on fresh Compose. | Show preservation of the same Contacts actor, data ownership and audit history through real OIDC migration. Exercise an unavailable optional capability on both targets. |

The Compose run used the existing owner-dev bootstrap, signed Contacts install, and controller reconciliation entry points from an isolated archive, with a separate Compose project and an additional synthetic organization. The K3s run used `components/deployment-controller/tests/live_automatic_compose.sh` with `FP_TEST_K3S=1 FP_TEST_CONNECTED=1 FP_TEST_LIVE_READINESS=1 FP_TEST_LIVE_NATIVE_INSTALL=1 FP_TEST_LIVE_NATIVE_WATCH=1` and the signed ingress fixture. These cases leave PRD 0005 integration open. The mandatory DAV, supported-client and release qualification requirements remain tracked. [Retained gates](../prds/Done/0005-conformance-plugin.md#controlled-development-qualification) · [Release qualification](../prds/Todo/0061-foundation-release-qualification.md)

### SDK admission correction

Commit `68bb0e1` derives the supported SDK versions from the TypeScript, Rust and Python package metadata at Registry build time. All three are `0.1.0`. The shared admission path rejects incompatible declarations before staging, and Registry checks older staged candidates again before creating a new intent or preparing an execution. This qualifies declared range compatibility. Evidence attesting which SDK compiled a third-party artifact remains a separate manifest obligation.

Built with `docker build -f components/registry/Dockerfile -t fuzzypeanut-registry:prd0005-sdk .`. The signed catalog suite used `FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0005-sdk FP_TEST_GATEWAY_IMAGE=fuzzypeanut-shell:owner-dev FP_TEST_RELEASE_CHANGE=1 FP_TEST_UNINSTALL=1 FP_TEST_RELEASE_TRANSITION=1 bash components/gateway/tests/run-tls.sh`. It passed exact, inclusive and exclusive bounds, Rust and Python support, and rejected TypeScript `>=99.0.0 <100.0.0` at admission. The suite also passed stateless lifecycle, retained uninstall, scope isolation and revocation. The first test invocation selected an unavailable Gateway tag. The successful run used the same Gateway binary from the Shell image.

`FP_TEST_CONTACTS_IMAGE=fuzzypeanut-contacts:migration-final FP_TEST_AUTHORIZATION_IMAGE=fuzzypeanut-authorization:controlled-0004 bash components/contacts-starter/tests/run.sh` passed the frozen backend regressions, including migrations, book and tenant isolation, recipient lookup and scoped CardDAV. The 25,000-record browse run measured p95 898.6 ms over 40 requests at eight-way concurrency. Contacts packaging uses dev.20 for the corrected signed manifest so it does not replace a digest at the existing dev.19 version. Product scope stays frozen.

Remaining controlled-development gates include the independent scaffold, actual Contacts on Helm, failed stateful migration recovery and authorized removal of a single tenant's Contacts data, canonical ownership and audit continuity through OIDC migration, and unavailable optional capability verification. Preserve current CardDAV and production qualification gates.

A fresh disposable Compose project with separate loopback ports used the corrected Registry and a newly signed dev.20 Contacts manifest with the frozen frontend and backend artifacts. Chromium completed administrator invitation and enrollment, signed in, opened Contacts and saved a record. The connected-device workflow issued a credential after fresh authentication. HTTPS discovery and selected-book access passed, APIs denied the device credential, and revocation removed DAV access. A separately approved and activated installation in a second organization returned an empty search and workspace and denied direct reads and writes of the first organization’s record. Only synthetic records and credentials were used.

The Restricted K3s run repeated `components/deployment-controller/tests/live_automatic_compose.sh` with the flags above and `FP_TEST_REGISTRY_IMAGE=fuzzypeanut-registry:prd0005-sdk`. The signed ingress fixture passed the native browser request, unattended reconciliation, mTLS readiness, authenticated routing, withdrawal and exact cleanup. The exact-fence credential projection remained harness-assisted. Actual Contacts on Helm remains a separate qualification case.

On the corrected Compose build, withdrawal again denied access to the Contacts API. The controller completed fenced uninstall with data retained, then activated a fresh execution. Chromium reopened the record created before withdrawal.

### Contacts qualification from 251970a

| Gate | Verified observation | Boundary |
|---|---|---|
| Independent build and packaging | `bash components/contacts-starter/tests/scaffold.sh 251970a` built both images from an archive containing only Contacts, the Rust SDK and shared design system. Both image identities matched the Compose-tested build. The disposable publisher signed the independently built artifacts, and offline `fp-registry verify-package` and catalog staging agreed on the candidate digest. | Exercises the Contacts starter source and the publication-independent package workflow. Full developer CLI publishing remains DX-01. |
| Failed stateful migration and recovery | On real Contacts PostgreSQL, withdrawal denied browser API access and fenced uninstall retained data. A disposable build added a migration that changed the schema and rows, then failed within the SQLx transaction. PostgreSQL retained neither the column nor the migration entry. The original signed release reactivated, and Chromium reopened its original contact. | Tests operator-supervised retained replacement on Compose. Stateful destructive migration and actual Contacts Helm recovery remain unqualified. |
| Separately confirmed tenant purge | Registry bound the owner key to a retained scope and recorded separate plan confirmation. The Contacts maintenance worker denied the runtime role, foreign-tenant scope and a held scope. After successful deletion, an intentionally failed signing handoff retried to the same receipt, which Registry verified. A direct read of every Contacts table with an organization column found zero target-tenant rows, and the second tenant's witness remained. Replaying the completed plan preserved a new scope's record. | Actual Contacts data on disposable Compose. Existing native browser and Kubernetes purge evidence uses the generic retained-store fixture. |
| Missing optional capability | A separately signed test variant of Contacts declared a capability with no provider. The Registry intent had no binding. The signed application activated and the ordinary create workflow passed through Chromium with no AI contribution. | Tests Compose behavior with a qualification-only manifest. Actual Contacts on Helm remains open. |

The purge used the existing `catalog purge bind-owner`, `prepare`, `confirm`, `status` and `complete` operations. The Contacts-owned SQL installed as the migration role, then the existing `components/deploy/data-owner/purge.sh` ran as an independent maintenance login over verified TLS. See the [maintenance contract](https://github.com/fuzzypeanut/contacts/blob/623fd85f299ea53f02c4a1cb58037d40d98e9181/maintenance/README.md). All tests used disposable data, keys and project names. Preserve production workload credential, CardDAV interoperability, security and accessibility qualification.

**OIDC continuity on Compose.** The generic OIDC adapter and a real Dex issuer ran on the isolated database network with HTTPS and the approved issuer address. Identity admitted the adapter's proof key for session establishment and the operator approved the provider for the Contacts organization. The protected binding migration retired the synthetic native binding. Chromium verified that the prior native session could no longer reach Contacts, signed in through Dex, reopened the existing record and edited it. Read-only checks found both the retirement and migration in the Identity operator journal, plus create and edit rows for the same actor and contact in the Contacts mutation journal. These are app-owned and Identity journal observations. No provider credentials were added to persistent owner-dev.

**Still open.** The actual Contacts release must run through the Helm deployment path with authenticated browser and device requests. The existing Kubernetes ingress fixture and Helm Gateway packaging results cover their own boundaries. The Contacts recovery, scoped purge and optional-capability evidence above applies to Compose.

### Actual signed Contacts through Helm on Restricted K3s

The disposable cluster used the pinned K3s image from `components/deployment-controller/tests/live_automatic_kubernetes.sh`. The Shell was installed with `helm upgrade --install qualification-shell components/deploy/helm/shell -n fuzzypeanut-system` using a digest-pinned image, a private configuration Secret and a read-only PVC containing the Registry-verified frontend. The actual Contacts backend ran in `fp-workloads` at the signed dev.20 OCI digest. The production-intended controller and separate activator consumed the Registry fence, reconciled the workload and verified its workload-bound mTLS readiness proof. No generic ingress application served these Contacts requests. The test reused isolated Compose PostgreSQL, Registry, Identity, Authorization and fp_auth authorities via private endpoints. The administrative enrollment origin also remained on the separate disposable Compose Shell. Kubernetes workload execution, application ingress, signed assets and authenticated Contacts traffic all ran through the actual Helm Shell and the Kubernetes Contacts Pod.

Two gaps prevented using the unmodified Kubernetes connected adapter for a stateful application. It could project its four readiness credentials but had no application configuration file, and its admission rules provided no operator-approved application dependency egress. Commit `0e3dd04` adds the exact-fence configuration projection and a separate exact-workload operator egress policy. Live admission denied arbitrary deployments, Secret reads by the controller, controller attempts to approve egress and an operator rule with a broad destination. The operator policy permitted only its named DNS, PostgreSQL and Authorization peers. The qualification operator projected the scoped secrets and authorized those destinations manually. This is still the documented provisioning limitation.

| Gate | Observation |
|---|---|
| Browser and device traffic | Chromium used the enrolled synthetic administrator to sign in through the Helm application origin, open Contacts, and create a record. Fresh authentication issued a selected-book device credential. Anonymous HTTPS discovery challenged, the issued credential discovered its book and synchronized a vCard, unrelated books and browser APIs denied the credential, and individual revocation removed DAV access. |
| Tenant isolation | Two independently approved Kubernetes Contacts workloads served their organizations through the same Helm Shell. The second organization had no first-organization search results, and direct access and writes to the first organization's contact ID returned 404. |
| Stateful recovery | The Kubernetes-only organization lost browser API access on withdrawal. Fenced reconciliation completed retained uninstall. A Restricted Kubernetes maintenance Pod ran the deliberate SQLx migration failure using the independent migrator role. Neither its schema addition nor the migration record persisted. A fresh Registry fence reactivated the prior signed release, and Chromium reopened the original record. The controller's deny policy stayed in place while the Pod terminated. |
| Confirmed purge | The data owner ran the existing Contacts maintenance worker after Kubernetes withdrawal and retained uninstall. The Registry confirmed the scoped plan separately and accepted its signed receipt. A runtime account, a foreign tenant and a held scope were denied. A lost signing response retried safely. The other organization and a newly registered scope kept their records. |
| Optional capability and AI | The signed Contacts qualification variant declared an optional capability without a provider. Its Kubernetes intent contained no binding for that capability. The Shell exposed no AI contribution, and Contacts created a contact in Chromium. |
| Shared reader and suspension | A second authenticated account could read a shared address book. Browser API and CardDAV writes were denied. After Identity suspended that account, the existing browser session and the issued device credential immediately lost Contacts access. |
| OIDC continuity | Following migration of the canonical owner's binding, the prior native session lost Contacts access. Chromium signed in through real Dex via the Helm Shell, opened the existing Kubernetes Contacts record and edited it. Identity and Contacts journals verified the same canonical actor before and after the migration. |

Lifecycle testing used a Kubernetes-only installation history for the target organization. In an exploratory adapter-switch case, Registry kept the subsequent Kubernetes uninstall pending because the organization's prior execution had a Compose cleanup observation. Cross-adapter migration remains unqualified. A Helm-installed Shell and Restricted Kubernetes Contacts were verified using deployment-local test authorities. The full production Helm foundation, automated workload credential provisioning, mandatory CardDAV coverage, client-specific interoperability, release accessibility and unresolved security qualification remain tracked.

The live Pod mounted one read-only Secret with exactly five files. API-server dry runs rejected an additional Secret mount and a Deployment trying to borrow the Contacts workload selector. The Helm tests exercised the protected controller and activator with manually provisioned exact-fence credentials and explicit reconciliation requests. They qualify the same-target controlled-development flows. No production deployment or cross-adapter migration capability is claimed.

Qualification command sequence used `fp-registry catalog stage`, `approve`, `intent` and `prepare-execution`, followed by `fp-deployment-controller inspect-handoff kubernetes ORG REQUEST FENCE`. After the fixture projected the exact Secret and egress, it ran `fp-deployment-controller reconcile-connected kubernetes ORG REQUEST FENCE`, `kubectl -n fp-workloads rollout status deployment/WORKLOAD`, and `fp-deployment-controller activate-connected kubernetes ORG REQUEST FENCE`. Retained removal used `fp-registry catalog uninstall-retain ORG org.example.contacts REQUEST kubernetes GENERATION` after approval withdrawal and repeated reconciliation through Pod termination. The maintenance Pod ran `fp-contacts-starter migrate` with the deliberate failing migration. Purge used the same protected Registry operations and shared worker described above. Chromium drove the Helm origin via a port-forward bound only to the disposable node's private fixture-network address.

The owner accepted the qualification evidence at `ac144be` for private controlled-development integration. The approval preserves the documented deployment fixtures, cross-adapter limitations, and CardDAV, accessibility, interoperability and production release gates.

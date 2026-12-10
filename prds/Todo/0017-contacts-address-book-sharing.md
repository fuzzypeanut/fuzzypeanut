# Named Contacts address-book sharing

Owner-approved follow-up to unified workspace usability integration. Existing private and organization-wide address-book modes remain supported.

The owner has full control of an address book, including sharing and deletion. Editors can create, modify and delete contacts. Viewers can read contacts. Private books remain owner-only unless the owner explicitly grants access to a person or group. Organization-wide access remains an explicitly configured address-book setting.

Use the existing Authorization group and recipient-discovery contracts. Store resource grants in Contacts-owned storage against stable canonical account or group IDs. Check resource ownership before discovery or grant management. Recheck recipient eligibility when saving grants and live group membership when serving a shared address book. Keep the connected-device credential scoped to the canonical account, organization, protocol and selected books.

| Acceptance criterion | Required evidence |
| --- | --- |
| Owners discover, grant, change and remove individual or group access by human-readable label. Editors and viewers cannot manage grants or delete the book. | Authenticated browser workflows with owner, editor, viewer and unrelated accounts, duplicate names and cross-organization denial. |
| Editors can create, change and delete contacts. Viewers can read them. Revocation or group withdrawal promptly removes access. | Browser and server authorization tests, including suspended accounts and stale selection. |
| CardDAV observes equivalent current book permissions and cannot bypass browser authorization. | Scoped-device DAV discovery, read, write and delete checks before and after grant removal, group withdrawal and account suspension. |
| Existing private and explicitly configured organization-wide modes keep their current behavior and data. | Retained-data upgrade and browser/DAV regressions using existing books and connected-device credentials. |

This work is separate from the current usability rollout and does not change tracked CardDAV protocol, client or production qualification.

## Implementation plan record

The owner approved the implementation plan on 2026-12-10 with these adjustments:

- The PRD 0005 Contacts feature freeze is lifted for this PRD only.
- Effective role = the highest of the book's organization-wide `access`, a direct grant and a grant to a group the account currently belongs to. The owner always has full control. With no grants, every existing book behaves exactly as before.
- Deleting a book is owner-only and returns 409 `BOOK_NOT_EMPTY` while the book holds any contact.
- Adding Contacts to the group-check and sharing-directory admissions (owner-dev and installer) is approved operator configuration.
- Contacts migration `0013` and signed release `1.0.0-dev.22`.
- Server verification runs on GitHub CI (`service` and `frontend` jobs for `contacts-starter`) from a draft PR.
- Authenticated browser evidence with owner, editor, viewer, unrelated and cross-organization accounts is a **release gate**, not a CI gate. The CI `frontend` job only type-checks and builds, and `tests/browser.mjs` needs a live signed workspace. The evidence is taken in owner-dev or signed Compose with temporary synthetic accounts after the signed `1.0.0-dev.22` deploy. Until then it does not exist and is not claimed.

### Measurable acceptance criteria

| ID | Criterion |
| --- | --- |
| AC1 | Only the book owner can search the recipient directory (`resourceType` `address-book`). Results never include the owner. Each result has a label and an optional disambiguator, so same-name accounts can be told apart. Accounts outside the organization are never returned. |
| AC2 | The owner can grant, change and remove view or edit access for an account or a group. Each change carries `If-Match` with the share revision and an `Idempotency-Key`. Eligibility is rechecked on save: an ineligible recipient gets 403, a wrong revision 412, a reused key with a different body 409. An exact retry returns the original result. |
| AC3 | The grant list resolves labels in batches of at most 25. A label that cannot be resolved is shown as unavailable, not as an error, and the grant stays removable. |
| AC4 | Editors and viewers get 403 on the share list, recipient search, share change, book `PUT` and book `DELETE`. Unrelated and cross-organization accounts get 404. |
| AC5 | Editors can create, change and delete contacts in the book, including bulk actions, import, merge and CardDAV. Viewers can read and export only; every write returns 403. |
| AC6 | Removing a grant, removing the account from a granted group, or suspending the account removes access on the very next request. No access decision is cached. |
| AC7 | When the selected book is no longer visible, the browser reloads the book list, falls back to the personal book and shows a notice. |
| AC8 | CardDAV privileges, PROPFIND, GET, PUT and DELETE use the same role function as the browser API. The device credential stays limited to its account, organization, `carddav` protocol and selected books. A grant never adds a book the credential did not select. |
| AC9 | Books, contacts and device credentials that exist before the upgrade keep their listing, permissions, DAV write privileges and data after migration `0013`. |
| AC10 | Book deletion is refused for non-owners (403 if visible, otherwise 404) and for non-empty books (409), and succeeds for an empty book with the current revision. Its grants are removed with it. A device that selected the deleted book gets 404 for it. |

Intentional change: an organization-wide reader or editor who sends book `PUT` now receives 403 instead of 404, as AC4 requires. The book stays unchanged in both cases.

### Traceability matrix

| AC | Implementation | Verification (CI unless marked) |
| --- | --- | --- |
| AC1 | `src/sharing.rs` `search`, `directory`; `contacts.openapi.json` | `crud.py sharing_manage`; release gate: `tests/browser-sharing.mjs` |
| AC2 | `src/sharing.rs` `change`; migration `0013` | `crud.py sharing_manage` |
| AC3 | `src/sharing.rs` `list`; `web/AddressBookSharing.svelte` | `crud.py sharing_manage` (unavailable label); release gate: `tests/browser-sharing.mjs` |
| AC4 | `src/sharing.rs` owner checks; `src/books.rs` `change`, `remove` | `crud.py sharing_manage`, `book_delete`; release gate: `tests/browser-sharing.mjs` |
| AC5 | `src/books.rs` `access`/`contact_owner` and every caller | `crud.py sharing_roles`; release gate: `tests/browser-sharing.mjs` |
| AC6 | per-request `access` with live group checks | `crud.py sharing_before`, `sharing_after` |
| AC7 | `web/Contacts.svelte` stale-selection fallback | frontend type-check and build; release gate: `tests/browser-sharing.mjs` |
| AC8 | `src/dav.rs` using `books::access` | `crud.py sharing_before`, `sharing_after`, `book_delete` |
| AC9 | additive migration `0013`; role function defaults | `run.sh` upgrade path from the main-branch image (`FP_TEST_CONTACTS_UPGRADE_IMAGE`) seeding `org-legacy` books in `run.sh`, then `crud.py legacy_books`; existing `books` and `carddav` scenarios |
| AC10 | `src/books.rs` `remove` | `crud.py book_delete`; release gate: `tests/browser-sharing.mjs` |

### Implementation notes

- Suspension in the service harness is the withdrawal of the account's organization membership in a new Authorization policy revision. Authorization then refuses the route on the next request (403 over HTTP and CardDAV). Identity account disablement acts earlier, at sign-in and delegation issuance, and is not exercised by this harness.
- The installer admits Contacts in its `directory` stage. No separate upgrade stage was added: `suite.sh update` (PR #46) clears that stage and reruns it, so an updated installation admits Contacts too.
- Owner-dev's admission files are private operator inputs, not repository files. The entries Contacts needs are documented in `components/deploy/owner-dev.md` and are added at the release gate.
- The CI upgrade check builds the previous Contacts from `origin/main`. Once this change merges, that check upgrades main to itself on later runs.
- `tests/browser-sharing.mjs` is the release-gate runner for authenticated browser evidence (owner, editor, viewer, unrelated and cross-organization accounts, keyboard recipient selection, stale selection, deletion). It needs a live signed workspace and has not been run.

### Verification

GitHub CI on PR #54, run against `40e8057`:

- `service (contacts-starter)` passed: `bash tools/distribution/qualify-ci.sh service contacts-starter` with real PostgreSQL, Authorization, the recipient broker, the test-only Identity name projection and a retained-data upgrade from the main-branch image. The new scenarios `legacy_books`, `sharing_manage`, `sharing_roles`, `book_delete`, `sharing_before` and `sharing_after` passed, along with every existing scenario.
- `frontend (contacts-starter)` passed: `svelte-check` (0 errors, 0 warnings) and the Vite build.
- `clean-install` passed on AMD64 and ARM64. The complete-suite installer found a member by name through Contacts' sharing directory, granted the member access to a book, and confirmed the member can see it.
- Locally, in the pinned Rust container: `cargo check --locked -j 4` and `cargo test --locked -j 4` passed (the crate has no unit tests).

Release gate, still open: deploy signed `1.0.0-dev.22`, add the owner-dev admission entries described in `components/deploy/owner-dev.md`, then run `tests/browser-sharing.mjs` with temporary synthetic owner, recipient, unrelated and foreign accounts. That browser evidence does not exist yet.

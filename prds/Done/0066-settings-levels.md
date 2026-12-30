# PRD 0066 — Server, organization and personal settings

Status: **Done (2026-12-29, AMD64).** Every requirement is met; [progress by requirement](#progress-by-requirement) has the evidence. S-9 is implemented as proposed, and the owner still has to confirm it on the [owner checklist](../../docs/owner-checklist.md#open-questions). Proposed 2026-12-22 from the owner's direction of the same day. Items marked *proposed* are implemented as written and need the owner's confirmation.

## Decision

The owner's words: "We may wanna block spammer.com from mailing our domain. You may wanna block exboyfriend.org from mailing you. The core and every plugin should expose this paradigm and make the distinction." And: "for debug purposes admins should be able to see that you forgot you blocked exboyfriend.org".

The owner set three levels on 2026-12-22: "server, org (for multi org installs), personal".

Every setting declares which levels it has. The core and every plugin show the levels separately and combine them by the same rules.

| Level | Who changes it | Applies to | Example |
| --- | --- | --- | --- |
| Server | Server administrators (the specification's platform administrators) | Every organization on the installation | Block spammer.com everywhere |
| Organization | That organization's administrators | Its members | Block a competitor's newsletter for one organization |
| Personal | Each member | That member, in that organization | Block exboyfriend.org for me |

**Installations with one organization** show only **Server settings** and **Personal settings**. The organization level appears when a second organization is created (S-13).

Secrets, network access and approved providers stay in the operator's configuration files, outside all three levels.

## State when proposed (2026-12-22)

- **Appearance** already has two of the levels: an organization theme, a personal choice, and `allowOverrides` ([contract](../../contracts/shell/appearance-v1.openapi.yaml)). It is the model for this PRD.
- **Application configuration v1**, since removed (S-3), covers workspace-managed settings only. It has flat text, number and boolean fields, so it can't hold a block list. The Shell, the Registry and the SDK support it; no first-party application uses it.
- **Applications** each do it their own way. Files has a separately permissioned administration screen. Mail and Calendar have personal preferences only. Documents, Spreadsheets and Presentations keep some preferences only in the browser. Contacts has none.

## Combining levels

Values pass from server to organization to personal. A setting with more than one level declares one rule:

| Rule | Result | Example |
| --- | --- | --- |
| `merge` | The lists of all levels apply. A lower level can't remove an entry from a higher one. | Blocked senders |
| `override` | Each level sets a default for the levels below, and may lock it. The lowest value set without a lock above it applies. | Working hours; Appearance |
| `limit` | Each level sets a minimum or maximum. A lower level can make it stricter, never looser. The member chooses within it. | Days to keep deleted files |

If a limit is tightened, a personal value outside it is kept but the limit applies. Loosening the limit restores the member's choice.

**Conflicting limits.** The higher level wins, and the allowed range is never empty. Levels are applied from server to personal. A minimum or maximum outside the range already set above it counts as the nearest end of that range.

Example: an organization requires at least 30 days of trash retention, then the server sets a maximum of 7. The organization's minimum counts as 7, so the effective value is exactly 7 days for everyone in it. The stored 30 is kept and applies again if the server's maximum is raised or removed.

- A level can't save a minimum above its own maximum, or a new limit outside the range it inherits. The write is refused with `LIMIT_CONFLICT` and the allowed range.
- A higher level can save a limit that conflicts with a lower one. The write is first refused with `LIMIT_CONFIRMATION_REQUIRED` and the affected organizations, and succeeds only when repeated with confirmation. The affected organization's administrators then see that their limit is overridden, and by which level.
- An application that deletes content must treat the changed range as a new limit, with its usual warning and delay. In Files that is [F-3](https://github.com/fuzzypeanut/files/blob/main/prds/Done/0068-files-settings-levels.md).

## Administrator diagnosis

An organization administrator, for members of that organization, or a server administrator, for any member, can answer "why isn't this working for Olivia?" without asking Olivia to search her settings:

- Choose a member and an application, and see each effective setting, its value and the level it comes from.
- Applications can add a test. Mail's takes a sender address and answers, for example, "Blocked by Olivia's personal settings". *Provisional (2026-12-27):* the setting's signed declaration names the [test](../../contracts/settings/README.md#diagnostic-tests) and its text inputs, and the Shell shows the form and a plain-text answer.
- The view is read-only. Administrators can't change another member's personal settings.
- Personal settings that are written content or secrets, such as email signatures, templates and credentials, are not shown. The declaration marks them `private`, and the view shows only that they are set.
- *Proposed:* every view is audited, and the member can see who looked, when, and at which application. Personal settings pages state that administrators can view them.

## Requirements

| ID | Measurable acceptance criterion | Verification |
| --- | --- | --- |
| S-1 | The signed manifest declares every setting: ID, title, description, its levels, the combining rule when there is more than one, value type, and `private` where it applies. An application without settings declares an empty list. | Schema and Registry tests with positive and negative fixtures |
| S-2 | The Registry refuses a package without a declaration, with a clear error. It starts refusing only once every first-party application declares its settings. | Registry test; complete-suite installation |
| S-3 | A versioned contract, settings v1, has separate routes for server, organization, own personal, own effective and diagnostic settings. Values include booleans, numbers, text, choices and lists of up to 10,000 entries. Writes keep revision checks and safe replay. It replaces application configuration v1. | Contract fixtures run against every implementing application |
| S-4 | Each application stores and enforces its own settings. Server values are stored once per application and apply to every organization that has it, including one that installs it later. The server applies the effective value, including in background work; hiding a control is not enforcement. | Service tests per application with two organizations, calling the API directly |
| S-5 | Server settings, organization settings and diagnosis each have their own permission, separate from using the application and from each other. Server administrators receive all three by default, and organization administrators the last two for their organization. Each can be withdrawn. An organization administrator can never change a server setting. | Authorization tests: member, each permission alone, organization administrator, server administrator, other organization |
| S-6 | Administration has one **Server settings** and one **Organization settings** page, and the member's account area has one **Personal settings** page, each grouped by core and by application. An application's own settings screen shows the same values. | Browser tests on both origins |
| S-7 | Wherever a higher level affects a setting, members and organization administrators see its value and which level it comes from. Locked settings are visible but disabled, with the reason. | Browser tests: `merge`, `override` locked and unlocked, `limit`; keyboard and screen-reader names |
| S-8 | An administrator can view a member's effective settings and their sources as described above. `private` values never appear in the response. | Service and browser tests, including a check of the raw response |
| S-9 | Each diagnostic view is audited with administrator, member, application and time, but not values. The member can see this record. | Audit and browser tests |
| S-10 | A changed setting takes effect for new requests and new background work within 5 seconds. | Service tests with timing |
| S-11 | No organization or personal setting, and no organization administrator's diagnosis or test, crosses an organization boundary. A server administrator chooses one organization for each diagnosis. A member of two organizations has separate personal settings in each application. | Service tests with one account in two organizations |
| S-12 | The Rust, TypeScript and Python SDKs provide the combining rules, checked against one shared set of test vectors. The plugin template includes a working example. | SDK conformance; template CI |
| S-13 | With one organization, no organization level is shown. Settings that belong to an organization, such as its profile or a member's quota, appear on the server page. Creating a second organization shows the organization level without changing any stored or effective value, and first lists the server settings that the new organization will inherit. | Browser and service tests: one organization, then two |
| S-14 | In a multi-organization installation, organization administrators see the server values that affect them, but nothing about other organizations. | Service, including the raw response |
| S-15 | Conflicting limits resolve as described under *Conflicting limits*, and the same stored values always give the same effective value, whatever order they were saved in. | Shared vectors run by all three SDKs, below; service tests for both refusals, the confirmation and the notice |

### Shared vectors for conflicting limits

The value is days. The member chose 45, and "none" means that no limit is set.

| Step | Server | Organization | Effective range | Effective value |
| --- | --- | --- | --- | --- |
| 1. The organization sets a minimum of 30 | none | at least 30 | 30 or more | 45 |
| 2. The server sets a maximum of 7 and confirms | at most 7 | at least 30 (stored) | 7 to 7 | 7 |
| 3. The server raises its maximum to 60 | at most 60 | at least 30 | 30 to 60 | 45 |
| 4. The server removes its maximum | none | at least 30 | 30 or more | 45 |
| Reverse order: the server's maximum of 7 is already set | at most 7 | at least 30 refused, `LIMIT_CONFLICT` | 7 or less | 7 |
| Opposite bounds: the server sets a minimum of 60 over an organization maximum of 30, and confirms | at least 60 | at most 30 (stored) | 60 to 60 | 60 |

The [limit write vectors](../../contracts/settings/limit-writes-v1.json) exercise S-12 and S-15 in the three SDKs. The helpers check proposed values against the inherited range and identify affected organizations. The administrative Gateway and the Shell carry the refusals, the confirmation and the notice. Each application enforces its limits in its own transaction and adds its own deletion safeguards.

## Core settings

| Setting | Level | Rule |
| --- | --- | --- |
| Theme and font | Server, organization, personal | `override`, using today's `allowOverrides` |
| Light or dark, density | Personal | |
| Sign-in and multi-factor policy | Server, organization | `limit`: an organization can be stricter |
| Organization name and profile | Organization | |
| Navigation expansion | Personal | |

The server level of theme and sign-in policy is new. It starts unset, so an upgrade changes nothing. Existing appearance and sign-in values, routes and permissions keep working. They gain declarations and appear on the shared pages.

[Authorization server appearance](../../components/authorization/README.md#server-appearance) covers the shared theme and font policy in the service. Existing personal preferences stay in Identity. [Gateway](../../components/gateway/README.md) exposes administrative reads and writes for the server theme. The Shell's Server settings, Organization settings and Personal settings pages edit the core settings and show the level each value comes from. Their declarations are in [core-appearance-v1.json](../../contracts/settings/core-appearance-v1.json).

## Not settings

Sharing a file, calendar or address book is a permission on that item and stays where it is. Interface state, such as the last open tab, is not a setting.

## Applications

| Application | PRD | First use |
| --- | --- | --- |
| Mail | [0067](https://github.com/fuzzypeanut/mail/blob/main/prds/Done/0067-mail-settings-and-blocked-senders.md) | Blocked senders |
| Files | [0068](https://github.com/fuzzypeanut/files/blob/main/prds/Done/0068-files-settings-levels.md) | Retention limits |
| Contacts | [0069](https://github.com/fuzzypeanut/contacts/blob/main/prds/Done/0069-contacts-settings-levels.md) | Organization-wide address books |
| Calendar | [0070](https://github.com/fuzzypeanut/calendar/blob/main/prds/Done/0070-calendar-settings-levels.md) | Working hours |
| Documents, Spreadsheets and Presentations | [0071](0071-office-settings-levels.md) | Default page size |

## Progress by requirement

State on 2026-12-29, with the applications at the commits that [compat/suite.json](../../compat/suite.json) pins. "Platform" is this repository: contracts, SDKs, Registry, Gateway, Authorization, Audit and Shell.

**Met:** S-1 to S-8 and S-10 to S-15. **Met as proposed:** S-9, which waits for the owner's confirmation ([owner checklist](../../docs/owner-checklist.md#open-questions)).

| ID | Done | Open |
| --- | --- | --- |
| S-1 | Schema, conformance fixtures and Registry tests. All seven applications declare their settings | None |
| S-2 | The Registry refuses a new package without a declaration with `SETTINGS_DECLARATION_REQUIRED`: upload, command line, review and fetch from a source, `fp.sh preflight` and `fp plugin validate`. One admitted earlier keeps its whole life cycle and can be reinstalled from its source with the same digest. The seven pinned applications and the three templates declare their settings; `fp-auth` is not a Registry package. All seven applications were installed with the refusal in hosted CI at 32b383b8 (Mail dev.16), on Compose in [`clean-install`](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/52614193395/job/162814687718) and on Kubernetes in [`helm`](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/52614193395/job/162814687658). With Mail dev.17 all seven were installed again at eed06de3, on Compose ([`clean-install`](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/52659132447/job/162964640810)) and on Kubernetes ([`helm`](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/52659132447/job/162964640814)). | None |
| S-3 | Contract, fixtures and generated SDK types. Calendar, Contacts, Files, Mail and the three Office editors check their answers against the contract. Application configuration v1 is removed: a new package that uses it is refused with `CONFIGURATION_CONTRACT_WITHDRAWN`, and one admitted earlier keeps running without that route in the Shell. Infrastructure providers use settings v1 at the server and organization levels | None |
| S-4 | Core settings are stored and enforced in Authorization and Identity. Calendar, Contacts, Documents, Files and Mail store and enforce all their levels, Mail also while it synchronizes and removes old content, Spreadsheets and Presentations their personal settings. Calendar serves one organization for each deployment and shares the server values through its database | None |
| S-5 | Three separate grants, checked by Authorization, by the Gateway and by Calendar, Contacts, Files, Mail and the Office editors on every request. The first administrator receives all three. A new organization gives its administrators the last two unless its policy denies them or already names them. Mail's service suite gives a member only the server grant, and another only the diagnosis grant ([mail#110](https://github.com/fuzzypeanut/mail/pull/110)). It passed in hosted CI at the pinned Mail b1a87bd ([`service`](https://github.com/fuzzypeanut/mail/actions/runs/52625200110/job/162849412939)) | None |
| S-6 | Server, Organization and Personal settings pages on both origins. The screens of Calendar, Contacts, Files, Mail and the Office editors read and write the same stored values as those pages. An open page finds an application that starts serving later, and asks again when an answer is missing. Mail's installed browser test opens its settings on the Organization settings and Personal settings pages, and compares the Personal settings page with Mail's own screen ([mail#110](https://github.com/fuzzypeanut/mail/pull/110)). It passed in hosted CI at the pinned Mail b1a87bd ([`installed`](https://github.com/fuzzypeanut/mail/actions/runs/52625200110/job/162849413408)) | None |
| S-7 | Sources, locks and limits in the editors | None |
| S-8 | Diagnosis route and view, and an application's own test. The Gateway refuses a private value from an application. Calendar, Contacts, Files, Mail and the Office editors answer the diagnosis route. Mail declares the only test, the check of a sender | None |
| S-9 | Audit receipt before disclosure, and the member's own history (*proposed*). The record of a test names the tested setting. Calendar, Contacts, Files and Mail say in their settings that administrators can look. The Office editors have no such screen | The owner's confirmation |
| S-10 | Core settings and the open personal editor within 5 seconds. Calendar, Contacts, Files and the Office editors time the next request, and Files a running cleanup pass. Mail keeps no copy: it reads the stored levels for each request, synchronization and removal of old content. Its service test ([mail#106](https://github.com/fuzzypeanut/mail/pull/106)) changes the blocked senders at each of the three levels, and requires the next request and the start of the next synchronization within 5 seconds. How long that synchronization then takes at the mail server is measured, not limited | None |
| S-11 | Gateway and Authorization scoping. Contacts, Documents, Files and Mail keep one account's settings apart in two organizations. Calendar, Spreadsheets and Presentations serve one organization for each deployment, refuse any other, and are tested with two deployments on one database | None |
| S-12 | Rust, TypeScript and Python SDKs, shared vectors, and an example in all three templates | None |
| S-13 | One organization, then two, with the inherited values listed first. The installed test creates the second organization with the operator command and compares its preview with the Shell's. It passed in hosted CI on 2026-12-29 ([#306](https://github.com/fuzzypeanut/fuzzypeanut/pull/306), `clean-install`) with the page setup of Documents, whose pinned release declares a server setting | None |
| S-14 | Inherited values without other organizations, including the raw response. Calendar, Contacts, Files, Mail and the Office editors supply the inherited values | None |
| S-15 | Shared vectors, both refusals, the confirmation and the notice. Files and Mail apply them in their transactions | None |

### Applications

| Application | PRD | Declares settings on main | Pinned release that declares them |
| --- | --- | --- | --- |
| Calendar | [0070](https://github.com/fuzzypeanut/calendar/blob/main/prds/Done/0070-calendar-settings-levels.md), done | Yes | 1.0.0-dev.27 |
| Documents | [0071](https://github.com/fuzzypeanut/documents/blob/main/prds/Done/0071-documents-settings.md), done | Yes | 1.0.0-dev.26 |
| Spreadsheets | [0071](https://github.com/fuzzypeanut/spreadsheets/blob/main/prds/Done/0071-spreadsheets-settings.md), done | Yes | 1.0.0-dev.22 |
| Presentations | [0071](https://github.com/fuzzypeanut/presentations/blob/main/prds/Done/0071-presentations-settings.md), done | Yes | 1.0.0-dev.18 |
| Files | [0068](https://github.com/fuzzypeanut/files/blob/main/prds/Done/0068-files-settings-levels.md), done | Yes | 1.0.0-dev.20 |
| Mail | [0067](https://github.com/fuzzypeanut/mail/blob/main/prds/Done/0067-mail-settings-and-blocked-senders.md), done | Yes | 1.0.0-dev.17 |
| Contacts | [0069](https://github.com/fuzzypeanut/contacts/blob/main/prds/Done/0069-contacts-settings-levels.md), done | Yes | 1.0.0-dev.35 |

The pins are in [compat/suite.json](../../compat/suite.json).

## Implementation increments

- [Settings v1 combining rules and shared SDK vectors](../../contracts/settings/README.md) implement the pure three-level resolution part of S-12 and S-15. Application adoption and S-2 are separate acceptance gates; both are met ([progress](#progress-by-requirement)).

- S-1 declaration validation uses the [manifest schema](../../contracts/plugin-manifest.schema.json), [shared examples](../../contracts/fixtures/settings-declarations.json), structural checks in `contracts/conformance/validate.py` and Registry tests in `settings_declaration_tests`.

- S-3, S-7 and S-12 use [shared override write checks](../../contracts/settings/README.md#checking-an-override-write) for declared scopes, inherited locks and resets. The applications enforce them in their own transactions (S-4 and S-15 [above](#progress-by-requirement)).

- [Personal route schemas](../../contracts/settings/README.md#personal-route-constraints) distinguish a member’s numeric choice from a managed bound and exclude personal locks from snapshots, writes and effective results (S-3, S-7 and S-8).

- The [personal settings refresh](../../contracts/settings/README.md#personal-settings-refresh) updates a clean editor from a separate session and retains the original revision while a member is typing (S-3, S-6, S-7 and S-10). The applications time their own requests and background work in their service tests.

### Personal choices outside current bounds

For S-7 and S-15, a member whose saved number falls outside a tightened range can read the stored choice, effective number and sources of the bounds on the input. The editor keeps the saved choice until the member explicitly changes or clears it. The signed Shell fixture checks the accessible description and the SDK checks new choices against the inherited range.

## Order

1. Settings v1 contract, manifest declaration, SDK rules and permissions.
2. Shell pages and the core settings.
3. Mail, as the first complete use of all three levels and diagnosis.
4. The other applications and the plugin template, in any order.
5. Registry refusal of packages without a declaration (S-2), and removal of application configuration v1.

## Out of scope

- Settings per group or per device.
- An administrator changing a member's personal settings.
- Moving the operator's configuration files, such as provider approval and secrets, into the interface.

### S-9 diagnostic history

| Requirement | Acceptance | Check |
| --- | --- | --- |
| Record a diagnostic disclosure | Before releasing a report the Gateway must obtain a durable Audit receipt identifying the actor, member, organization, application and time. No settings payload enters Audit. | Signed report, scope denial, Audit outage and ledger content checks |
| Member access | The selected workspace's member sees their own retained history in Account, newest first. No target selector or broad audit grant is needed. | Chromium and raw responses for member, administrator, other organization and pagination |

### Scope of override locks (S-3, S-7, S-8)

| Requirement | Acceptance | Verification |
| --- | --- | --- |
| Override lock | Only an explicitly declared level with a lower level can lock an override. An inherited lock remains visible to the last level. | Gateway checks organization and server documents, write requests and diagnostics. Shell checks stored and inherited drafts. |

### Refusal of a missing declaration (S-2)

| Requirement | Acceptance | Verification |
| --- | --- | --- |
| Refuse a new package without a declaration | Every way of admission refuses it with the same code and stores nothing, and accepts an explicit empty array. A package admitted earlier can still be installed, disabled, enabled, upgraded and rolled back. | Signed Registry conformance fixtures; `source_install.py`; complete-suite installation |

### Local integration evidence and release gates

| Requirements | Local evidence | Remaining verification |
| --- | --- | --- |
| S-1, S-2 | The Registry validates declarations and refuses a new package without one. Rust unit test, `components/registry/tests/conformance.py`, `source_install.py` (four ways of admission, and the life cycle of a package admitted earlier), `components/cli/tests` and the source installation in the Shell's browser suite. | None: the seven are installed together in the hosted `clean-install` and `helm` jobs ([S-2](#progress-by-requirement)). |
| S-3 to S-5, S-11 | Gateway unit tests, Authorization service conformance, and Compose and Helm settings policy checks cover route permissions and organization isolation. The first installation administrator receives three separate grants. | None: each application's service suite checks its storage and enforcement ([S-4 and S-5](#progress-by-requirement)). A role name alone confers no access. |
| S-6 to S-9, S-13, S-14 | Signed Shell browser scenarios cover personal and managed settings, lock propagation, workspace changes, diagnostic recording and paginated member history. Audit service conformance checks ledger access. | Confirm the proposed S-9 scope with the owner before release. The inheritance preview reads saved server values. |
| S-10 | Applications own the read path for requests and background work, and time it in their service tests. | None. |
| S-12, S-15 | The SDK qualification job checks shared vectors. Gateway and Shell tests cover inherited limits and locks. | The template examples pass in their own CI. Check them again when the SDKs are released. |

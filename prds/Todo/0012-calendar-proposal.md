# Approved PRD — Native Calendar

The owner approved all four increments on 2026-12-07. Implement and verify them in the Calendar worktree. Use the existing signed Shell, deployment controller and authorization boundaries. Persistent owner-dev integration requires coordinated authorization. Production release remains blocked. [Calendar specification](../../SPECIFICATION.md#114-calendar)

## Product outcome and scope

People can organize appointments, see what is coming, coordinate with others and take their data to another calendar client. The first release provides a usable personal schedule in the existing workspace. Deliver subsequent increments independently and prepare each verified increment for the signed package workflow. Use mature calendar applications as functional and usability benchmarks with an original native interface. Calendar requires Contacts (owner decision 2026-12-12; see the amendment below). It must be independently useful without Mail or AI.

Scope covers day, week, month and agenda views, multiple calendars, timed and all-day events, timezone-aware recurrence and exceptions, sharing, reminders, attendees and responses, free-busy, iCalendar, standards-based invitations and qualified CalDAV. Use shared Svelte controls and OS locale and time formatting as appropriate. Outlook or Google Calendar account connectors, enterprise resource booking, an SMTP server and new shared infrastructure are outside this PRD.

## Dependencies

Amendment 2026-12-13 (owner decision 2026-12-12, [decision register](../../docs/decisions.md#product-architecture-directive-answers-owner-directed-2026-12-12)): Calendar requires Contacts. It replaces "Calendar must be independently useful without Contacts" and "Permit typed addresses when Contacts is unavailable". Calendar's CalDAV route is now resolved from the `caldav` capability it provides ([DAV capability 1.0](../../contracts/capabilities/dav-v1.md)).

- Use the existing signed application lifecycle, canonical Identity, Authorization, Audit, Shell and design system. Use the PRD 0005 controlled-development baseline integrated at `5783f4c` and recorded at `56f547a`.
- Calendar requires Contacts. Its manifest declares `org.example.contacts` as a required dependency, so the Registry refuses to install Calendar without it (`DEPENDENCY_MISSING`), and the installer activates Contacts first.
- Contacts lookup stays an optional capability for attendee suggestions, because a member may have no access to Contacts. Resolve through the declared capability and current book permissions. Typed addresses always work, with or without suggestions. Use the [integrated recipient lookup contract](../../components/contacts-starter/contact-suggestions.openapi.json).
- Local reminders work independently. Use Mail or Notification delivery only through a qualified existing contract. Surface pending and failed delivery states until a real transport is available.
- Reuse the scoped connected-device credential model for CalDAV, with a distinct protocol purpose and selected-calendar grants. Enable support only after interoperability and destinations are qualified.

## Data and contracts

| Boundary | Design and acceptance |
|---|---|
| Storage | Calendar owns an independent PostgreSQL database, runtime and migration identities, and a versioned schema. Scope calendars and event resources to an organization and canonical owner. Preserve event UID, attendees as historical addresses, and modification history independent of Contacts. Store only Calendar data. |
| Time | Persist timed events with timezone identity and sufficient local intent for recurrence. Store all-day ranges as dates with exclusive end dates. Expand recurrence only within a bounded requested interval and preserve exception IDs. Handle timezone gaps, folds, and series edits explicitly. |
| API | Publish versioned bounded range queries and CRUD for calendars and events, revision preconditions, and idempotent writes. Apply the standard error envelope. Provide separate authorized availability, reminder and invitation operations when their corresponding increment lands. |
| Sharing and privacy | Default to private. Verify organization, actor, and resource permission on every read and mutation. Free-busy gives only the authorized availability detail. Revocation affects next reads and sync. Authorize search and notifications before disclosing metadata. |
| Invitations and reminders | Store organizer, attendees, replies and delivery state. Use a durable operation identifier to prevent duplicate sends across retries. Send through approved delivery only with deliberate user action. Offer local reminders without Mail. Keep invite response permission separate from event edit. |
| Interchange | Use a mature iCalendar parser and bounded imports, explicit preview and conflict handling. Preserve UIDs, timezones, recurrence and exceptions for documented supported formats. Use existing HTTPS routing and separately scoped CalDAV credentials. |

## Delivery sequence and acceptance

| Increment | Independently usable workflow | Verification |
|---|---|---|
| 1. Personal scheduling | Open Calendar from the Shell, navigate day, week, month and agenda using a mini-calendar and Today/previous/next toolbar. Create by click or dragging a time range, edit in a quick popover or comprehensive editor, reschedule by dragging, resize to change duration, and delete. Support keyboard equivalents, timed and all-day events, timezone, title, description and location, a full-width responsive workspace and both themes. | Chromium completes each operation and observes the same state after reload and app restart. Verify revision conflicts, unauthorized actor and organization denial, DST transitions in two zones, keyboard and 320 px layouts, and signed deployment. |
| 2. Organize and share | Add calendars, set colors and visibility, search authorized events, share read or edit access, and set busy/free or tentative status. Support daily, weekly, monthly, yearly and custom recurrence with exceptions and edits to one occurrence, following occurrences or the entire series. | Verify range bounds, timezone/database recurrence vectors, series and occurrence edits, calendar and event access, stale revisions and immediate withdrawal. Ensure keyboard and screen-reader semantics remain available alongside pointer interactions. |
| 3. Plan with others | Add required and optional attendees with authorized Contacts autocomplete or manual entry. Check free/busy and use scheduling assistance, configure local reminders, deliver invitations through qualified transport and track RSVPs and explicit delivery failures. | Test private and shared availability, authorized suggestion and revocation, a member without Contacts access, absent Mail, restart and retry behavior, and actual delivery against qualified test infrastructure. Verify response updates and audit records. |
| 4. Interoperate | Import and export iCalendar with preview and conflict management, subscribe read-only to external ICS at approved destinations, and connect an approved CalDAV client with independently scoped credentials and selected-calendar grants. | Test stable UIDs, round trips of all-day, recurrence, exceptions and zones, malformed and oversized input, conflict review, authenticated sync and revocation, and representative actual clients before advertising support. |

## Qualification and traceability

| Source | Required evidence |
|---|---|
| Specification §11.4 | Native scheduling, collaboration, reminders, sharing, recurrence and interoperability through the increments above. |
| Specification §15 B, F and L | Tenant and resource isolation, real invitation delivery and Contacts suggestion permission, plus safe parser, credential and audit behavior. |
| Specification §15 C, D and K | Independently built, signed package; install and lifecycle and safe upgrade; keyboard, accessible forms, error and empty states, responsive layout and dark/light themes. |
| Specification §§12–13 | Compose and Helm qualification, migration and recovery, app-owned backups, representative event range/recurrence workloads and production release checks. |

Record correctness fixtures for spring and fall DST, calendar-day semantics, recurrence exceptions, cross-tenant access, import conflict, absent optional capabilities and live browser usability. Measure range-query and recurrence performance in a representative populated calendar; disclose the workload and timeout bounds. Maintain production release and accessibility qualification separately from private owner-dev increments. [Product interoperability acceptance](../../SPECIFICATION.md#15-mandatory-platform-acceptance-scenarios) · [Foundation release gates](0009-foundation-release-qualification.md)

## Owner amendments and qualification conditions

Use Svelte, strict TypeScript and the shared design system, a Rust backend and an application-owned PostgreSQL database. Lower-level rendering and recurrence libraries require suitable licenses. Use Docker for development and verification and qualify Compose and Helm as peers. Use unique isolated project, network, container and volume names. Keep any shared contract changes independently reviewable. Track [Google Calendar and Outlook migration](0025-calendar-provider-migration.md) and [enterprise resource booking](0027-calendar-resource-booking.md) separately.

| Owner requirement | Acceptance evidence |
|---|---|
| Personal workspace | In Chromium, switch through all four views and date navigation, create via click and drag, move and resize via pointer and keyboard, edit all fields, delete, reload and restart. Exercise at 320 px and desktop in both themes. Verify every visible action. |
| Recurrence and sharing | Verify each supported frequency, single/following/series edits, repeated-hour and missing-hour vectors in two zones, exclusive all-day dates, private defaults, stale revision rejection and next-request grant withdrawal. |
| Collaborative scheduling | Exercise manual attendees with optional providers absent, both attendee roles, privacy-filtered availability, restart-safe reminders, real delivery and rejection, response permission, retry deduplication and audit. |
| Interoperability | Verify preview/commit conflict handling, ICS fidelity, rejected unapproved subscription destinations, and real CalDAV client sync and revocation. |
| Scalability | Record data size, concurrent clients, duration, latency distribution, CPU and memory, timeout and error counts, range and expansion limits, and correctness during concurrent mutations. Record workload results separately from release qualification. |

### Increment 2 owner review

Increment 1 is accepted as the development foundation. Qualify Increment 2 in disposable environments before coordinated owner-dev integration. Production release remains blocked.

| Owner requirement | Increment 2 acceptance evidence |
|---|---|
| Repeat selector | Chromium selects no repeat, daily, every other day, weekly, every two weeks, monthly by date, monthly by ordinal weekday, annually, weekdays and a custom interval with selected weekdays. Verify the exact dates for end-by-date, count and never. |
| Edits and deletes | For each operation verify single, following and entire-series scope, stable recurrence identifiers, retained earlier events, unchanged siblings, stale revisions, replay and restart. Verify spring gaps, autumn folds, month-end, leap-day and iCalendar rule round trips. |
| Calendar organization | Create two named calendars with distinct colors, toggle each independently, and verify authorized search and independent free, busy and tentative state. Verify upgrade from a populated Increment 1 database. |
| Sharing and privacy | With distinct recipients and group membership, verify availability-only, limited, full, editor and manager grants. Verify default, private and explicitly shared event visibility for each level. Show the same event as Busy and by title to differently authorized recipients. Assert hidden fields are absent from range, search and availability payloads. Reuse that authorization boundary for notifications, exports and connected-device access as those operations land. Verify current membership, grant withdrawal, mutation permissions and cross-tenant denial. |
| Workspace corrections | Verify searchable human-readable timezone choices, unwrapped timezone display at 320 px, fold controls only for ambiguous local times, and consistent Save/Cancel placement from both creation modes. |

The integrated Authorization group administration endpoint requires `platform.groups.create`. Calendar needs a separately approved read-only contract that can check a current actor's membership in explicitly named groups in the delegated organization. Keep that platform change separately reviewable and test grant withdrawal without extending route or group administration privileges.

The owner approved a separate read-only Authorization contract for group sharing. Verify the exact application route and organization binding, operator-approved stable group IDs, current subject only, nonmembership, cross-organization denial, missing application admission and withdrawal on the next check. Ship platform changes separately from Calendar group grants.

## Increment 3 owner acceptance

| Workflow | Acceptance evidence |
|---|---|
| Attendees | Persist required and optional recipients. Test manual addresses for a member without Contacts access and authorized suggestions with the installed Contacts contract. Revoking Contacts access clears suggestions and leaves manual entry available. |
| Availability | Show bounded busy intervals and their overlap with working hours. Keep unavailable recipients distinct from free recipients. Verify no title, notes or location appears in scheduling assistance. |
| Reminders | Persist multiple reminders per event, expand the actual occurrence schedule, and verify that private calendars and revoked shares cannot expose reminders. Reloading the browser must preserve reminder settings. |
| Invitations | Verify organizer management, recipient-only RSVP, revisions, cancellation, audit and actual provider status. While delivery is unavailable, explicit status must show that no invitation was sent. |
| Workspace | Verify working hours, current-time scroll and optional indicator in day and week views at desktop and mobile sizes. |
| Qualification | Exercise authenticated Shell and independent storage on isolated Compose and Restricted K3s. Record concurrent workloads and provider present and absent behavior. |

In-app invitations bind an explicitly selected canonical account in the current organization. A typed address is independent of that account selection. Contacts suggestions contain an address and contact identifier, so they do not establish a Calendar account or grant availability access. Scheduling assistance checks the calendars the account is authorized to see. Local reminders appear while the Calendar workspace is open.

Email delivery remains gated on the agreed Mail integration. The provider contract must establish current organization and organizer authorization, an idempotent handoff for each invitation version and recipient, update and cancellation delivery, and authoritative acceptance or failure status. Calendar reports email delivery unavailable until a qualified provider and contract exist. It does not dispatch transport requests or treat a saved in-app invitation as an email delivery receipt.

### Mail interoperability acceptance

| Boundary | Acceptance |
|---|---|
| Signed binding | Pin the exact Mail scheduling 1.0.0 contract. With the provider absent or its entitlement withdrawn, retain Calendar and show unavailable status. |
| Organizer delivery | Select a current Mail sender and submit one durable operation per recipient and event revision. Verify real mailbox receipt, update and cancellation, blind recipients, replay, restart and explicit failed or ambiguous resubmission. |
| RSVP ingestion | Match the event UID, organizer, recipient, recurrence identifier, sequence and timestamp to Calendar's dispatch record. Apply only participation status, label email replies unverified, and commit the cursor with the response. Exercise stale, duplicate and cross-organization claims. |
| Joint qualification | Run real Calendar, Contacts and the committed Mail provider in the same disposable organization on Compose and Restricted K3s. Verify native sessions and a real synthetic mailbox. |

The recipient lookup and Mail scheduling bindings use the browser's current Shell session and each provider's current route authorization. Calendar packages the byte-identical Mail OpenAPI artifact from `0454686`. The controlled Mail provider is `54b93db`, with provider qualification evidence at `813e47e`.

An organizer prepares one immutable Mail request per recipient and revision before sending. Calendar uses a stable event UID, blind per-recipient operations, and an organizer binding that stays fixed for the event. Mail remains authoritative for submission state and retries. The browser relays reply pages, whose contents remain unverified claims. Calendar stores response provenance separately and commits an accepted page and its cursor in one transaction. Email reply import cannot update event data or access.

## Increment 4 owner acceptance

Use the approved `bad90df` baseline. Keep Google and Microsoft migration and
enterprise resource booking in their separate PRDs.

| Requirement | Acceptance evidence |
|---|---|
| ICS interchange | Preview without writes. Commit explicit duplicate choices and reject stale conflicts. Round-trip stable UIDs, individual exceptions, dates with exclusive ends, timezone definitions and attendee roles on a mixed fixture. Reject malformed and oversized input. Compare exports across sharing and privacy levels. |
| Subscriptions | Accept only operator-approved HTTPS destinations. Verify bounded downloads, redirect denial to unapproved targets, configurable refresh, last good snapshot on failure, and client-side and server-side read-only behavior. |
| CalDAV | Verify discovery, collection scoping, bounded reports, ETags, synchronization, conditional writes, private detail redaction and next-request credential revocation on signed Compose and Restricted K3s. Record protocol coverage separately from each actual client and platform tested. |
| Preferences | Save working hours and time-indicator settings in one authenticated browser and verify them in a second browser under the same account. Verify independent account and organization settings, invalid ranges and migration of existing Calendar data. |
| Received invitations | Use a real authorized Mail inbox and verify explicit import, UID-based duplicate handling and Calendar RSVP via the qualified transport. Verify other attendees and organizers cannot be impersonated, and Mail absence leaves manual scheduling available. |
| Reminders | Keep local reminders available. Verify durable background delivery only against an existing qualified shared capability and record any missing dependency. |
| Regressions | Repeat signed Mail and Contacts workflows, audit and tenant withdrawal checks, and bounded populated recurrence workload measurements. |

### Open Calendar qualification and follow-ups

Calendar `1.0.0-dev.10` is integrated for private controlled development.
Further Calendar feature development is frozen following integration.

| Open item | Scope |
|---|---|
| Apple Calendar and DAVx5 | Verify each actual client in its native environment, including discovery, bidirectional sync, recurrence and credential withdrawal. |
| CalDAV protocol qualification | Complete the mandatory interoperability scenarios and record coverage by operation and client. The current Thunderbird result covers one actual client and a defined set of operations. |
| Shared-calendar CalDAV writes | Implemented for Calendar `1.0.0-dev.14` and verified by the service suite on CI (see [the slice](#shared-calendar-caldav-writes-slice)). Signing the release, owner-dev rollout, and signed Compose and Restricted K3s qualification remain open. |
| Durable reminders | Use a future qualified shared notification capability. Calendar currently supports local reminders while its workspace is open. |
| Google and Microsoft migration | [Separate provider migration PRD](0025-calendar-provider-migration.md). |
| Enterprise resource booking | [Separate resource booking PRD](0027-calendar-resource-booking.md). |
| Production release | Complete production, recovery, accessibility, security and interoperability qualification before release. |

### Shared-calendar CalDAV writes slice

The owner approved this slice during the feature freeze. It ships as a new
signed Calendar development release. CalDAV writes follow the browser rules
for shared calendars.

| # | Acceptance criterion | Implementation | Verification (`run-service.sh` fixture) |
|---|---|---|---|
| 1 | An Editor and a Manager can each create with `If-None-Match: *` and get 201. The event is stored under the calendar owner in the shared calendar, and the owner sees it in range reads. | `dav.rs` `write`; owner parameter of `store_event` and `matching` | `caldav-shared` |
| 2 | With the ETag the editor read, update returns 204 and delete returns 204. A stale ETag returns 412. | `dav.rs` `write` ETag under the editor's projection | `caldav-shared` |
| 3 | Availability, Limited, Full, ungranted and cross-organization actors get 403 or 404 on PUT and DELETE, and the stored event is unchanged. | `dav.rs` `write` requires Editor | `caldav-shared` |
| 4 | Revoking a direct grant or withdrawing group membership denies the next write. | Access re-read with the calendar row lock on every write | `caldav-shared`, `caldav-group-write`, `caldav-group-withdrawn` |
| 5 | A non-owner gets 412 and no change when the event or any exception has attendees or reminders, when the body adds attendees, or when the event or an exception is private to them. | `dav.rs` non-owner guards | `caldav-shared` |
| 6 | A non-owner cannot create an event with non-default visibility. A non-owner update keeps the stored visibility. | `dav.rs` non-owner guards | `caldav-shared` |
| 7 | Each editor create, update and delete records the editor as actor, and platform Audit receives the editor as `actorId`. | `calendar_event_changes.owner_id` stays the actor | Audit SQL check in `run-service.sh` |
| 8 | Two concurrent PUTs with the same ETag, by the owner and an editor, give exactly one 204 and one 412. | Calendar row lock and owner-keyed advisory lock | `caldav-shared` |
| 9 | `current-user-privilege-set` includes `write` for Owner, Manager and Editor only, and never for subscription calendars. | `dav.rs` `writable` | `caldav-shared`, `subscriptions` |
| 10 | Owner CalDAV, browser sharing, group sharing and iCalendar import still pass. | Owner path unchanged; import passes the actor as owner | `caldav`, `increment-two`, `group-sharing`, `interchange` |
| 11 | The Calendar manifest version is bumped and STATUS.md records the release and CI evidence. | `manifest.template.json`, STATUS.md | Manifest diff, CI run |

Verification: `bash tools/distribution/qualify-ci.sh service calendar` passed on
GitHub CI ([run](https://github.com/fuzzypeanut/fuzzypeanut/actions/runs/48507516997/job/149017066166)), including the interchange, subscription and CalDAV
modes. Release gates still open: signing `1.0.0-dev.14`, owner-dev rollout,
signed Compose and Restricted K3s qualification of shared CalDAV writes, and
actual-client coverage (Apple Calendar, DAVx5).

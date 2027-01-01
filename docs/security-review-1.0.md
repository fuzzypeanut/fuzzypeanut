# Security reviews before 1.0.0

**AI agents made these reviews. No person has done a security review.** The agent that reviewed an application had not written it. The agents read the code and ran small checks of single functions. These are not penetration tests, and they do not replace a review by a person. The owner decided on 2026-12-30 that 1.0.0 may be released for private networks without one. A person must review FuzzyPeanut before anybody runs it on the public internet ([gate G-6](../prds/Todo/0061-foundation-release-qualification.md#security-and-operation-of-contacts-calendar-and-files-g-6)).

All reviews are from 2026-12-29. None found a way for a member to read or change data of another member or organization without the right to it. One finding concerned content that people with a share could still see in earlier versions; it is repaired. The other findings concern availability, limits, the removal of data, records of what happened, and second lines of defence.

This page names the protection that was missing or still is. It does not say how a gap could be used. To report a problem, see [SECURITY.md](../SECURITY.md).

## What was reviewed

| Application | Reviewed commit | Not covered |
| --- | --- | --- |
| Contacts | `b871be6` | A running service, scans of dependencies. Five parts of the web interface were read in part or only searched |
| Calendar | `be5a15e` | A running service, a browser, a live database, Mail's side of scheduling, a restore. Three parts of the web interface were read in part |
| Files | `2aeb720` | A running installation, load, a real browser, real external storage, known vulnerabilities in dependencies. The main page, the pages for administration, external storage, sharing, settings and versions, and the folder picker were only searched. The API description, the tests and the release tools were not read |
| Documents, Spreadsheets, Presentations | `c65a108`, `5a5f7a7`, `989a276` | Running services, load, a browser, dependencies, images, signing, backups. The web code was read in part, the converters for Office files only at their outer limits |
| Mail | `bf9b90c` | The parts for hosting mail, which is switched off in 1.0.0. A running installation, load, a real browser, a hostile mail server, known vulnerabilities in dependencies. Most web pages, the API description and the tests |

The platform services were read only where an application depends on them. Known vulnerabilities in the images are checked separately: in the project's own images by the scan of every release, and in the [images of other projects](infrastructure-findings.md) weekly and when a pin changes.

## State of the findings

The state is that of the commits pinned for 1.0.0 on 2026-12-31: Contacts `36cc937`, Calendar `ce3a824`, Files `d337bdf`, Documents `a167324`, Spreadsheets `ab2e33d`, Presentations `53536bc` and Mail `f98c387`. For this page an AI agent compared each finding with the changes and the code at the commits pinned on 2026-12-29. Mail, Calendar, Documents, Spreadsheets and Presentations changed again after that. An AI agent also read these last changes, in the services and in the web code, and compared them with the findings. None of them changes a state below. That is not a second review of the whole application.

### Important findings

| Application | Missing protection | State |
| --- | --- | --- |
| Contacts | The removal of an organization's data did not cover every table | Repaired. A test fails when a table is missing |
| Contacts | Answers to connected devices were not limited to the memory of the service | Repaired |
| Calendar | Shared calendars could make another member's own view unavailable | Repaired. A calendar that is too large is left out and named, and a member can hide shared calendars |
| Calendar | No limit on what one member stores | Repaired for calendars, events and reservations. The journal of changes and old reservations still grow |
| Files | Answers to connected devices were not limited to the memory of the service | Repaired |
| Files | Folder downloads were not limited while they were prepared | Repaired |
| Documents, Spreadsheets, Presentations | Large requests and answers were not limited to the memory of the service | Repaired. Large saves in all three at the same time were not measured |
| Documents, Spreadsheets, Presentations | Earlier versions grew without a limit, and nothing removed an organization's data | Repaired: limits for the history, 10 GiB for each member, and a removal for an organization. **Open:** the content of a deleted document stays until its organization is removed |
| Spreadsheets, Presentations | Members who may only read or comment could open earlier versions | Repaired. Only the owner and editors can |
| Mail | One unusual message could stop the synchronization of a mailbox | Repaired |
| Mail | Cleaning HTML mail had no limit on its work | Repaired |
| Mail | Reading messages had no common memory limit | Repaired |
| Mail | What a mail server sends was not limited | Repaired |
| Mail | One member or one slow server could hold up background work for others | Repaired |
| Mail | No limit on what one member stores | Repaired for drafts, messages to be sent and downloaded mail. The numbers are provisional until the owner confirms them |
| Mail | Nothing removed an organization's data | Repaired |

### Smaller findings: repaired

- **Calendar:** damaged time zone rules in a file are refused. Background work starts again after an internal fault. Many shared groups no longer make the view fail. New calendars and changed working hours reach Audit, one refused record does not delay the others, and the service can no longer alter a recorded change. The README now says who can write to shared calendars.
- **Files:** transfers that wait for slow clients are counted. A damaged checksum is refused. Folders have at most 250 levels. Unused reservations of space are released. Slow storage can hold at most half of the database connections. New names cannot contain characters that reorder text. Previews have a limit on pixels. Text from a request is escaped in the answer. The service cannot change the list of applied migrations. The [installation guide](../INSTALL.md) says that external storage needs its own bucket or prefix.
- **Documents, Spreadsheets, Presentations:** many shared groups no longer make the lists fail. The editors' own requests no longer hold a lock while they ask Authorization. One refused audit record does not hold back the others. In Documents, the service has only the rights on its tables that it uses. In Spreadsheets, abandoned uploads are removed after a day, and the history is limited. In Presentations, slides and the list of slides are checked before they are saved, and the service cannot change stored parts.
- **Mail:** saving a draft and sending use one database connection. The search for Sent copies and the loading of remote images are shared between members.

### Smaller findings: open

None of these is planned for 1.0.0. The reviews rated them small, which means that they can follow later, or only remarked on them.

| Application | What is missing |
| --- | --- |
| Contacts | Control characters in original cards are kept, which a strict client may refuse to read |
| Contacts | A limit on the number of contacts, and an end for old journal entries |
| Contacts | A share for each member of the 500 address books of an organization, and lists that work with more than 128 different groups |
| Contacts, Calendar, Presentations, Mail | The service's database role can change the list of applied migrations. It cannot change the schema |
| Contacts | On Compose, only the application itself limits the destinations of imports. On Kubernetes the network does too |
| Contacts | A sign-in dialog of the Shell for new device passwords. Today the application's own page asks for the password |
| Contacts | A choice of read-only access for a connected device. A device always has the member's own role in each address book that the member selects for it |
| Contacts, Calendar, Files | Device passwords do not expire, and the list does not show when one was last used. They can be revoked |
| Contacts | Contacts reads a request before it asks for the permission. The Gateway asks first |
| Calendar | Addresses of subscriptions, which can contain a secret, are stored as entered and are in backups. They are not shown again and not logged |
| Calendar | While one shared calendar is read or changed, a database connection waits for Authorization. The general view no longer does this |
| Calendar | A limit on how much time one member can reserve of a resource, and a way for its manager to cancel a reservation. This is a [question for the owner](https://github.com/fuzzypeanut/calendar/blob/main/prds/Done/0057-calendar-resource-booking.md) |
| Files | A limit on the number of folders, links and empty files |
| Files, Mail, Documents, Spreadsheets, Presentations | Refused requests are not in the audit record. For Spreadsheets and Presentations no such record was found, but not every request was searched |
| Files, Mail | Some audit records are written after the change, so that an interruption can lose them |
| Spreadsheets, Presentations | The audit record of a share does not name the recipient or the role, and reading an earlier version is not recorded. Documents records both |
| Documents, Spreadsheets, Presentations | Changes of settings are recorded in the application only, not in the platform's Audit. The two places for Office conversions are not shared between members, and an Office transfer can still hold a database connection while it waits for Authorization |
| Mail, Documents, Spreadsheets, Presentations | An end for old audit records in Mail, and for the editors' journals of changes and settings |
| Mail | A limit on connection tests, and a record of them |
| Mail | A share for each member of the places for sending, and a limit on messages for each day |
| Mail | A share for each member of the 32 groups with which an organization can share mailboxes |
| Mail | A limit on the pixels of images in a message, and a sign for characters that reorder text in names and subjects |
| Mail | Records of sharing do not name the recipient, and what a delegate does in a mailbox is not recorded |
| Mail | A test that holds the container around HTML mail in place. The container itself is there |
| Mail | A check that the address of an account belongs to its user. Only the mail server decides whether it accepts the sender |
| Files, Mail, Documents, Spreadsheets, Presentations | A function for the data of a person who leaves the organization |
| Contacts | Separate permissions for sharing, export and import. One permission covers them all, and exports are not recorded |
| Files | A member can delete an item from the trash for good, although an administrator set a minimum time. That time limits only the automatic cleanup. Whether this is intended is for the owner to decide |

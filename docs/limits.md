# Limits

For administrators: how much FuzzyPeanut holds, what a member sees at each limit, and what you can change.

These are the limits of 1.0.0. The commits are in [the evidence file](releases/1.0.0-notes-evidence.md#limits).

A limit refuses only what goes beyond it. Data that is already stored stays, and can be read and deleted.

## What you can change

| Limit | Default | Where |
| --- | --- | --- |
| Storage of one member in Files | 10 GiB | Files, **Storage administration**: for one member. Files settings: for the organization, and a maximum for the server |
| Storage of one external folder | You set it when you create the folder | Files, **Storage administration** |
| Days in the trash of Files | 30 | Files settings. Members choose 1 to 365 days within your limits |
| Versions kept of a file | 25 | Files settings. Members choose 1 to 100 within your limits |
| Days that Mail keeps downloaded content | The member chooses | Mail settings: a maximum of 7 to 3,650 days for the server or the organization. The messages stay on the mail server |
| Storage of one member in Documents, in Spreadsheets and in Presentations | 10 GiB in each | Server administrators, in the settings of each application: "Document space of each member", "Workbook space of each member", "Presentation space of each member" |
| Length of the pause for a backup | 60 seconds | `FP_BACKUP_PAUSE_LIMIT` |

All other limits on this page are fixed.

## Files

| Limit | Value | What a member sees |
| --- | --- | --- |
| Storage | See above. Earlier versions and trash count | "There is not enough storage space left." |
| One file | 1 TiB, and never more than the free storage | "This file is larger than Files allows." |
| Unfinished uploads of one member | 64 | "Finish or cancel some uploads first." |
| Folder download as ZIP | 10,000 items, 2 GB and 4 MB of names | "Folder downloads are limited to 10,000 items, 2 GB and 4 MB of names. Download smaller folders." |
| Preview of a picture | 100 million pixels, and 50 million for the small picture in a list | "This picture is too large to show." The file can be downloaded |
| Folder downloads of one member at once | 3 | "Wait for your other folder downloads to finish." |
| Parts in transfer at once | 4 for one member, 16 for all | Nothing: the transfer waits for its turn |
| Items copied at once | 2,000 | "Copy at most 2,000 items at a time." |
| People and groups for one item | 100 together | "This item has reached its sharing limit." |
| Different groups that an organization uses for sharing in Files | 32 | The same message |
| External folders of an organization | 100 | Administrators see "This organization has reached its external folder limit." |

A lower storage limit deletes nothing. It stops new uploads until there is room.

## Calendar

| Limit | Value | What a member sees |
| --- | --- | --- |
| Events | 10,000 in one calendar, 20,000 for one member | "There is no room for more events. A calendar holds 10,000 and a member 20,000. Delete events that are no longer needed." |
| Changed or cancelled occurrences of repeating events | 20,000 in one calendar, 40,000 for one member | "There is no room for more changed occurrences. A calendar holds 20,000 and a member 40,000. Delete series that are no longer needed." |
| Upcoming reservations of one member | 500 | "You have 500 upcoming reservations. Cancel one that you no longer need." |
| Additional calendars of one member | 100 | "An account can have up to 100 additional calendars." |
| Rooms and equipment | 500 in an organization | Administrators see "The resource directory is full." |
| Sharing one calendar | 100 people and 32 groups | "This calendar has 100 grants." or "This calendar has 32 group grants." |
| One ICS file to import | 240 KiB and 500 entries, 100 parameters on one line, and one line or parameter for every 12 bytes | The import is refused as a whole |
| One exported file | 2 MiB, 2,000 events and 4,000 changed occurrences | The page downloads a larger calendar as several files |
| Expensive answers at once | A few for all members | "Calendar is busy. Try again in a few seconds." |

- Events count for the owner of the calendar, whoever adds them.
- A phone shows a message of its own when a calendar is full.
- If shared calendars are too large for one view, Calendar leaves some out and names them. A shorter date range shows them again.

## Contacts

| Limit | Value | What a member sees |
| --- | --- | --- |
| Contacts | **No limit yet** | |
| Address books of an organization | 500 | The new address book is refused |
| Sharing one address book | 100 people and 32 groups | "This address book has reached its sharing limit." |
| One file to import | 100 contacts and 512 KB | "Choose a file under 512 KB with up to 100 contacts." |
| Pictures of one contact | 4 | When two contacts are merged: "Keep at most four photographs across the two contacts before merging." |
| Groups or labels of one contact | 20 of each | The change is refused |
| Different properties in one request of a device (CardDAV) | 64 | The device's request is refused |
| Large answers to devices at once | 2 for all members, 1 for each | The device waits, and may have to try again later |
| Requests of devices that wait for such an answer | 16 for all members, 4 for each | The device must try again later |

## Mail

| Limit | Value | What a member sees |
| --- | --- | --- |
| Mail accounts of one member | 20 | The new account is refused |
| One attachment | 20 MB | "*Name* is too large. Attachments are limited to 20 MB each and 25 MB per message." |
| All attachments of a message | 25 MB in at most 100 attachments | The same message, or "A message can have at most 100 attachments." |
| Drafts of one member | 1,000 | "You have 1,000 drafts. Delete some of them first." |
| Messages of one member that wait or could not be sent | 2,000 | "2,000 of your messages wait to be sent or could not be sent. Cancel some that wait, or send failed ones again." |
| Copy of a message that could not be sent, for sending it again | Deleted 90 days after its last change | Nothing. The draft of the message stays |
| Attachments of drafts, and the content of those messages, for one member | 4 GiB together | "Your drafts, waiting messages and messages that could not be sent take all the space they may have. Delete drafts, cancel messages that wait, or send failed ones again." |
| Downloaded mail of one member | The newest 5 GiB | Nothing: Mail gets an older message from the mail server when it is opened |
| A received message | 50 MiB | "This is larger than Mail allows." |
| Headers of a received message | 512 KiB, 2,000 fields and 10,000 addresses or similar entries, for the message and for each part. All parts together: 8 times as much | "This message can't be shown, because its header is too large. You can download it as a file, move it or delete it." |
| Parts of a received message | The first 400 are read, and at most 200 attachments listed | Nothing: what comes after them is not listed |
| HTML of a received message | 2 MiB, 50,000 elements and 256 levels, and some smaller limits | What is longer than 2 MiB is cut off. Above the other limits, the message appears as plain text |
| Messages sent at once | 1 for each account, 4 for each mail server, 8 for all | Nothing: the others wait in the outbox |
| Messages above about 4 MiB opened at once | 1 for one member | The message takes longer to open. After 25 seconds without room: "Mail is temporarily unavailable." |
| Recipients of one message | 300 | "Send to at most 300 recipients." |
| Senders that administrators block | 10,000 in the list of the server, and in that of each organization | Administrators cannot save a longer list |

Mail 1.0 connects to existing mail servers, and those have limits of their own. Hosting mail for your own domain is not part of 1.0 and is planned next.

## Documents

| Limit | Value | What a member sees |
| --- | --- | --- |
| All documents of one member | 10 GiB, without their history. Deleted ones count | "The space for your documents is full, so no new one can be stored. Deleting documents does not free space. An administrator can raise the limit." |
| Automatic history of all documents of one owner | 20 GiB together, see [below](#history-in-the-editors) | Nothing: the oldest versions give way |
| One document | 24 MiB, of it 15 MiB of pictures | "This document is too large or too complex." |
| One Word (DOCX) or OpenDocument (ODT) file to import | 16 MiB, and 48 MiB when it is unpacked. Only PNG and JPEG pictures are read, at most 128, with 160 million pixels together. One picture file in it can have 12 MiB | "DOCX packages must be 16 MiB or smaller.", for ODT the same with its name, or another message that names the reason. Nothing is stored |
| What one import stores | About 4 MB of text and pictures together. Documents therefore gives large pictures fewer pixels. Their size on the page stays. One photo of 12 million pixels keeps about 1200x900 pixels. Ten in one file keep about 360x270 each and look soft. Keep the original file, or put many photos into several documents | "The pictures in this file were made much smaller to fit and may look blurred. Keep the original file." If it still does not fit: "This file has too much text or too many pictures. About 4 MB can be imported at a time, so divide the file and import its parts." |
| One picture | 51 million pixels, and 10,000 pixels on each side. A file that a member inserts can have 15 MB | "Use PNG, JPEG, WebP, GIF or AVIF with at most 51 million pixels and 10,000 pixels on each side." |
| Comments in one document | 100 discussions | "This document has reached its comment limit." |
| Sharing one document | 100 people and 32 groups | "This document has reached its sharing limit." |

## Spreadsheets

| Limit | Value | What a member sees |
| --- | --- | --- |
| All workbooks of one member | 10 GiB, without their history. Deleted ones count | "The space for your workbooks is full, so no new one can be stored. Deleting workbooks does not free space. An administrator can raise the limit." |
| Automatic history of all workbooks of one owner | 20 GiB together, see [below](#history-in-the-editors) | Nothing: the oldest versions give way |
| One sheet | 1,048,576 rows and 16,384 columns | |
| One file to import | 12 MiB, and an Excel file 48 MiB when it is unpacked. Pictures in an Excel file count, although the import leaves them out | "The import exceeds the 12 MiB file limit." or "Expanded XLSX exceeds the workbook import limit." Nothing is stored. If the pictures make the file too large, remove them in the other program and import it again |
| One worksheet in an Excel file to import | 250,000 rows | "A worksheet has more than 250,000 rows or 16,384 columns. The file was not imported." |
| One workbook | 24 MiB and 450,000 cells. With 400,000 cells and five members typing at once, a change reached the others after 4.7 seconds (median) and 16.7 seconds (95th percentile), measured on one development host | "A workbook can have at most 450,000 cells with content or formatting." or "This workbook exceeds the current storage limit." |
| One cell | 32,768 bytes of text, or a formula of 4,096 bytes. Letters with accents and other scripts take two or more bytes each | "A cell can have at most 32,768 bytes", with the size of the text |
| Sheets in one workbook | 64 | "A workbook can have at most 64 sheets." |
| Cells with formats or other details in one workbook | A limit on the memory that storing them takes: 450,000 cells with two format settings each fit, with three or more each they do not | "This workbook has too many cells with formats or other details to be stored. Remove some, or divide it into several workbooks." An earlier workbook above the limit can be opened, exported and made smaller, but not duplicated. An earlier version above the limit cannot be restored |
| One change, for example a large paste | 2 MiB or 50,000 cells | "This edit is too large to save as one operation." |
| Unfinished imports of one member | 2 | "Finish or cancel an existing workbook import." |
| Comments | 40 discussions on one sheet, 16 replies in each | "This discussion has reached its current comment limit." |
| Sharing one workbook | 100 people and 16 groups | "This workbook has reached its sharing limit." |

## Presentations

| Limit | Value | What a member sees |
| --- | --- | --- |
| All presentations of one member | 10 GiB, without their history. Deleted ones count | "The space for your presentations is full, so no new one can be stored. Deleting presentations does not free space. An administrator can raise the limit." |
| Automatic history of all presentations of one owner | 20 GiB together, see [below](#history-in-the-editors) | Nothing: the oldest versions give way |
| One file to import | 32 MiB with its pictures, and 96 MiB when it is unpacked. An exported file has no such limit, so a presentation with many photos can become a file that Presentations cannot import again | "This presentation file exceeds 32 MiB." or "The Office package is invalid or exceeds the import limits." Nothing is stored |
| One slide | 2.6 MB of text and objects, without its pictures | "A slide can have at most 2.6 MB of text and objects. Pictures do not count." |
| Slides in one presentation | 1,000 | "A presentation can have at most 1000 slides." |
| One picture | 16 MiB | "Use a PNG, JPEG, GIF, WebP or BMP image up to 16 MiB." |
| Comments on one slide | 200, with replies | The comment is refused |
| Sharing one presentation | 100 people and 16 groups | "This presentation has reached its sharing limit." |

## History in the editors

The same rules hold in Documents, Spreadsheets and Presentations. Every change is saved at once. The history keeps a version

- every five minutes at most, every hour from 64 MiB of such versions, and every day from 256 MiB,
- of another member's work, before somebody else replaces it,
- before a large change, such as a restore. These versions stay 30 days.

Each of the three kinds has a share for each item: up to 1 GiB, less when the history of all items of the owner comes near 20 GiB, but always at least 64 MiB. When a share is full, its oldest version gives way. Sizes count after compression.

**Deleting an item makes no room**, because its content stays. A server administrator can raise the limit.

## Copies from the editors to Files and Mail

A copy of a document, workbook or presentation that a member attaches to a message has at most 8 MiB.

## Processors for the editors

Give the installation at least **4 processors** for itself when up to 18 people have documents, workbooks and presentations open at the same moment. In the test 17 of them edited, each about every 2 to 3 seconds, and one only watched. All three editors were in use at the same time. A processor here is a logical one, as the operating system counts them. This was measured on 30 December 2026 with slightly older versions of the platform and of the three editors than those in 1.0.0. The versions in 1.0.0 were not measured in this way.

| Processors for the servers | People at once in the three editors | Result |
| --- | --- | --- |
| 4 | 18: 17 editing, one watching | Worked in all three runs with Docker Compose and in all three on Kubernetes. A change reached the others after 1.3 to 3.5 seconds (median), and after 42 seconds at most. The servers used nearly all of the 4 processors, so there is no reserve, and other work on the machine needs more |
| 2 | 7: 6 editing, one watching | Worked in one run, with Docker Compose |
| 2 | 18: 17 editing, one watching | Did not work in one run, with Docker Compose: pages loaded again and again, and people could hardly edit |

When there are too few processors, pages load again and again, and the latest edits may not be saved on the server. In the run that failed, six edits were not. They could still be recovered from the local draft in the browser or from a draft file that the member had downloaded, but a person would have had to restore them or enter them again.

On an overloaded server, changes in Presentations can take about a minute to reach the other members, also those made while disconnected.

More than 4 processors do not mean that more people can edit. Each of the three applications has a fixed limit of 0.25 processor, and Documents already worked close to it in this test.

Other numbers of people or processors were not measured, nor Mail and Calendar under the same load.

## Memory of the database

One PostgreSQL serves the platform and all applications, with at most 2560 MiB. This is a limit, not a reservation. Documents, Spreadsheets and Presentations each let it build one large content at a time. Storing the largest workbook can take about 1,170 MiB there. If PostgreSQL runs out of memory, all applications stop until it has recovered.

The limit is meant for one instance of each application, and the installer runs no more. A second instance of Spreadsheets alone could need about 1,170 MiB more. See [Kubernetes and Helm](../INSTALL.md#14-kubernetes-and-helm).

## Sign-in

An address can fail 60 times in a minute, and an account 8 times. After that, people wait a minute. See [Clients that share one address](../INSTALL.md#clients-that-share-one-address).

## What still grows without a limit

These records are small, but nothing removes them by itself:

- Calendar's journal of changes, about 640 bytes for each change, and its reservations with their cancellations, about 360 bytes each. A busy member adds about 1.6 MB in a year.
- Mail's list of messages, without their content, and its audit records.
- The platform's audit log. Old records can be removed only with a [separate procedure](../components/audit/README.md#signed-pruning-and-archive-procedure).

Watch the free disk space of the machine.

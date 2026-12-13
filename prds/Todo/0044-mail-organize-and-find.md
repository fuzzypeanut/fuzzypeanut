# PRD 0044 — Mail increment 2: organize and find

Status: **Implemented; verification incomplete.** Increment 2 of the [Mail PRD](../Done/0011-mail-proposal.md), which holds the shared context, data and transport boundaries, security obligations and verification rules. Evidence: [Mail verification](../../components/mail/VERIFICATION.md#increment-2--organize-and-find).

## Increment 2 — Organize and find

| ID | Measurable acceptance criterion |
|---|---|
| M2-01 | Multiple accounts per actor; unified Inbox and per-account views. |
| M2-02 | Threaded conversation view grouping by References/In-Reply-To/Message-ID within an account. |
| M2-03 | Full-text search of authorized headers and cached bodies with filters for sender, recipient, date range, attachment and folder, scoped to the actor's accounts. |
| M2-04 | Read/unread and starred states round-trip to the server as IMAP flags. |
| M2-05 | Move, archive, trash and permanent delete (with confirmation) round-trip to the server. |
| M2-06 | Folder create, rename and delete. |
| M2-07 | Labels as IMAP keywords where the server permits custom keywords; hidden otherwise. |
| M2-08 | Bulk selection with keyboard and pointer; bulk read/unread, star, move, archive, trash and delete. |
| M2-09 | Virtualized message list renders only visible rows; measured scroll responsiveness on a ≥10,000-message folder. |
| M2-10 | Reconnect without duplicates, UIDVALIDITY reset and background permission withdrawal verified; published query, sync and render timings for a representative populated mailbox and concurrent users. |

## Remaining work

- M2-01: record a browser scenario with several accounts (unified Inbox and per-account views).
- M2-07: verify keyword labels against an IMAP server that advertises `\*` in PERMANENTFLAGS (GreenMail does not).
- M2-09: measure browser frame timing while scrolling a folder of at least 10,000 messages.
- M2-10: measure load across many separate accounts, not only concurrent clients of one.

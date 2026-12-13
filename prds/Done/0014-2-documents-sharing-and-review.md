# PRD 0014-2 — Documents increment 2: sharing and review

Status: **Done.** Increment 2 of the [Documents PRD](0014-documents-native.md), which holds the shared context. Qualified on Compose and, with Increment 3, through Helm on Restricted K3s, then integrated for private controlled development ([verification](../../docs/verification-documents.md#increment-2-library-and-review)).

## Increment 2 owner review amendments

| Requirement | Acceptance evidence required |
|---|---|
| Library and navigation | Enter the application without inserting a database row. Use recent and personal views, server-side search, sorting and pagination, switch list/grid views, and create, open, rename, duplicate or delete explicitly. Open the same document from its direct URL and return to the library without losing edits. |
| Sharing | Discover explicitly shared documents in Shared with me. Test viewer, commenter and editor enforcement, canonical recipient and organization scoping, and revocation against the live authorities. Group grants depend on an approved Authorization contract for current group membership checks. |
| Review | Create anchored threads, reply, resolve, reopen and retain comments across restart. History remains durable and restoration creates a new revision under current permissions. |
| Stars | Star and unstar accessible documents privately. Verify removal from discovery after access withdrawal. |
| Integration boundaries | *Superseded (see [amendment](0014-documents-native.md#amendment-2026-12-13-documents-requires-files)):* ~~Run the library and editor with Files absent.~~ Keep library interaction and native routing separate from editor internals for future adoption by Spreadsheets and Presentations. Qualify the signed build in isolation before coordinated owner-dev integration. |

Increment 2 implementation and qualification are recorded in the [Documents verification report](../../docs/verification-documents.md#increment-2-library-and-review). Group sharing remains conditional on the approved app-scoped current-membership contract.

# PRD 0015-2 — Spreadsheets increment 2: sharing and review

Status: **Done.** Increment 2 of the [Spreadsheets PRD](0015-spreadsheets-native.md), which holds the shared context. The owner approved Increments 2 and 3 together, accepted their qualification at `4be4954`, and they were integrated at `1e00e27` ([evidence](../../docs/verification-spreadsheets.md#increments-2-and-3-qualification)).

## Acceptance

| Gate | Acceptance | Verification |
| --- | --- | --- |
| S7 Sharing and discovery | Individual and existing Authorization group grants enforce owner, viewer, commenter and editor access. Shared with me, Recent and Starred filter records before returning metadata. Withdrawal changes all subsequent checks. | Two tenants and multiple authenticated sessions exercise visible lists, direct links, mutation denials and withdrawal. |
| S8 Review | Persist cell and range threads, replies and resolution. Restoring history creates a new attributed revision. | Open, comment, reply, resolve and restore from browser sessions, including persistence after restart. |

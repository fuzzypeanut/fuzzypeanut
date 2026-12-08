# Recipient discovery implementation checkpoint

Worktree baseline for this round is 3099f50. The private Identity name projection is an independently testable service change. The shared picker is a component and has not replaced the existing grant dialogs. The Authorization broker, directory visibility configuration, verified public contact fields, group discovery and grant-write eligibility recheck remain required before application adoption.

| Check | Result |
| --- | --- |
| Identity pinned Rust container, `cargo test --locked` | Passed the canonical ID batch bounds and uniqueness test |
| Pinned PostgreSQL with the Identity runtime role and exact projection SQL | Enabled name returned. Disabled name omitted. Expired and reused proof inserts returned no rows |
| Shell, `npm run check && npm run build` | Passed. Existing authenticator canvas warning |
| Recipient picker, Chromium with a temporary synthetic component fixture | Passed 1440 px light and 390 px dark. Tested duplicate names, stale responses, pagination, Enter selection, return focus, failure and empty states |
| Spreadsheets, `npm run check && npm test && npm run build:native` | Passed, 313 tests |
| Presentations, `npm run check && npm test && npm run build:native` | Passed, 41 tests and one skipped by the existing suite |

The PostgreSQL run tested the query and database role, while the Rust test compiled the complete Identity service. Verified workload-proof HTTP requests, Authorization and application integration, signed authenticated library browser checks and authorization end-to-end tests remain open. Existing mobile Shell evidence is in [the authenticated assessment](authenticated/README.md).

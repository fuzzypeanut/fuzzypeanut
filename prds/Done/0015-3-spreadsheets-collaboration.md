# PRD 0015-3 — Spreadsheets increment 3: incremental durability and collaboration

Status: **Done.** Increment 3 of the [Spreadsheets PRD](0015-spreadsheets-native.md), which holds the shared context. The owner approved Increments 2 and 3 together, accepted their qualification at `4be4954`, and they were integrated at `1e00e27` ([evidence](../../docs/verification-spreadsheets.md#increments-2-and-3-qualification)). Sustained collaboration with representative large workbooks is release qualification and is in [PRD 0061](../Todo/0061-foundation-release-qualification.md); larger atomic editing batches continue in [PRD 0050](../Todo/0050-spreadsheets-office-fidelity.md).

## Acceptance

| Gate | Acceptance | Verification |
| --- | --- | --- |
| S9 Incremental durability | Bounded revision-aware cell, range, format and worksheet operations have stable identifiers, snapshots and safe compaction. Resumable loading/import supports workbooks above 4 MiB through the existing Gateway. | Check request bytes, replay, restart, conflict recovery and import interruption. Confirm previously saved workbooks open and retain formulas. |
| S10 Collaboration | Live selections, concurrent edits, deterministic recalculation, explicit overlap/structural conflicts, reconnect, per-user undo/redo and account/organization-isolated draft recovery. | Verify with multiple authenticated browsers on isolated Compose and Restricted K3s. Measure sustained latency, calculation, memory and large-workbook loading. |
| S11 Visual and release | Align library with Documents and show actual previews where practical. Keep the accepted editor and existing Office and formula coverage. | Inspect both themes and narrow layout. Repeat calculation and XLSX suites and signed target checks. Integration and persistent owner-dev deployment require coordinated authorization. |

# Performance

Measured on the "Large dataset" example: 50,000 transaction rows × 8 columns
plus a summary sheet — **400,056 populated cells, 150,033 formulas**, including
25 whole-column `SUMIFS`/`SUMIF`/`COUNTIF` formulas over 50,000 rows.

Reproduce with `npm test` (writes `test-results/perf-engine.json`) and
`npx playwright test e2e/perf.spec.ts` (writes `test-results/perf-browser.json`).
Numbers below are from a single developer machine (Linux, Node 22, Chromium);
treat them as orders of magnitude.

## Engine (Node, `tests/perf.test.ts`)

| Operation | Time |
| --- | --- |
| Load workbook and calculate everything | ~1.5 s |
| Edit one input cell (30 dependent formulas, including 20 whole-column SUMIFS) | ~0.2 s first edit, faster once columns are cached |
| Edit a summary formula | ~3–25 ms |
| Insert a row above all data (rewrites 150,000 formulas, full rebuild) | ~1.7 s |
| Undo that insert | ~1.8 s |
| XLSX export (2.7 MB) | ~3.4 s (in a Web Worker in the browser) |
| XLSX import: parse / load + calculate | ~2.1 s / ~1.3 s (parse in a Web Worker) |

## Browser (Chromium, `e2e/perf.spec.ts`)

| Measurement | Result |
| --- | --- |
| Open the example (generate, calculate, store, first paint) | ~1.7 s |
| Scrolling 5,000 rows in 120 steps: median / 95th-percentile frame | 16.7 ms / 16.9 ms (60 fps) |
| Ctrl+↓ from row 1 to row 50,001 | ~25 ms |
| Edit an input → summary updated on screen | ~150 ms (engine ~110 ms) |
| DOM elements on the page | ~250 (the grid is one canvas) |

The status bar shows the cell count and time of the most recent recalculation.

## How it stays fast

- **Sparse storage**: each sheet is a `Map` keyed by `row × 16384 + col`; empty
  cells cost nothing.
- **Virtualized canvas rendering**: only visible rows/columns are drawn; row and
  column offsets come from prefix sums with binary search.
- **Incremental recalculation**: a dependency graph (single-cell dependents plus
  a per-column spatial index for ranges) finds exactly the affected formulas,
  which are evaluated once each in topological order (Kahn's algorithm); cycles
  are found with Tarjan's algorithm. Formula ids are compact integers.
- **Range read cache**: large range reads are cached per column version and
  reused across formulas and edits until a value in that column changes.
- **Web Worker** for XLSX parsing and writing, the one workload measured to
  take seconds. Calculation stays on the main thread because a typical edit
  recalculates in well under a frame budget; moving it would require mirroring
  the whole model across threads for little gain.

## Known costs

- A full rebuild (insert/delete rows or columns, rename/delete sheets) is
  proportional to the number of formulas (~1.7 s at 150,000).
- Autosave serialises the whole workbook to IndexedDB after a pause in editing
  (~0.8 s debounce); on very large workbooks this is a noticeable pause.
- Formulas that sum a growing range on every row (`=SUM($A$1:A2)` copied down
  50,000 rows) are quadratic, as in other spreadsheets.

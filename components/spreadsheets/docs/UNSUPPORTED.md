# Unsupported or partial functionality

This list is deliberately explicit. Anything not listed here and not in the
README should be treated as unsupported until a test says otherwise.

## Tracked, not implemented in this build

| Area | Status |
| --- | --- |
| Pivot tables | Not implemented. Use SUMIFS/COUNTIFS/UNIQUE/FILTER as a workaround. XLSX pivot tables are dropped on import (reported). |
| Advanced charts | Not implemented: combo, histogram, waterfall, candlestick, geo, gauge, bubble, trendlines, secondary axes, data labels beyond pie percentages. |
| Iterative calculation | Circular references always produce `#REF!` ("Circular dependency detected"); there is no iteration setting. |
| Spill-range operator | `A1#` is not parsed (shows `#ERROR!`). Spilled values themselves work. |
| LAMBDA, LET, MAP, BYROW and other newer array helpers | Not implemented (`#NAME?`). XLOOKUP/XMATCH binary search modes (±2) run as linear searches, which gives the same result on sorted data. |
| Implicit intersection operator `@` | Not parsed. |
| Union (`,` inside parentheses) and intersection (space) reference operators | Not supported. |
| R1C1 notation in formulas | Only inside `INDIRECT(text, FALSE)`. |
| Rich text within a cell, hyperlinks, images, drawings | Not supported; XLSX rich text is flattened, hyperlinks become plain text (reported). |
| Protected sheets/ranges | Not implemented. Read-only access is supported for the whole document via the sharing adapter. |
| Print / PDF export / page setup | Not implemented. |
| Grouped rows/columns (outline), slicers, tables (ListObjects) | Not implemented. |
| Filter views (per-user filters) | One shared filter per sheet. |
| Formula error checking tools (trace precedents/dependents) | Not implemented; errors explain themselves on hover. |
| Locale settings | en-US number/date parsing and formatting only; 1900 date system only. |
| Accessibility | Keyboard operable; the canvas grid exposes the active cell through the name box and formula bar but there is no full screen-reader table model. |

## Behaviour that differs from Excel or Google Sheets

- Dates before 1900-03-01 use the true calendar (no fictitious 1900-02-29), so
  serials 1–60 differ from Excel by one day — the same choice Google Sheets makes.
- `=A1` where A1 is empty shows `0` (Excel behaviour).
- Wrong argument counts produce `#N/A` with an explanation (Google behaviour)
  instead of rejecting the entry; parse errors are accepted and shown as
  `#ERROR!` (Google behaviour).
- `FILTER` with no matches returns `#N/A` (Google) rather than `#CALC!` (Excel).
- Whole-column references (`A:A`) are evaluated over the used area, so
  `COUNTBLANK(A:A)` counts blanks only up to the last used row.
- Row heights grow automatically for wrapped text when it is entered or wrapped;
  they do not shrink automatically.
- Number formats: fraction formats (`# ?/?`) and literal text in the middle of
  digit placeholders (phone-number style) are approximated.
- `#SPILL!` is used for blocked dynamic arrays (Excel behaviour).

## Integration adapters (development only)

- **Collaboration** (`BroadcastCollaboration`) syncs ops between browser tabs on
  one device with last-writer-wins per op. It has no conflict resolution for
  concurrent structural edits; FuzzyPeanut must provide the production adapter.
- **Sharing** (`LocalSharing`) only reports access; it does not enforce anything.
- **Revisions** are snapshots in IndexedDB on the current device.
- **Identity** is a local placeholder ("You").

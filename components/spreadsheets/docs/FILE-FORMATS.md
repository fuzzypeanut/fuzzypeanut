# File formats

| Format | Import | Export | Notes |
| --- | --- | --- | --- |
| XLSX | yes | yes | ExcelJS (MIT), run in a Web Worker with a main-thread fallback. |
| CSV | yes (delimiter auto-detected: `,` `;` tab `\|`) | yes (current sheet) | RFC 4180 quoting, BOM handled. |
| TSV | yes | yes (current sheet) | |
| Native JSON (`.fpsheet.json`) | yes | yes | Lossless (everything in the model). |
| XLS, ODS, Numbers | no | no | Import shows a clear error asking for XLSX or CSV. |

Every import and export that loses something shows a report listing it
("Not preserved" and "Notes").

## XLSX supported subset

Preserved in both directions (covered by `tests/io.test.ts`):

- Sheets (names, order, tab colours), cell values (numbers, text, booleans,
  dates as serials with their format), formulas (with cached results so
  other readers can show values before recalculating), error values.
- Newer functions are written with Excel's `_xlfn.` prefix and read back without it.
- Shared formulas are expanded on import.
- Number formats, fonts (name, size, bold, italic, underline, strike, colour),
  solid fills, horizontal/vertical alignment, wrapping, borders (thin, medium,
  thick, dashed, dotted, double; other Excel styles map to the nearest).
- Merged cells, column widths, row heights, hidden rows/columns, frozen panes,
  gridline visibility.
- Named ranges (single rectangular ranges).
- Data validation: lists (inline and range), whole/decimal numbers, dates,
  custom formulas; checkboxes are exported as TRUE/FALSE lists.
- Conditional formatting: cell-value comparisons, text contains, custom
  formulas, 2- and 3-colour scales (begins/ends-with and empty/not-empty rules are
  exported as equivalent formulas).
- Cell notes.

Not preserved (reported when encountered or exported):

- Charts (kept in the native format; not written to or read from XLSX), images,
  pivot tables, macros, threaded comments (exported as nothing; notes are kept),
  rich text runs (flattened), hyperlinks (text only), theme colours (fall back
  to defaults), gradient fills, rotated text, print settings and built-in names,
  multi-area named ranges, filter criteria, dynamic-array metadata (older Excel
  versions show only the first value of a spilling formula).
- Functions the engine does not implement are imported as written and show
  `#NAME?`; the import report lists them.

## How compatibility is tested

`tests/io.test.ts` writes workbooks with the exporter and reads them back with
the importer, both through the real ExcelJS reader/writer, and also reads a
workbook authored directly with ExcelJS's own API (shared formulas, rich text,
dates, an unsupported function). `e2e/files.spec.ts` downloads an XLSX from the
running app and re-imports it through the UI.

**Limit:** these tests do not run Microsoft Excel or Google Sheets. The XLSX
files follow the OOXML structure ExcelJS produces, which Excel and Sheets open,
but fidelity in those applications has not been verified by automated tests in
this repository. Treat "Excel compatible" as "OOXML via ExcelJS, round-trip
tested" until representative files are checked in the target applications.

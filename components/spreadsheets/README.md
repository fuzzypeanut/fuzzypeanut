# FuzzyPeanut Spreadsheets

A browser spreadsheet editor for the FuzzyPeanut groupware suite, built with
**Svelte 5, TypeScript and Vite**. It has its own calculation engine, a
canvas-rendered virtual grid, CSV/XLSX interoperability and replaceable
integration adapters. No React/Angular/Vue, no embedded third-party
spreadsheet, no SaaS dependencies.

## Commands

```bash
npm install
npm run build        # production build → dist/ (static files, base './')
npm test             # unit + calculation fixtures + XLSX/CSV round trips + 50k-row perf test (Vitest)
npm run test:e2e     # browser tests (Playwright; starts and stops `vite preview` itself)
npm run check        # svelte-check type checking
```

Playwright uses its pinned Chromium if installed, otherwise a cached
Chromium (override with `PW_CHROMIUM=/path/to/chrome`).

Open `dist/index.html` through any static file server. URL options:
`#doc=<id>` opens a stored document, `?example=financial|inventory|sales|budget|large`
opens an example, `?access=viewer` simulates read-only access.

## What is implemented

- **Workspace**: menu bar, formatting toolbar, formula bar with function
  autocomplete and argument hints, name box (navigate to cells, ranges, named
  ranges; typing a new name defines one), row/column headers, sheet tabs (add,
  rename by double-click, duplicate, drag to reorder, colour, delete with undo),
  context menus, status bar with selection statistics and recalculation time,
  light/dark themes, zoom 50–200 % (toolbar, status bar, Ctrl+wheel).
- **Editing**: single/multi/range selection (Shift, Ctrl/⌘), full keyboard
  navigation (arrows, Ctrl+arrows to data edges, Home/End, PageUp/Down, Tab/Enter
  cycling inside a selection), in-cell and formula-bar editing, point-mode
  references by mouse or arrow keys, F4 absolute/relative toggle, copy/cut/paste
  with TSV + HTML clipboard formats (interoperates with other spreadsheets),
  paste special (values/formats/formulas), fill handle with series detection
  (numbers, dates, months, weekdays, "Item 1" → "Item 2", formulas), Ctrl+D/R,
  insert/delete/hide/resize/auto-fit rows and columns, freeze panes, merged
  cells, undo/redo (500 steps, including structural edits), find and replace
  (case, whole cell, regex, formulas, all sheets), sorting (sheet or range,
  multiple keys, header row), filters (by values or condition), named ranges,
  remove duplicates.
- **Calculation engine** (`src/engine`): 189 functions (see
  [docs/FUNCTIONS.md](docs/FUNCTIONS.md)), relative/absolute/mixed references,
  cross-sheet and whole-column/row references, named ranges, array constants,
  dynamic arrays that spill (FILTER, SORT, UNIQUE, SEQUENCE, array arithmetic),
  incremental recalculation in dependency order, circular-reference detection
  (`#REF!` "Circular dependency detected"), all standard error values with
  explanations on hover, 1900 date system serials, volatile NOW/TODAY/RAND.
- **Formatting**: fonts, sizes, bold/italic/underline/strikethrough, text and
  fill colours, borders (6 styles), horizontal/vertical alignment, wrapping
  (rows grow to fit), number formats (presets and custom Excel-style codes with
  sections and colours), conditional formatting (value, text, empty, custom
  formula, 2/3-colour scales), data validation (lists, ranges, numbers, dates,
  text, custom formula, checkboxes; reject or warn), dropdown cells, notes,
  threaded comments.
- **Charts**: column, bar, line, area, pie, scatter; stacked variants; title,
  axis titles, legend placement, series colours; drag to move, resize handle,
  editor panel; charts update live with their data.
- **Files**: XLSX import/export (ExcelJS, in a Web Worker), CSV/TSV import and
  export, native JSON; every import/export shows a report of anything not
  preserved. See [docs/FILE-FORMATS.md](docs/FILE-FORMATS.md).
- **Persistence and history**: autosave to IndexedDB, document list, version
  history with named versions and restore.

## Architecture

```
src/engine/    calculation engine — no DOM; parser, evaluator, functions, dependency graph
src/model/     workbook model — sheets, sparse cells, ops with inverses (undo/redo, collaboration), commands
src/render/    canvas renderer + geometry/hit testing — no Svelte
src/io/        CSV, XLSX (ExcelJS, Web Worker)
src/services/  integration interfaces + local adapters
src/ui/        Svelte 5 components and the App controller (state.svelte.ts)
src/examples/  example workbooks built in code
tests/         Vitest: calculation fixtures, commands, file round trips, performance
e2e/           Playwright browser tests
```

Every change to a workbook is a serializable **op** (`src/model/types.ts`).
Applying an op returns the ops that undo it; the same ops are what the
collaboration adapter sends to other clients. The engine reads the model
through a small `EngineSource` interface and can be tested without a browser.

The grid never creates a DOM element per cell: one `<canvas>` draws only the
visible rows and columns (frozen panes, merges, overflow text, borders,
conditional formats, validation markers), and a single `<textarea>` is the
cell editor.

## Integration with FuzzyPeanut

See [docs/INTEGRATION.md](docs/INTEGRATION.md). The editor takes a `Services`
object (identity, persistence, collaboration, revisions, sharing, comments,
import/export). `src/services/local.ts` provides local adapters (IndexedDB,
BroadcastChannel between tabs, in-memory) for development and tests.

## Documentation

- [docs/FUNCTIONS.md](docs/FUNCTIONS.md) — every supported function
- [docs/FILE-FORMATS.md](docs/FILE-FORMATS.md) — CSV/XLSX supported subset and how it is tested
- [docs/UNSUPPORTED.md](docs/UNSUPPORTED.md) — known gaps, stated plainly
- [docs/PERFORMANCE.md](docs/PERFORMANCE.md) — measured numbers on a 400,000-cell workbook
- [docs/INTEGRATION.md](docs/INTEGRATION.md) — service interfaces and adapters
- [docs/LICENSES.md](docs/LICENSES.md) — dependency licences

## Files and Mail

Spreadsheets provides the optional `org.fuzzypeanut.spreadsheets.resources` 1.0.0 capability ([contract](../../contracts/capabilities/office-resources.openapi.json)). When Files and Mail are installed after it in the same organization:

- Files can create a workbook from a folder, or link an existing one, and open it here.
- Mail can attach a copy of a workbook, directly or through its Files link.

Copies are exported only in the native `.json` format (`application/json`), up to 8 MiB. Standard formats such as XLSX and CSV are available from the editor's own export, not through the capability. Every request, including each chunk of an export, rechecks the member's current access to the workbook, and a copy grants the recipient no access to the original. [Interoperability record](../../docs/evidence/native-interoperability-integration/README.md)

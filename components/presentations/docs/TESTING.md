# Tests

## Unit tests (`npm test`, Vitest in Node)

There are 34 tests in four files.

- **`tests/commands.test.ts`**
  - Slide commands: add, duplicate, delete, move and layout changes.
  - Element commands: geometry, grouping, alignment, distribution and layer order.
  - Text commands: run styles, paragraph formatting and clearing formatting.
  - Tables and animations.
  - Undo and redo, including coalescing.
  - Serialisation round trip, plus rejection of invalid files.
- **`tests/interop.test.ts`**
  - PPTX package integrity: relationships, content types and id lists.
  - PPTX and ODP round trips of five sample decks: business, charts and tables, images, complex arrangements, and masters.
- **`tests/snapping.test.ts`**: smart guides, user guides, thresholds and grid.
- **`tests/show.test.ts`**: grouping build steps, which objects are visible after each step, and slideshow navigation (automatic step, hidden slides, end, going back).

## Browser tests (`npm run test:e2e`, Playwright + Chromium)

There are 26 tests against the built app.

- **`e2e/slides.spec.ts`**
  - Add, duplicate, delete, reorder (keyboard and drag), skip, undo and redo.
  - Layouts, themes, backgrounds and page size.
  - Master edits appearing on slides and thumbnails.
- **`e2e/editing.spec.ts`**
  - Text boxes: draw one, type, bold, undo and redo.
  - Mouse move, resize and rotate (15° snap); numeric position and size; nudging.
  - Marquee selection, align, group and ungroup, copy and paste, delete.
  - Connectors that follow a moved shape.
  - Tables: typing in cells and Tab between cells. Charts: the data dialog.
  - Images: upload, aspect lock and crop handles.
  - Speaker notes.
  - Switching the app to dark mode leaves the slide pixels unchanged.
- **`e2e/files.spec.ts`**
  - PPTX and ODP: export, validate the package, re-import, and check the objects are still editable.
  - PDF page count.
  - Native JSON round trip and the fidelity report.
  - Autosave restoring after a reload; named versions saved and restored.
- **`e2e/show.spec.ts`**
  - Slideshow: keyboard and mouse navigation, hidden slides skipped, go to slide number, exit.
  - Animation steps.
  - Presenter view: notes, next preview, and timer pause and reset.
  - Transition and animation previews.
- **`e2e/perf.spec.ts`**: performance with the 300-slide deck (see PERFORMANCE.md).
- **`e2e/smoke.spec.ts`**: the editor loads; it stays usable at 768 px and 390 px widths with no horizontal overflow.

`SCREENS=1 npx playwright test e2e/screens.spec.ts` saves screenshots of the
main screens to `test-results/screens/` for visual review.

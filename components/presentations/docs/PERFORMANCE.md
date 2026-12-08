# Performance

## Measured numbers

These come from `e2e/perf.spec.ts`, run with the 300-slide sample deck
(`?sample=large`, about 2,200 objects: text slides, slides with 24 rotated shapes, charts and images). Setup:

- headless Chromium;
- 1440×900 viewport;
- a developer laptop (December 2026).

Each run writes fresh numbers to `test-results/perf.json`.

| Metric | Result |
| --- | --- |
| Open the editor with the deck (navigation to ready) | ~0.3 s |
| Thumbnails rendered at start (of 300) | 8 |
| DOM nodes in the page | ~2,500 |
| Switch slide → next painted frame (p50 / p95) | 19–22 ms / 29–31 ms |
| Nudge an object → next painted frame (p50 / p95) | ~17 ms / 18–22 ms (one display frame) |
| Typing in a text box (per character, including model update) | ~6 ms |
| Undo (per step) | < 1 ms |
| JS heap in use | ~26 MB |
| Slideshow: advance one slide (key press handled) | ~5 ms |
| Slideshow frame time while playing (p50 / p95) | 16.7 / 16.8 ms (steady 60 fps) |

The test fails if slide switching p95 exceeds 250 ms or nudging p95 exceeds
150 ms. It also fails if the page grows past 20,000 DOM nodes. These limits
catch regressions such as rendering every thumbnail.

The app can also measure itself while you work. *Help → Performance* shows:

- edit-command and edit-to-frame latency percentiles (last 300 edits);
- heap use and DOM size;
- frame times from the last slideshow.

## Why it stays fast

- **Lazy thumbnails.** A slide preview is mounted only within 600 px of the visible part of the list.
- **Structural sharing.** Immer keeps unchanged slides and elements as the same objects. Svelte's keyed lists then skip them, so an edit re-renders only what changed.
- **Patch-based undo.** History stores patches, not snapshots, so memory grows with the size of the edits, not the deck.
- **Small saves.** Autosave is debounced (0.8 s) and runs off the input path. Unused assets are pruned when saving.
- **Off-path heavy code.** PDF export (jsPDF) is a separate chunk, loaded only when used.
- **Bundle size.** The main bundle is about 506 kB (164 kB gzipped), excluding the bundled fonts.

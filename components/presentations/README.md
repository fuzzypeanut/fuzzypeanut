# FuzzyPeanut Presentations

A browser-based presentation editor for the FuzzyPeanut groupware suite, written
in Svelte 5, TypeScript and Vite. It edits, presents, imports and exports real
presentations and runs entirely in the browser. It has no account, server or
billing code. Hosts plug in persistence, collaboration, sharing, comments and
assets through TypeScript adapters.

## Commands

| Command | What it does |
| --- | --- |
| `npm run build` | Builds the static app into `dist/` (relative base `./`, so any static host works). |
| `npm run check` | Type-checks TypeScript and Svelte. |
| `npm test` | Runs the unit tests (Vitest, Node). |
| `npm run test:e2e` | Runs the browser tests (Playwright) against `dist/` (build first). No server is started: requests are answered from `dist/` by a route handler. Set `CHROMIUM_PATH` if no Playwright Chromium is cached. |

URL options:

- `?sample=business|charts|images|arrangement|masters|welcome|large` opens a sample deck.
- `?present=1` starts the slideshow.
- `?readonly=1` makes the editor view-only.

## What is in it

- **Workspace**
  - Menu bar, contextual toolbar and slide list (thumbnails render only while visible).
  - Canvas with zoom, rulers, draggable guides, a grid, smart guides and snapping.
  - Properties panel (Format, Slide and Animate tabs), speaker notes, context menus and a status bar.
  - Light and dark app themes; neither changes how slides look.
- **Slides**
  - Create, duplicate, delete, reorder (drag or keyboard), skip and copy/paste.
  - Nine standard layouts plus custom layouts, edited in master view.
  - Themes, backgrounds (colour or image) and slide sizes (preset or custom).
- **Objects**
  - Text boxes, 21 shapes, lines and arrows, and straight or elbow connectors that stay attached.
  - Tables, column/bar/line/pie charts, images and hyperlinks.
  - Select one or many (click or marquee); move, resize and rotate. Shift constrains, Alt resizes from the centre.
  - Align and distribute, group and ungroup, layer order.
  - Duplicate, cut, copy and paste (also between tabs, via the system clipboard).
  - Numeric position, size and rotation; image crop with aspect lock.
- **Text**
  - Fonts and sizes, bold/italic/underline/strike, super/subscript, colour, highlight and links.
  - Alignment, line and paragraph spacing, bulleted and numbered lists with indent levels.
  - Insets, vertical alignment, wrap and autofit (shrink text, or resize the shape).
- **Delivery**
  - Full-screen slideshow with keyboard, mouse, wheel and touch-pad navigation.
  - Skips hidden slides; black/white screen; go to a slide by number.
  - Presenter view with current slide, next slide, notes, timer and a separate audience window.
  - 6 transitions and 7 animation effects (on click, with previous, after previous), with previews in the editor.
- **Files**
  - PPTX and ODP import and export of editable objects.
  - PDF export, printing (with or without notes) and the native `.fpslides.json` format.
  - Every import and export reports what could not be carried over.
- **History and persistence**
  - Undo and redo for every change (objects, text, slides, masters).
  - Autosave to IndexedDB and named versions.

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): model, commands, undo, rendering, adapters.
- [docs/INTEROP.md](docs/INTEROP.md): PPTX/ODP/PDF behaviour, fidelity reporting and what is not supported.
- [docs/PERFORMANCE.md](docs/PERFORMANCE.md): measured latency, memory and playback numbers.
- [docs/TESTING.md](docs/TESTING.md): what the automated tests cover.
- [docs/LICENSES.md](docs/LICENSES.md): third-party licences.

## Native personal Presentations

The signed library and editor are built with `npm run build:native`. Build
the backend from the repository root with
`docker build -f components/presentations/Dockerfile .`. The independent
backend database stores authenticated personal presentations, versioned slide
parts and embedded assets. Use the existing Registry signing, connected
workload and activator lifecycle with `package.py`.

See the [qualification evidence](../../docs/verification-presentations.md)
for supported workflows and outstanding interoperability and production work.
Third-party frontend and font notices are included in
[THIRD_PARTY_FRONTEND.md](THIRD_PARTY_FRONTEND.md).

## Files and Mail

Presentations provides the optional `org.fuzzypeanut.presentations.resources` 1.0.0 capability ([contract](../../contracts/capabilities/office-resources.openapi.json)). When Files and Mail are installed after it in the same organization:

- Files can create a deck from a folder, or link an existing one, and open it here.
- Mail can attach a copy of a deck, directly or through its Files link.

Copies are exported only in the native `.fpslides` format (`application/json`), up to 8 MiB. Standard formats such as PPTX, ODP and PDF are available from the editor's own export, not through the capability. Every request, including each chunk of an export, rechecks the member's current access to the deck, and a copy grants the recipient no access to the original. [Interoperability record](../../docs/evidence/native-interoperability-integration/README.md)

# File formats and fidelity

Files are written and read by hand-written code (`src/io/`) using JSZip. They
are not produced by converting through another office suite. Objects stay
editable: text stays text, tables stay tables, and shapes and charts are never
flattened to pictures.

Every import and export returns a list of *fidelity issues* with three
severities:

- **Lost**: the feature is not in the result.
- **Changed**: the feature was approximated.
- **Note**: for information only.

Issues are counted per feature and slide. The app shows them in the *File
fidelity report* dialog whenever something other than notes was found.

## Independent compatibility checks

The qualification fixtures cover business text and lists, numeric charts and tables,
cropped images, technical shapes and connectors, groups, and master/layout
decorations with notes and timing. For each of the five decks, Presentations
exported PPTX and ODP. LibreOffice Impress 7.4.7.2 opened all ten files and saved copies.
Presentations imported those copies, changed editable slide text, and exported
them again. Impress reopened all ten edits and verified that the new text was
editable. All twenty open operations retained the 254 × 142.88 mm slide size. Its chart model returned the expected category labels and values in
both formats. Its animation model recognized the PPTX on-click appearance.

The package tests also check relationships, content types, slide dimensions and
object structures. Chromium tests cover file selection, interactive downloads and
PDF export. Additional Chromium tests imported the Impress-authored business deck, replaced its heading in the editor, and exported both formats. Poppler independently extracted text from the dedicated six-page PDF and confirmed its 720 × 405 pt page size. These checks cover the exercised subset. PowerPoint, Keynote, and
Google Slides remain unverified.

## PPTX (Office Open XML)

**Exported:**

- **Structure:** separate slide masters, linked slide layouts (with placeholders) and the theme (colours and fonts).
- **Slide settings:** slide size, backgrounds (colour or picture), hidden slides and transitions (fade, push, wipe, zoom, cover). Notes slides are written with a notes master.
- **Objects:**
  - Shapes (preset geometry, fill, outline, dash, flip, rotation) and text bodies (runs, paragraphs, bullets and numbering, spacing, insets, anchoring, autofit).
  - Pictures with crop and transparency, and tables with cell fills and borders.
  - Native charts with cached values and an embedded spreadsheet for editing data.
  - Connectors (`stCxn` / `endCxn`) and groups. Hyperlinks on shapes and text.

**Imported:**

- **Structure:** themes, masters and layouts (including text styles and placeholder inheritance) and backgrounds.
- **Objects:**
  - Shapes, text, pictures (crop), tables, charts (bar/column/line/pie), connectors and lines with arrowheads.
  - Groups (flattened to one level, keeping a shared group id), plus `mc:AlternateContent` fallbacks.
- **Slide content:** notes, transitions and hidden slides.

**Reported as lost or changed on import:**

- **Fills:** gradient fills (become a solid colour), pattern fills and picture fills.
- **Geometry:** custom geometry (freeforms), unsupported preset shapes (shown as rectangles) and curved connectors (shown as straight lines).
- **Embedded content:** SmartArt, embedded OLE objects, media (audio and video), ink and comments.
- **Tables and charts:** merged cells, table styles (the colours are not applied), and combo or unsupported chart types.
- **Other:** animation effects outside immediate on-click appearances, distinct per-master palettes and fonts, group rotations, and linked or unsupported image formats.

**Reported on export:**

- Immediate on-click appearances are written as visibility changes. Other effects and timings are reported.
- Internal slide links are written as plain links.
- Image formats that PowerPoint cannot read are converted to PNG.
- Chart workbooks contain only local data. The embedded workbook structure and chart values were checked. The PowerPoint Edit Data workflow remains unverified.

## ODP (OpenDocument Presentation)

**Exported:**

- **Structure:** master pages (one per layout) with backgrounds and decorations, automatic styles for shapes, paragraphs and text, and list styles.
- **Objects:** text frames, custom shapes with enhanced geometry, images with clipping, lines and connectors with glue points and arrow markers, tables, and native embedded chart objects with local data tables.
- **Slide content:** notes pages, transitions (SMIL) and hidden slides.

**Changed on export:**

- Related master and layout decorations are combined into one editable ODP master page per layout. Shared decoration inheritance between those pages is lost.
- Theme colours are written as fixed colours.

**Imported:**

- Master pages (they become layouts), text frames, custom shapes (mapped by `draw:type`), images, lines and connectors, tables, supported embedded charts, transitions, hidden slides and notes.

**Reported on import:**

- Gradient fills, freeform geometry, unsupported embedded objects and chart types, linked images, unsupported image formats and animations.

## PDF

- One page per shown slide. The export reports skipped slides and asks the user to unhide a slide when none can be exported. Text stays selectable, geometry is drawn as vector paths, and pictures are embedded as image objects. Speaker notes are available through Print with speaker notes.
- Fonts are replaced by the standard PDF fonts (Helvetica, Times, Courier), so line breaks can differ slightly. Characters outside Latin-1 are reported.
- Transitions and animations are not part of a PDF (reported).

## Printing

*File → Print* prints one slide per page at the slide's aspect ratio. *Print
with speaker notes* prints each slide with its notes on a Letter page. Both use
the browser's print dialog, which can also save as PDF with the original fonts.

## Native format (`.fpslides.json`)

A versioned JSON serialisation of the whole model, including animations and
images as data URLs. It is lossless; `src/model/serialize.ts` validates and
normalises it on load.

## Not supported (all formats)

- **Animation:** motion paths, emphasis effects, interactive triggers, sounds, per-paragraph builds, and ODP object animation exchange. PPTX supports immediate on-click appearances only.
- **Tables:** merged table cells; table styles beyond per-cell fill and a single border style.
- **Fills and effects:** gradient, pattern and texture fills; shadows, glow, reflection and 3-D.
- **Content types:** SmartArt, equations, WordArt, video and audio, embedded documents.
- **Charts:** chart types beyond column, bar, line and pie; secondary axes; trend lines.
- **Text:** columns inside a text box, right-to-left layout and vertical text.
- **Groups:** nested groups (flattened to one level).
- **Collaboration metadata:** native comments, revision history, sharing and collaboration state are outside file interchange.


## Reproduce the client checks

Use a disposable Node container and a separate, network-disabled client
container with LibreOffice Impress, Python UNO, and Poppler. Put the same
writable fixture directory at `FP_OFFICE_FIXTURES` in the Node container and
at the client working directory. No customer presentations are needed.

1. Run `npm run check && npm test && npm run build && npm run build:native`
   with `FP_OFFICE_FIXTURES` set. The optional client test writes the fixtures.
2. In the client container, start `soffice --headless
   --accept='pipe,name=fp_format;urp;'` with a disposable user profile. Run
   `python3 office-impress.py *.odp *.pptx` from the fixture directory using the
   script in `qualification/`.
3. Set `FP_OFFICE_REIMPORT=1` in the Node container and run
   `npm test -- tests/client-fixture.test.ts`. Restart the headless client
   and run `python3 office-impress.py *-edited.odp *-edited.pptx`.
4. Run `npm run test:e2e -- files.spec.ts` in the browser container with the
   built standalone editor and `FP_OFFICE_FIXTURES` available. Check
   `business-native.pdf` with `pdfinfo` and `pdftotext`. Open the two
   `*-browser` files using the Impress script to verify their edited text.

The existing ZIP limits remain active. Office XML document type declarations and
excessive nesting are rejected. Embedded objects resolve within the archive.

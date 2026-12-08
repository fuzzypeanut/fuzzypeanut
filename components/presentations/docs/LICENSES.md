# Third-party licences

All runtime dependencies are permissively licensed. No proprietary fonts,
images, icons or templates are included:

- The icons are original SVG paths (`src/ui/Icon.svelte`).
- Sample-deck pictures are generated at run time (`src/samples/index.ts`).

## Shipped in the app (runtime)

| Package | Version | Licence | Used for |
| --- | --- | --- | --- |
| svelte | 5.60 | MIT | UI framework (compiled into the bundle) |
| immer | 11.2 | MIT | Immutable updates and patches for undo/redo and collaboration |
| jszip | 3.10 | MIT (dual MIT or GPL-3.0; used under MIT) | Reading and writing PPTX/ODP packages |
| jspdf | 4.2 | MIT | PDF export (loaded on demand) |
| fflate | 0.8 | MIT | Compression inside jsPDF |
| pako | 2.2 | MIT and Zlib | Deflate inside JSZip |
| lie, setimmediate, readable-stream | various | MIT | JSZip dependencies |
| @fontsource/roboto, open-sans, lato, montserrat, merriweather, playfair-display, source-code-pro | 5.3 | SIL Open Font License 1.1 | Bundled slide and UI fonts (Latin subset) |

jsPDF also brings in **html2canvas** (MIT), **canvg** (MIT) and **DOMPurify**
(MPL-2.0 or Apache-2.0, used under Apache-2.0). Vite emits them as separate
chunks, but the app never loads them because its PDF export draws through
jsPDF's canvas API, not its HTML renderer.

## Build and test only (not shipped)

| Package | Licence |
| --- | --- |
| vite, @sveltejs/vite-plugin-svelte, vitest, svelte-check, @xmldom/xmldom, @types/node | MIT |
| typescript, @playwright/test | Apache-2.0 |

## Font licence note

The SIL Open Font License allows the fonts to be bundled, embedded and
redistributed with the software. They must not be sold on their own. The
licence texts are in each `node_modules/@fontsource/*/LICENSE` file and travel
with the packages.

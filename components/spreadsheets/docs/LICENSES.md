# Dependency licences

All dependencies permit free, self-hosted commercial and enterprise use with no
per-user fees. There is no commercially restricted formula engine, no premium
spreadsheet component and no SaaS dependency. The calculation engine, grid
renderer, charts, CSV parser and UI are original code in this repository.

## Shipped to the browser

| Package | Version | Licence | Used for |
| --- | --- | --- | --- |
| svelte | 5.60.2 | MIT | UI framework runtime |
| exceljs | 4.4.0 | MIT | XLSX reading and writing (prebuilt browser bundle `exceljs.min.js`, loaded on demand and in a Web Worker) |
| @mdi/js | 7.4.47 | Apache-2.0 | Toolbar icon path data (Pictogrammers Material Design Icons) |

The ExcelJS browser bundle includes third-party code under these licences:
jszip 3.10.2 (dual MIT or GPL-3.0-or-later — **used under MIT**), pako 1.0.11
(MIT and Zlib), saxes 5.0.1 (ISC), dayjs (MIT), readable-stream (MIT) and other
MIT/ISC/BSD helpers.

## Installed but not shipped (Node-only paths of ExcelJS)

`npm ls --omit=dev` lists 79 packages: 62 MIT, 9 ISC, 3 Apache-2.0, 2 BSD-3-Clause, 1 BlueOak-1.0.0, 1 (MIT OR GPL-3.0-or-later), 1 (MIT AND Zlib). Every package declares a license.
ExcelJS's `unzipper` dependency is overridden to 0.12.5, which removed the
unlicensed `buffers@0.1.1` (and `binary`/`chainsaw`) from the tree. The browser
build is byte-identical with and without the override, and the unit tests pass.

`npm audit` reports moderate advisories in `archiver`/`glob`/`uuid` used by
ExcelJS's Node file-writing path; that path is not part of the browser bundle.

## Development and test tools (not shipped)

| Package | Licence |
| --- | --- |
| vite 8.4.1 | MIT |
| @sveltejs/vite-plugin-svelte 7.3.3 | MIT |
| svelte-check 4.7.9 | MIT |
| typescript 5.9.3 | Apache-2.0 |
| vitest 5.1.2 | MIT |
| @playwright/test 1.65.2 | Apache-2.0 |
| @tsconfig/svelte 5.0.9 | MIT |
| @types/node 22 | MIT |

## Fonts

The UI uses system fonts (Arial/Liberation Sans/Helvetica fallbacks); no font
files are bundled.

## Regenerating the inventory

```bash
npm ls --omit=dev --all --parseable | tail -n +2 | while read d; do node -p "require('$d/package.json').name + ' ' + JSON.stringify(require('$d/package.json').license)"; done | sort -u
```

# PRD 0071 — Documents, Spreadsheets and Presentations: settings levels

Status: **Done (2026-12-28).** All requirements are met on the main branches of the three editors, with evidence in their own records: [Documents](https://github.com/fuzzypeanut/documents/blob/main/prds/Done/0071-documents-settings.md), [Spreadsheets](https://github.com/fuzzypeanut/spreadsheets/blob/main/prds/Done/0071-spreadsheets-settings.md) and [Presentations](https://github.com/fuzzypeanut/presentations/blob/main/prds/Done/0071-presentations-settings.md). Taking those versions into [compat/suite.json](../../compat/suite.json) is part of [0066](../Todo/0066-settings-levels.md) S-2. Applies PRD 0066 to the three Office applications. Implementation lands only in the standalone editor repositories ([0052](../Todo/0052-component-repositories.md)).

## State when proposed (2026-12-22)

None of the three has server or organization settings or stores preferences on the server. Documents keeps its default page setup, editor preferences and library layout in the browser. Presentations keeps its editor preferences there, and Spreadsheets its theme. They are lost on another device, and an administrator can't set a standard.

## Settings

| Application | Setting | Level | Rule |
| --- | --- | --- | --- |
| Documents | Default page size, orientation and margins for new documents | Server, organization, personal | `override` |
| Documents | Editor preferences and library layout | Personal | |
| Spreadsheets | Theme | Personal | |
| Presentations | Editor preferences | Personal | |

## Requirements

| ID | Measurable acceptance criterion | Verification |
| --- | --- | --- |
| O-1 | Each application declares the settings above and implements settings v1, including diagnosis. | Shared contract fixtures |
| O-2 | New documents use the effective page setup. Existing documents and imported files don't change. | Service and browser tests: default, personal change, locked |
| O-3 | Personal settings follow the member to another browser. A value already in the browser is saved once to the server if the member has none there, then removed from the browser. | Browser test with two contexts |
| O-4 | If the server can't be reached, the editor opens with the last known values and says that settings could not be loaded. | Browser test |

## Evidence

| ID | Documents | Spreadsheets | Presentations |
| --- | --- | --- | --- |
| O-1 | `tests/manifest.sh`, `tests/run-backend.sh` | `tests/manifest.sh`, `tests/run-settings.sh` | `tests/manifest.sh`, `tests/run-settings.sh` |
| O-2 | `tests/run-backend.sh` | Not applicable | Not applicable |
| O-3, O-4 | `tests/settings-browser.mjs` | `tests/settings-browser.mjs` | `tests/settings-browser.mjs` |

Each editor's CI runs these against the pinned platform. The service suites check live answers against the settings v1 schemas.

## Out of scope

- Organization templates and fonts.

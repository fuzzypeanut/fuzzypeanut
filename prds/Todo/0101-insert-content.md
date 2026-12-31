# PRD 0101 — Insert content from another application

Status: **In work on branches; nothing merged.** For after 1.0.0. The [first step](#order) needs nothing new from the platform. The rest needs [0100](0100-application-services.md) and the [owner's answers](#questions-for-the-owner).

**Direction from the owner, 2026-12-29:**

> what if I want to insert a spreadsheet in my document or email? Spreadsheet plugin should `PROVIDE` Spreadsheet widgets to other plugins that can consume them like Documents or Mail?

Spreadsheets is the first provider. Documents, Presentations and Mail are the first hosts. A host asks for providers of an interface and knows none by name, so another plugin can offer charts, maps or a ticket card without a change in the host.

## What exists

Read in the code on 2026-12-29, not tested in a browser.

| From Spreadsheets to | Today |
| --- | --- |
| Documents | Copying cells puts a table with formats on the clipboard, and the editor accepts pasted tables. Documents has no chart. |
| Presentations | Pasting uses only the plain text, so cells become a text box. Tables and charts exist there as own elements with their own data. |
| Mail | The composer knows no tables, so a pasted range loses its structure. The reader shows tables. |
| A chart, anywhere | It can not be copied or saved as a picture |
| A whole file | Mail can attach an exported copy ([Office resources](../../contracts/capabilities/office-resources.openapi.json)). Its contract keeps no state of the file in the host. |

The mount contract shows one application in the Shell, and [contextual actions](../../contracts/contextual-actions-v1.md) open the provider's own page. Neither shows content inside another application. Trusted modules share the Shell's page, which is no protection against a hostile one. Untrusted code needs a separate origin, which does not exist ([specification 6.3](../../SPECIFICATION.md)).

## Main decision: data, not code

**A widget is content that the provider delivers and the host draws. No code of the provider runs inside the host's page.** The provider answers with one of two forms:

- a **table**: rows, cells as text, alignment, emphasis, header cells, at most 200 rows and 50 columns;
- a **picture**: PNG with a fixed size limit.

Both need alternative text. HTML, SVG, scripts, styles and links to other servers are not possible. The same form works in a document, on a slide, in an email, in print and in an export. A hostile provider can deliver wrong content, but it can not touch the host.

Widgets that react inside the host, such as a poll or a map to move around, need the separate origin and are not part of this PRD.

## Provisional decision: stored results

**For the owner to confirm. Decided on 2026-12-30, so that the work can go on.**

The Spreadsheets server stores formulas. It has no calculator, no number formats and no chart drawing: these exist only in the browser's code. So it cannot work out a range or a chart when a document asks for it, and the main decision rules out running that code in the host's page.

- The browser of an owner or editor stores the finished table or picture with Spreadsheets when it is chosen. After each save by **any** editor, that editor's browser renews the results of the workbook.
- The server records the workbook revision and the time of each result, and checks the reader's access at every read. The element always shows the time. If the workbook is newer, it says "as of <time>, the spreadsheet has changed since".
- A viewer or commenter gets only a result of the present revision. An older one can hold what was removed before the workbook was shared.
- The server treats a result as untrusted: form, size and picture limits on writing and reading, a limited number for each workbook, deleted with the workbook.

| Cost | |
| --- | --- |
| Values that change by themselves, such as `TODAY` | As old as the last renewal by an editor's browser |
| A member who may only read the workbook | Can insert a fixed copy, but no live content: the server cannot check what their browser drew |

**The later way** is a calculator on the server. Live content would then always be current, for a large new part in a service with little memory. The interface `fp.content.provider` stays the same.

## Contracts

- [fp.content.provider 1.0.0](../../contracts/services/fp.content.provider-1.0.0.openapi.json): how the member's browser reads content
- [Content picker 1.0](../../contracts/content-picker-v1.md): how a member chooses content and opens its source

## Requirements

### Insert [IC-01]

**Insert → From another application** lists the providers that this member may use. The Shell opens the provider's **picker** in its own dialog, as a page of the provider: workbook, then sheet and range, or chart. It returns the element. Escape closes it, and the focus goes back to the place of insertion.

The host stores:

| Field | Content |
| --- | --- |
| Interface and version, provider | From the Registry, not from the picker |
| Reference | Opaque, at most 512 characters. Only the provider understands it. It gives no access. |
| Kind | Fixed or live |
| Copy and time of the copy | Table or picture, in a fixed element |
| Alternative text, display size | The member can change both |

The data, the formulas and the meaning of the reference stay with the provider.

### Fixed or live [IC-02]

- **Fixed copy (default).** The dialog says: "Everybody who can read this document sees this content, also without access to the spreadsheet." **Refresh** takes a new copy with the access of the member who refreshes. It is an ordinary change of the document.
- **Live.** The document stores **no data**. Each viewer's browser asks the provider with that viewer's own access when the document opens and on Refresh. A reader without access sees "Live content from Spreadsheets. You do not have access.", without a title or a value. The author does not see who that is.
- Changing live to fixed is a new, deliberate choice with the same notice.

### Mail [IC-03]

A message never carries a live element. Mail inserts a clean table or an inline picture, with a plain-text form, and can attach the file as today. The content is ordinary message content from then on: sanitized, shown in Mail's isolated root, and nothing is loaded from elsewhere. Recipients get no access. A live element for members of the same organization is left out.

### Editing the host document [IC-04]

| Case | Rule |
| --- | --- |
| Edit | **Open in Spreadsheets** goes to the source. No editing in place. |
| Editing together | One closed element in the document model: a change replaces its values as a whole, as with a picture. In Documents the editor and the step authority must learn it in the same release. |
| Known limit of editing together in Documents | What a member writes inside a passage that another member deletes at the same moment can be lost, and the history does not have it. If a member deletes the whole document, another one writes in it and the first one uses Undo, those words disappear from the document, but the history has them. Neither comes from inserted content. |
| History | A version keeps the fixed copy of its time. A live element shows today's data in old versions too, and says so. |
| Copy and paste | Between documents the element stays as it is. Outside, or into a host that does not know it, the fixed copy goes along; a live element leaves only its alternative text. |
| Offline, provider down, disabled or uninstalled | A fixed copy stays readable and says "The source is not available". A live element shows only that text. Nothing is removed. |
| Printing and export | Fixed: table or picture. Live: the content that the exporting member can see at that moment, after a notice that the file will contain it. Otherwise the message. DOCX, ODT, PPTX, ODP and PDF contain no link to the source. |
| Import of a file with an embedded sheet | Documents stops at such an object today and says so. Keep that. Taking over its picture can come later. |

### Safety and accessibility [IC-05]

- The host checks every delivery again: form, size, picture data and text. It draws with its own elements.
- Limits: 1 MiB for a table, 2 MiB for a picture, 5 seconds, 50 elements in a document, 4 requests at a time. A slow provider delays only its own elements.
- The element is one stop for the keyboard with a name, such as "Table from Spreadsheets: Budget". Tables have real header cells. A picture has its alternative text, and insertion asks for it. Refresh is announced.
- The picker is code of an approved plugin and has the same trust as the plugin's own page, not more.
- Audit records insert, refresh and refusal with IDs, not content.

## Order

1. **Clipboard. No contract, no 0100.** Test the existing way into Documents. Let Presentations turn a pasted table into its own table. Give Mail's composer tables. Add **Copy as picture** for charts in Spreadsheets. This answers most of the wish, as fixed copies without a source.
2. **Fixed copies with a source**: the interface, the picker, Refresh and Open in Spreadsheets. Spreadsheets into Documents first, then Presentations and Mail.
3. **Live elements** in Documents and Presentations.

Each step closes on its own. If step 2 starts, it gets the evidence below; step 1 is ordinary work in the four repositories.

## Acceptance

| ID | Evidence |
| --- | --- |
| IC-01 | In a browser: insert a range and a chart. A second test provider appears without a change of the host. |
| IC-02 | Two members, one without access to the workbook: the fixed copy is visible to both, the live element to one. Withdrawn access works at the next read. The stored document of a live element holds no value. |
| IC-03 | A real message in a test mailbox with table, picture and text form. No request to the platform when it is read. |
| IC-04 | Two editors at once, history, copy, every kind of missing provider, print and each export format |
| IC-05 | A hostile provider with scripts, huge tables, broken pictures and endless answers. Keyboard and screen reader (WCAG 2.2 AA). |

## Before 1.0.0

Nothing here is needed for 1.0.0. One repair keeps the door open: Presentations must not drop elements it does not know ([0100](0100-application-services.md#before-100), point 1).

## Questions for the owner

| No. | Question | Recommended answer |
| --- | --- | --- |
| 1 | Is a fixed copy the default, with live as a deliberate choice? | Yes. A fixed copy also works in Mail, print and export. |
| 2 | May the clipboard step come on its own, before 0100? | Yes, soon after 1.0.0. |

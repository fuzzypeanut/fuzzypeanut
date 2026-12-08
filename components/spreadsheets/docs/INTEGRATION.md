# Integration with FuzzyPeanut

The editor depends only on the interfaces in `src/services/types.ts`. Pass your
own implementations to the root component:

```ts
import { mount } from 'svelte';
import App from './ui/App.svelte';
import { localServices } from './services/local';

mount(App, {
  target: document.getElementById('app')!,
  props: { services: { ...localServices(), persistence: myServerPersistence, collaboration: myRealtime } },
});
```

| Interface | Purpose | Local adapter |
| --- | --- | --- |
| `IdentityService` | Current user (name, id, colour). FuzzyPeanut owns authentication. | `LocalIdentity` — "You" with a random id. |
| `PersistenceService` | `list / load / save / remove` of `WorkbookJSON` documents. | `LocalPersistence` — IndexedDB (in-memory without IndexedDB). |
| `CollaborationService` | `join(docId, user, { onOps, onPresence })` → session with `send(ops)`, `updatePresence`, `leave`. | `BroadcastCollaboration` (tabs on one device), `MemoryCollaboration` (tests). |
| `RevisionService` | Named snapshots: `list / create / get`. | `LocalRevisions` — IndexedDB. |
| `SharingService` | `access(docId)` → `owner / editor / commenter / viewer`; members list. Viewers and commenters get a read-only editor. | `LocalSharing` — owner, or `?access=viewer`. |
| `CommentsService` | Threaded cell comments: `list / add / reply / setResolved / remove`. | `workbookComments` — stored in the workbook (undoable, saved with it). |
| `ImportExportService` | `importFile(File)` and `exportWorkbook(wb, format)` with a `FidelityReport`. | `files` — CSV/TSV/XLSX/JSON in the browser. |

## Operations (for collaboration and auditing)

All edits are `Op` values (`src/model/types.ts`): cell set, row/column size and
visibility, insert/delete rows/columns, sheet add/remove/rename/move, sheet
metadata (merges, rules, charts, filter, freeze, comments…), named ranges and
title. They are plain JSON. `Workbook.apply(ops)` returns the inverse ops;
`Workbook.applyRemote(ops)` applies collaborator ops without touching the
local undo history. A production collaboration adapter can transmit ops as-is
and add ordering/transformation on the server.

## Model and engine boundaries

- `src/engine` has no DOM dependency and reads data through `EngineSource`
  (`sheetCells`, `usedBounds`, `getName`, …). It can be reused server-side, for
  example to recalculate on import.
- `src/model` (Workbook, Sheet, commands) has no Svelte dependency.
- `src/render` draws from the model onto a canvas and is independent of Svelte.
- `src/ui` is the only Svelte layer.

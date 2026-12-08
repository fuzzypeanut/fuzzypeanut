# Architecture

```
src/
  model/      Pure TypeScript: types, defaults, geometry, text, charts, commands, history, serialisation
  render/     Svelte components that draw a slide from the model (same markup for editing, thumbnails, show, print)
  editor/     Editor state (store), user actions, menus, shortcuts, snapping, text measuring, metrics
  ui/         Workspace components: menu bar, toolbar, slide list, canvas, panels, dialogs
  show/       Slideshow controller, animation player, slideshow / presenter / preview components
  io/         PPTX, ODP and PDF readers and writers; format registry
  adapters/   Integration interfaces and the standalone (local) implementations
  samples/    Example decks
```

## Model

`src/model/types.ts` defines a serialisable document. Its main parts are:

- `Presentation`: size, theme, masters, layouts, slides, assets and guides.
- `Slide`: elements, background, notes, hidden flag, transition and animations.
- Five element kinds:
  - `shape` (a text box is a shape)
  - `image`
  - `line` (optionally a connector)
  - `table`
  - `chart`

Conventions:

- Every object has a stable string id from `uid()`.
- Units are CSS pixels at 96 dpi (1 px = 9525 EMU) and font sizes are points.
- Colours and fonts may refer to the theme (`theme:accent1`, `theme:heading`), so changing the theme restyles the deck.
- Images live once in `assets` as data URLs and are referenced by id.

## Commands, undo and redo

- **Commands.** Every change is a pure *recipe* in `src/model/commands.ts`. A recipe is a function that mutates an Immer draft (`addSlide`, `setGeometry`, `styleText`, `group`, `applyLayout` and so on). Recipes are unit-tested without a browser.
- **Running a change.** `EditorState.exec(label, recipe, {coalesce})` runs the recipe with Immer's `produceWithPatches`. It then:
  - re-routes attached connectors;
  - records the forward and inverse patches in `History`;
  - notifies listeners (autosave and collaboration).
- **Coalescing.** Steps of one gesture share a coalesce key, so dragging, typing, nudging and resizing become one undo step each. A dragged object is one step; a typing burst is one step until a pause of 1.5 s.
- **Undo.** Undo and redo apply the recorded patches. They cover objects, text (including while editing), slides, masters, layouts, theme and page size.
- **Text editing.** The text editor is a `contenteditable` whose markup comes from the model (`textBodyToHtml`). Each input event is parsed back into paragraphs and runs (`paragraphsFromDom`), so the model is always current. The DOM is never the source of truth.

## Rendering

- **DOM renderer.** `render/SlideView.svelte` draws a slide at its real size and scales it with a CSS transform. Shapes are inline SVG paths from `geometry.ts`; text is HTML. The same component is used for:
  - the canvas;
  - thumbnails (rendered lazily with `IntersectionObserver`);
  - the slideshow and presenter view;
  - previews and printing.
- **Selective updates.** Svelte keyed lists, together with Immer's structural sharing, mean an edit re-renders only the slides and elements whose objects changed.
- **Shared geometry.** Shape paths (`PathCmd[]`) and chart primitives (`chartPrims`) are renderer-neutral. The SVG, canvas (PDF) and ODP writers all use them, so charts and shapes look the same everywhere.
- **Slide styles stay separate.** Slides use only `styles/slide.css` and inline styles. App-chrome tokens (`styles/tokens.css`) never reach slide content, which is why the light and dark app themes cannot change a slide.

## Slideshow

- **Navigation.** `show/controller.svelte.ts` handles it:
  - the list of shown slides (hidden ones skipped);
  - build steps from `buildSteps()` (on click / with previous / after previous);
  - an automatic first step, going back fully built, and the end screen.
- **Playback.** `show/player.ts` plays transitions and effects with the Web Animations API, combined with each element's own rotation and opacity. It honours `prefers-reduced-motion`.
- **Presenter and audience windows.** The presenter view drives an optional audience window (`?mode=audience`) over a `BroadcastChannel`. The audience window loads the document from local persistence.

## Adapters (integration points)

`src/adapters/interfaces.ts` defines what a host application provides. The
editor talks only to these interfaces. `createLocalAdapters()` supplies
standalone implementations, and `configureAdapters()` swaps them before the
editor mounts.

| Interface | Standalone implementation |
| --- | --- |
| `PersistenceAdapter` (list/load/save/remove) | IndexedDB (`fp-presentations`) |
| `RevisionHistoryAdapter` (named versions) | IndexedDB |
| `CollaborationAdapter` (publish Immer patches, presence) | `BroadcastChannel` between tabs of one browser |
| `CommentsAdapter` | localStorage (no UI yet) |
| `SharingAdapter` / permissions | Owner-only stub; `?readonly=1` exercises the view-only path |
| `AssetStore` | Data URLs inside the document |
| `FormatHandler` (import/export) | PPTX, ODP, PDF, JSON (`src/io/formats.ts`) |

**Collaboration** sends the same Immer patches that undo uses. A remote change
is applied directly. Local undo history is cleared after a remote change,
because there is no operational-transform layer to rebase it. A server
adapter with ordering (`seq`) could add rebasing later.

There is deliberately no authentication, billing or backend code.

## Keyboard and clipboard

`editor/shortcuts.ts` routes keys by context:

- text editing;
- object selection;
- the slide list;
- dialogs and the slideshow, which handle their own keys.

The system clipboard carries objects and slides as
`application/x-fp-slides` JSON, plus plain text. That allows copy and paste
between tabs, and pasting images, text or image URLs from other programs.

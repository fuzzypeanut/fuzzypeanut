# Files reference for Office resource libraries

Use the Files content pane as the reference for equivalent Documents library chrome. Apply the common patterns through the public styling stylesheet and components during a coordinated adoption pass. The navigation work leaves both frontends unchanged.

| Pattern | Files reference | Documents follow-up |
| --- | --- | --- |
| Workspace and gutters | `.files-app` and `.files-main` in `components/files/web/files.css` fill the content area beside the contextual pane with `clamp(1rem, 2.6vw, 2rem)` padding. | Reconcile `.document-library` and its public layout wrappers in `components/documents/src/integration/native/Library.svelte`. Use the same content gutter, avoid a centered width cap, and align the header and results to the same edge. |
| Views and primary action | `.files-views` and `.files-new` place navigation and a single prominent creation action together. | Keep Personal, Recent, Shared, and Starred behavior. Align the view switch and New document affordance with Files on desktop. Preserve direct creation and keep Import secondary. On mobile keep the main action visible without duplicating it. |
| Search and sorting | `.files-toolbar`, `.files-search`, and `.files-sort` share a compact row with a flexible search capped at 26 rem and a consistent control height. | Align `.library-toolbar`, `.library-search`, and `.library-sort` with the same positions and responsive wrapping. Keep the existing Documents search clear affordance and sorting semantics. |
| List and grid | Files places its joined icon selector at the trailing edge and aligns row metadata and actions. | Adopt the same selector and table density for `.library-layout`, `.library-list-header`, and `.library-results`. Keep document thumbnails, pagination, and contextual actions. |
| Empty and feedback | `.files-empty` puts an icon, concise explanation, and applicable next action inside a bounded empty panel. | Align `.library-empty`, `.library-status`, and `.library-error` on the same typography and status treatment. Distinguish an empty library, no matches, and a request error. Show creation only where relevant. |

Retain Files-specific breadcrumbs, upload controls and storage indicators. Retain Office editing canvases and author-specific metadata. Compare authenticated populated, empty and filtered libraries at desktop and mobile widths before implementing or accepting the layout changes.

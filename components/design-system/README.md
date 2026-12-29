# FuzzyPeanut design system

The package version is independent of the Shell and the mount ABI. Import the CSS tokens once at the application root. Use `data-theme="light"`, `"dark"` or `"system"` on the root element and `data-density="compact"`, `"standard"` or `"comfortable"` for control density.

| Component | Usage |
|---|---|
| Button | An ordinary action or explicit primary form submit. Give icon-only actions accessible names. |
| Dialog | A native modal with an accessible title and focus restored to its opener. |
| Menu | A disclosure for secondary actions. The summary remains keyboard-operable when collapsed. |
| Tabs | Named tab set with arrow, Home and End navigation. Supply content in display order. |
| SplitPane | Two responsive workspace regions. Match semantic regions to their actual content. |
| Status | Status, loading, empty, success and error messages. Provide task-specific text. |
| Toolbar | A wrapping, labelled action group with native keyboard traversal. |
| Table | A captioned table with column headers and a row snippet. Supply row headers where meaningful. Supply `key`, unique for each row, when rows have actions and can change while the page is open. |
| Navigation and NavItem | Collocated navigation and footer actions. Supply a text label for each item and mark the current page with the active state. |
| PageHeader | A screen heading, optional context and optional action slot. Use it for application and administration pages. |

Open the authenticated Shell component catalog from Account → Developer tools to test the components with both themes and all densities. Preserve focus, readable status changes and reflow at narrow widths when composing custom controls.

The shared stylesheet provides the Shell frame, form rows and panels. Use semantic theme tokens for control, status and selection colors so a page works in light, dark and system themes. The compact, standard and comfortable settings affect control height and table spacing.


## Public CSS 0.3

Use the Shell-provided `tokens.css` when hosted. For a standalone reference load the package's `tokens.css` once in the document. `public.css` is the class layer and expects the semantic tokens. Svelte wrappers consume the same layer. The JavaScript mount contract and API SDK versions are independent.

| Pattern | Supported HTML |
| --- | --- |
| Workspace | Host supplies the mounting container. Use `section.fp-page` or `section.fp-library` as content, `.fp-pane-layout` with task navigation and content as its two children, or `.fp-focused` on a readable form/content block. |
| Header and toolbar | `header.fp-page-header` with a heading and `.fp-actions`; a labelled `.fp-toolbar` with native controls in DOM order. For a library use `.fp-library-toolbar` and `.fp-library-search`. |
| Navigation | `nav.fp-local-navigation` with named `a.fp-nav-item` and `aria-current="page"` on the active link. |
| Library | `ul.fp-library-grid` with `li.fp-card` items; retain real artifact previews and put actions in labelled disclosures. |
| Table | `.fp-table-wrap` around `table.fp-table` with a caption and scoped headings. |
| Forms | `form.fp-form`, `label.fp-field`, `input.fp-input`, `.fp-hint`, `button.fp-button`. Use `data-variant="primary"` for the leading action, `secondary` (the default) for an outlined action, `tertiary` for a quiet action and `destructive` for a destructive confirmation. Use `data-icon-only` with an accessible name for an icon-only action. Use native disabled state, `aria-pressed` for toggles, `aria-invalid` and a described error for invalid inputs. |
| Dialog and disclosure | `dialog.fp-dialog` with a named heading and `.fp-actions`; `details.fp-menu` with `summary` and an optional labelled action group. Use `showModal()` for modal behavior. |
| Feedback | `.fp-status` with `data-kind="info|empty|loading|success|error"`. Provide `role="status"` for updates, `aria-busy` while loading, and `role="alert"` for relevant errors. |

Semantic tokens are `--fp-color-{surface,canvas,sidebar,text,muted,control-border,divider,hover,selected,accent,on-accent,focus,danger,danger-surface,success,success-surface}`, `--fp-control-height`, `--fp-row-padding`, `--fp-radius`, `--fp-font-ui`, `--fp-font-size-body` and `--fp-space-{1,2,3,4,6,8}`. The root preserves 14 px at a browser default of 16 px. Light/dark/system appearance and density are inherited. Existing unprefixed variables remain compatibility inputs and legacy Shell markup remains available. Use these tokens for interface chrome. Document, cell and slide rendering retain the artifact model's own colors and type.

The `fp.public` layer provides low-priority, namespaced defaults. Scope application CSS to the app's own root. Give custom properties and keyframes an application-specific prefix. Keep overlays under the app mount and clean up app styles at unmount. Avoid styling the document root, Shell, other applications or authored content with chrome selectors. Scoping prevents ordinary collisions while signed admission remains the trust boundary. The 43rem narrow pane stack is a viewport fallback; small controls wrap naturally and tables scroll inside their wrapper.

For a resource library with contextual navigation, use `.fp-library-workspace` with `.fp-library-navigation` followed by `.fp-library`. Inside the content area, use `.fp-library-toolbar`, place `.fp-library-search` at the start, and keep view controls at the trailing edge. Use `.fp-library-empty` for a deliberate empty or no-match panel. These are additive Public CSS 0.3 conventions based on the existing Files pane.

The current pre-release contract is 0.3. Additive states or classes are documented in a compatible update. Keep existing aliases through the pre-release pilot. Once the first stable major ships, support the prior stable major for six months after a replacement and document the planned removal, with separately recorded security exceptions. The Registry admission rules are unchanged. The public styling reference is available within the Shell component catalog.

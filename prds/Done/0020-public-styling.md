# Public styling SDK and themes

Status: **Done** (definition of done, 2026-12-13). Public CSS 0.3, portable themes, theme import, organization branding and all seven migrated frontends are integrated at `5143173` and active in owner-dev ([evidence](../../docs/evidence/public-styling/owner-dev-integration.md)). Restricted K3s seven-application replacement parity, broader accessibility, performance and production qualification moved to [PRD 0061](../Todo/0061-foundation-release-qualification.md).

Owner-approved pilot on the existing design system. Production release remains blocked.

Continuation on `prd/public-styling` implements account and organization appearance and shared chrome adoption across the seven apps. The [continuation record](../../docs/evidence/public-styling/continuation.md) distinguishes the real signed Documents replacement, authenticated Shell qualification and the offline suite comparison. Controlled release integration and production qualification remain separate.

| Requirement | Acceptance evidence |
| --- | --- |
| Portable namespaced CSS | Classic HTML and Svelte use the same controls and inherit the Shell tokens at 320, 390, 768, 1440 and 1920 CSS pixels. Exercise light/dark and compact/standard/comfortable. |
| Preserve legacy applications | Existing unprefixed tokens, Shell structure and public mount stay compatible. Test nested theme previews and overflow. |
| Documents and developer catalog | Library behavior stays intact. Catalog exposes rendered examples, HTML/Svelte snippets, semantic tokens and local theme/density exploration. Review screenshots. |
| Signed framework-free example | Admit the signed fixture in a disposable deployment, open it through the Shell and exercise its filter and creation controls. |
| Theme phase | Review the next-increment persistence and branding contracts before implementation. Theme changes update mounted chrome and preserve authored content. |

## Theme phase design and acceptance

Keep the existing Shell appearance and density behavior during the pilot. Implement typed palettes and the resolver as a follow-up. Order built-ins, installed theme, organization policy and branding, permitted individual overrides, then protected integrity and accessibility constraints. Use validated color roles and bounded presets. Validate imported JSON at the boundary, reject unknown keys, CSS and remote references, and apply validation to the effective palette in both modes. Provide preview, export, reset and manual accessibility checks. Use the existing account settings mechanism where applicable, verify its ownership and revision semantics, and review any missing scoped setting contract before adding persistence. Re-resolve on organization change and test switching, restart and multi-device preference recovery. Keep arbitrary CSS and packaged assets separate. Preserve authored colors, font and dimensions across theme changes and export.

Deliver the theme phase in this order:

1. Extract one pure resolver and bounded theme schema. Model both palettes, a selected installed theme, explicit organization controls over individual roles, validated permitted user overrides and a protected fallback palette. Test invalid input, inaccessible color pairs, palette removal and denied overrides before exposing import.
2. Move effective chrome tokens to the applicable Shell boundary. Handle system appearance and organization changes without remount, clear stale org overrides and preview changes locally. Verify mounted plain HTML and Svelte examples, unchanged author canvases and exports, both palette modes and a safe reset when stored preferences are stale.
3. Add authorized persistent account and organization settings using existing service-owned settings patterns. The pilot found browser-local Shell appearance and density, but no verified account-scoped server contract for these values. Review a narrow independently testable contract if the existing mechanisms lack the needed read/write path. Use revision-aware writes and test concurrent changes, two devices, cross-org denial and withdrawal. Add no Registry admission field for styling without separate review.
4. Add approved theme import/export and organization branding UI after the validation and settings boundary passes. Export theme data without account or organization identifiers. Remain usable if a selected theme becomes unavailable. Verify no theme input triggers script execution, external loads or changes to artifact styles.

After the pilot, migrate Spreadsheets and Presentations library geometry, then Files library and pane styling in coordination with Claude. Adopt shared controls in Contacts, Calendar and Mail without changing their task panes or editors. Coordinate narrow layout and functional search, sharing and recipient work with Codex 1.

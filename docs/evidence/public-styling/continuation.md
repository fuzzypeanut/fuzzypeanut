# Styling continuation

Local development work from `8204c72`. Production release remains blocked.

## Appearance endpoints

- `GET /api/v1/session/appearance` returns an account-scoped revision and optional preferences. `PUT` accepts `{revision,preferences}`. The first revision is 0. A stale write returns 409. The session supplies the account. Gateway requires its own Origin for writes and signs the exact authority request with the dedicated `identity:appearance` scope. Identity checks the active session and owns the appearance table.
- `GET /api/v1/session/organization-appearance` requires `X-FP-Organization`. Authorization checks current organization membership, and Gateway confirms session eligibility for that organization.
- `GET|PUT /api/v1/admin/organization-appearance` uses Organization Profile permission on the Administration hostname. An update uses the existing organization revision and request ID header conventions. Authorization journals the actor and uses the organization policy row lock, revision precondition and scoped idempotency receipt.
- A portably exported palette has schema version 1, name, light and dark accent/foreground pairs, and an optional approved local font preset. Only six-digit hexadecimal colors and known font presets are accepted. Import is bounded to 4 KiB. Workspace chrome resolves built-ins, selected theme, organization policy and branding, then authorized user customization. Semantic focus, status and neutral surfaces remain protected.
- The existing Gateway session signer must have the new, narrow scope in a coordinated rollout. The source fixture and owner-dev projection generator declare it. No persistent credentials or trust projection was changed.

## Qualification

- **Signed Documents on Compose.** Registry verified both signatures and digests before restoration and replacement. A synthetic account authenticated through the Shell, mounted the signed baseline, and saved a witness document. The controller withdrew the old execution with retained data, reconciled the new exact-fence workload, and the separate activator admitted it. The same browser session reopened the witness through the real signed replacement. Its rendered text retained the same color and font when the Shell switched from built-in light to the Ocean dark palette. The Documents database, runtime image and schema revision remained the same inside the fixture. [Browser result](documents-and-branding-results.txt) · [Signed upgrade screenshot](documents-signed-upgrade-dark.png)
- **Theme security and persistence.** Portable parser tests reject unsupported properties, external resources, unrestricted CSS, invalid colors and oversized input. Signed Compose browser verification included a new browser context with no shared local storage and a reset to the default palette. Offline Chromium exercised the actual file input, rejection of an external font, live application, JSON download and reset without any outbound request. [Theme import results](theme-import-results.txt) A separate live Administration check verified organization branding, a stale-write conflict and isolation from another organization, and verified that a locked workspace suppresses individual palette overrides. [Compose results](theme-compose-results.txt)
- **Restricted K3s.** The signed framework-free example, authorization withdrawal, mounted theme switching and account preference checks ran through the restricted Shell Gateway and disposable Compose authorities. Temporary test-only subnets worked around Docker default address-pool exhaustion. The final Shell image was `sha256:cd4578c26ba8c3114e50fc0451a1759a62f17f5ca4cfe37311a77ea353df6a44`. The Documents retained-data workload replacement ran on Compose. [K3s results](theme-k3s-results.txt) · [Signed example screenshot](k3s-signed-framework-free-dark.png)
- **Compatibility and style isolation.** Chromium rendered all seven previously signed frontend entry assets in an offline Shell fixture with exact digest checks. The corresponding migration candidates were compiled and rendered with the same synthetic workflow data. The checks switched each mounted candidate between light and dark, then selected the Ocean palette and verified the inherited accent. Navigation disconnected the app root and left computed Shell chrome unchanged. The 56 candidate screenshots had no document-level horizontal overflow after constraining Files list columns to its content pane width. These replays verify the visual/browser surface. The signed fixture and Documents upgrade separately verify actual runtime admission and authorization. [56 before-and-after comparisons](continuation-comparisons/index.html)

| Signed disposable Documents release | Candidate digest | Frontend SHA-256 |
| --- | --- | --- |
| 1.0.0-dev.14 | `863e480d5a538ffee27f1d0a35608c83d32b7f8f0ab850399fd73f12ed433a0f` | `9980d42e8848ef1de5bbf46ac778e3141e520a869544e74b1cf0c9ae0899f124` |
| 1.0.0-dev.15 | `d55fcde57561303d03724058c8e1a28fb2e6d773ebc974f69723e31e18912863` | `884451ce36951cc7bafc9c142d3b5fe0e73a1cb44fb7ca5332a2af2ab7ca6501` |

Both packages used `registry.documents.test/documents@sha256:69f3b91b1975747d3469260f9ab81bb503b3a10b27cc4ea04959fbb726485b19`. The signatures and trust were disposable local fixtures. No package was published or admitted to persistent owner-dev.

## Adoption boundary

Each app migration is separately reviewable. Contacts and Calendar adopt shared workspace or feedback chrome around existing browse and scheduling patterns. Mail and Files use the shared button classes while retaining icon alignment and their distinct panes. Spreadsheets and Presentations move library workspaces, toolbar sizing and dialog framing to public classes. Their editor and artifact rendering remain outside these changes.

The [earlier pilot](README.md) remains separate. The [owner-dev integration record](owner-dev-integration.md) covers the subsequent signed rollout of the six remaining applications. Public distribution and production release remain pending.

# PRD LIC-01 — Licensing evaluation

Proposed owner decision gate for public distribution and licensing claims. Inventory platform, first-party apps, SDKs, templates, generated clients, dependencies, images, documentation, logos and trademark/white-label boundaries. Compare candidate permissive and copyleft arrangements with qualified review of redistribution, SaaS/hosting, linking and SDK usage, plugin isolation and proprietary/commercial plugin distribution, required notices and source obligations. Keep free core, independent business models, customer portability and private/public repositories explicit in the comparison. Record tradeoffs for contributions and long-term governance. Reconcile third-party dependencies and licenses for each distribution target, including models where applicable.

Acceptance is an evidence-backed recommendation, a distribution compatibility matrix, applicable legal review and explicit owner selection. No project license, trademark entitlement or legal compatibility is granted by this planning document. No runtime dependency, SDK charge or external licensing verification is part of the decision.

## Decision (2026-12-07)

The owner selected Apache-2.0 for all original FuzzyPeanut software and documentation. It allows unrestricted use by individuals, households, nonprofits, governments and businesses of any size, including in proprietary and commercial plugins, and it grants patents explicitly.

| Element | Decision |
| --- | --- |
| Project license | Apache-2.0, the unmodified text in [LICENSE](../../LICENSE), with a [NOTICE](../../NOTICE) file and REUSE SPDX annotations |
| Package metadata | `Apache-2.0` in every first-party npm, Cargo, Python, Helm and plugin manifest |
| Brand | Name, logo and favicons reserved ([TRADEMARKS.md](../../TRADEMARKS.md)) |
| Contributions | Developer Certificate of Origin 1.1 (`Signed-off-by`). No copyright assignment. |
| Plugins | Third-party plugin developers choose their own licenses. The SDKs and contracts are Apache-2.0. |
| Excluded | Dual licensing, commercial or enterprise-only features, noncommercial terms, custom software licenses, source-available licenses |
| Dependencies | See the [license inventory and compatibility review](../../docs/licenses/README.md) |


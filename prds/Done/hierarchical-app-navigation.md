# Hierarchical application navigation

The Shell groups independently admitted application links using an optional signed navigation declaration. Files is selectable and the three Office applications declare it as their navigation parent. Share no authorization, capabilities, routes, or runtime dependencies through this declaration.

| Acceptance | Verification |
| --- | --- |
| Existing manifests remain valid. Reject unsupported declaration versions, malformed IDs, self-parenting and declarations on nonlaunchable packages. | Manifest schema and Registry validation |
| A parent must be currently visible and launchable in the same authorized organization catalog. Discard cyclic paths. | Gateway graph tests and authenticated catalog qualification |
| Preserve direct links, history, parent selection, keyboard disclosures, screen-reader labels and responsive navigation. | Desktop and mobile browser cases |
| Persist explicit expansion by account and organization. Reveal active descendants automatically. | Reload and deep-link browser cases |
| Record Files-based library alignment without changing application frontend code. | Visual implementation notes |

[Verification and visual review](../../docs/evidence/hierarchical-navigation/README.md)

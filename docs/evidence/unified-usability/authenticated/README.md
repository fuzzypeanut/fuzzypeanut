# Fresh authenticated usability baseline

Approved main f29e281. Disposable Compose deployment with freshly created synthetic accounts and signed Documents 1.0.0-dev.14. Chromium inspected the library and editor at 1440 × 900 and 390 × 844 in both themes. The screenshots contain only disposable synthetic workspace data. The preliminary evidence covers additional applications. This fresh run exercised Documents and the workspace Shell.

In both themes at 390 pixels wide, the expanded sidebar used 190 pixels and the editor started at y=421. At desktop width the editor began at y=295. No horizontal page overflow was measured in either viewport. The sharing dialog requested a platform account ID from the document owner.

## Corrected Shell

The signed Documents module and its synthetic record were reused. Only the disposable app-origin Shell container changed. The Docker Shell build passed TypeScript/Svelte checks and Vite production compilation. The check reported the existing authenticator canvas accessibility warning.

| Viewport | Sidebar before | Sidebar after | Editor content starts before / after |
| --- | ---: | ---: | ---: |
| 390 × 844 | 190 px | 57 px | 421 / 288 px |
| 1440 × 900 | 851 px | 851 px | 295 / 295 px |

Both themes produced the same measurements. Browser checks opened the document from its library, exercised disclosure by keyboard, exposed the organization picker, closed with Escape and restored disclosure focus, entered Account by keyboard, and returned to Documents through expanded navigation. The shell left no horizontal page overflow in the tested widths. Screenshots were retaken after library rows and editor content loaded and inspected in both themes.

The two app-specific Shell icons compiled in the tested build. Files and Spreadsheets were outside this disposable signed deployment, so their live navigation rendering and application workflows still require targeted verification. Sharing picker implementation awaits the proposed discovery contract. Dialog harmonization and equivalent library, toolbar and search improvements remain open for independently verified application changes. The sharing baseline exposed raw IDs and Documents editor-side sharing uses different primary action styling from the library. Preserve each application's existing role definitions and search scope during harmonization.

Persistent owner-dev and other worktrees were outside the verification deployment. No application data from owner-dev was used.

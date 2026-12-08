# Signed visual review

For the revised Calendar screenshots, open the [Calendar workspace review](../calendar-workspace-review/index.html).

[Open the before-and-after comparison](index.html) for all seven apps at 1920 × 1080, 1440 × 900, 768 × 1024, and 390 × 844 in both light and dark themes. Each image links to the original capture. [Desktop Calendar actions](after/calendar-management-1440.png) and [mobile Calendar actions](after/calendar-management-390.png) show the grouped commands.

Before images come from actual signed owner-dev releases through its authenticated workspace. After images come from authenticated, independently signed candidates at 68361d3 in disposable Compose, with the approved backend images and actual services. Both use synthetic accounts. The deployments have separate data and policy settings, so compare the chrome rather than resource counts or enabled integrations.

The correction uses existing public control variants at Calendar action call sites and adds shared appearance, focus, size, and action hierarchy rules in the public stylesheet. New event leads the date toolbar. Scheduling and calendar management commands stay available through labeled groups. The mobile layout puts the calendar grid ahead of secondary controls. Documents and Files use the same resource-library workspace, gutters, toolbar, and feedback patterns. Contacts, Mail, Spreadsheets, and Presentations receive shared control or feedback updates. Intentional exceptions include the calendar grid, mail reading panes, Office editing canvases, and authored formatting.

All 56 after captures passed the visible landing-screen checks for native outset buttons and document-level horizontal overflow. The [computed style observations](after/control-audit.json) record the measurements. The [signed browser run](visual-browser-matched.log) verified exact active asset digests, authenticated API access, Calendar's primary action, quick-create dialog, grouped commands and focus return, and Documents' keyboard tabs, grid mode and clear search.

The [Calendar regression](calendar-regression.log) exercised scheduling interactions and optional integration behavior. The [Documents regression](documents-regression.log) passed 50 tests. The seven frontends and Shell built with pinned Node tooling. Existing Spreadsheets and Shell warnings remain.

These captures qualify signed Compose landing surfaces and the named interactions. Exhaustive dialogs, populated content scenarios, screen-reader testing, and Restricted K3s visual verification remain outside this evidence. The visual release awaits owner review.

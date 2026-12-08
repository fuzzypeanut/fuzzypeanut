# Calendar control review and suite remediation

## Deployed artifact diagnosis

The read-only owner-dev Registry lookup identified Calendar `1.0.0-dev.12`, candidate `sha256:c02b90aec906cc897e9e7250a67b9611de032afb7788c67a0163add5108845eb`. Its admitted module digest matched the retained release bytes at `sha256:08d36077ea921b5dd30a51054a5c16a65b8e2593f5c53e642ff72237558a5b6e`. The Shell CSS came directly from the running loopback HTTPS service and hashed to `94f5caeff623e87af99b7e410c7f6e9cca180f9ef89b79f24f93ee5fbc7ebe3e`.

Network-disabled Chromium mounted the exact deployed Shell and Calendar bytes with synthetic authentication and empty calendar API responses. It reproduced the crowded layout. The exact owner browser session remains to be checked to determine whether it received and applied the same stylesheet.

- **New event** included the shared button class and primary variant. The public layer applied a 30 px height and theme accent fill.
- **Working hours, Scheduling assistance, Invitations, New calendar, Import calendar, Export calendar, Subscriptions, Connected devices, Today and previous/next period** included the shared button class. They measured 30 px and received a one-pixel themed border and themed surface. Calendar selectors did not override those properties in the replay. The controls retained `appearance: auto`. The uniformly outlined treatment and stacked placement obscure their different roles.
- **Previous/Next month** lack the public button class. Calendar's scoped button rule makes them transparent and borderless at 23 px. Inspect the direct calendar sharing buttons and visibility checkboxes as well as both date navigators. Grid slots and resize handles retain their specialized interaction and geometry.
- The mobile action stack pushed the date toolbar and visible schedule down the page. Occasional management actions belong in a separate group.

[Computed styles](calendar-computed.json) · [Desktop light](calendar-before-1440-light.png) · [Desktop dark](calendar-before-1440-dark.png) · [Mobile light](calendar-before-390-light.png) · [Mobile dark](calendar-before-390-dark.png)

## Remediation after interoperability

| Priority | Work | Acceptance |
| --- | --- | --- |
| 1 | Extend the existing Public Styling SDK button contract and Svelte Button together. Define primary filled, secondary outlined, tertiary quiet and destructive styles. Include consistent icon controls, radio and checkbox treatment, and keyboard focus. | Inspect real computed control styles, cascade and hover, focus, disabled, pressed and destructive states in all seven applications. Remove unintended native controls. |
| 2 | Place a prominent New event action first. Keep Today and period navigation in one compact date toolbar and use shared quiet icon controls for the mini-calendar. | Verify action hierarchy and keyboard, touch and pointer operation. Preserve the editor and scheduling grid. |
| 3 | Group calendar creation, import, export, subscriptions and connected devices under an accessible Manage calendars menu or settings group. Group working hours and scheduling assistance by scheduling task. Keep invitations easy to find. | Preserve permission gates and existing workflows. Verify menu focus, Escape and focus return. |
| 4 | Address library consistency and audit every native application's controls, layout and status states. | Compare equivalent workflows for spacing, alignment, typography, iconography, action hierarchy and navigation at 1920 × 1080, 1440 × 900, 768 × 1024 and 390 × 844 in both themes. |

Capture matched before-and-after screenshots through actual authenticated signed deployments with synthetic data. Include keyboard workflows and the owner-reported environment. Check computed control styles and actual functions alongside palette inheritance. Preserve authored content styling. The captures above are diagnosis evidence, and after captures await the authorized remediation. Cosmetic work does not gate GitHub source publication.

# Live plugin lifecycle screenshots

These Chromium captures come from the live AMD64 Compose controller verification. The installed application is a signed test fixture. The protected harness provisions its credentials, and the running reconciliation and readiness watchers deploy and activate it. All captures show rendered Shell pages. The evidence directory contains screenshots and excludes session files, credentials, and controller configuration. [Reproduction and results](../../../../docs/verification-prd-0004.md#unattended-browser-requested-plugin-lifecycle)

The captures record the interface at `53b26c3`. The subsequent release workflow adds signed package names and permission descriptions, expandable technical details, and the same-origin frontend consent explanation. [Release workflow verification](../../../verification-prd-0004.md#native-plugin-upgrade-rollback-and-re-enablement)

| Step | Light | Dark |
|---|---|---|
| Signed plugin admission | [Light](screenshots/01-signed-plugin-admission-light.png) | [Dark](screenshots/01-signed-plugin-admission-dark.png) |
| Plugin details and publisher | [Light](screenshots/02-plugin-details-and-publisher-light.png) | [Dark](screenshots/02-plugin-details-and-publisher-dark.png) |
| Permission review and frontend trust | [Light](screenshots/03-permission-review-and-frontend-trust-light.png) | [Dark](screenshots/03-permission-review-and-frontend-trust-dark.png) |
| Installation confirmation | [Light](screenshots/04-installation-confirmation-light.png) | [Dark](screenshots/04-installation-confirmation-dark.png) |
| Installation progress | [Light](screenshots/05-installation-progress-light.png) | [Dark](screenshots/05-installation-progress-dark.png) |
| Successful activation | [Light](screenshots/06-successful-activation-light.png) | [Dark](screenshots/06-successful-activation-dark.png) |
| Installed application in the workspace | [Light](screenshots/07-application-in-workspace-light.png) | [Dark](screenshots/07-application-in-workspace-dark.png) |
| Plugin lifecycle management | [Light](screenshots/08-plugin-lifecycle-management-light.png) | [Dark](screenshots/08-plugin-lifecycle-management-dark.png) |

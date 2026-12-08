# Manual screen-reader qualification

**Outstanding.** A person using an actual screen reader must execute and record this procedure. Automated browser checks provide evidence for roles, focus and reflow.

Use the disposable Compose browser fixture data. From a workstation with NVDA and Chromium, or VoiceOver and Safari, open the application and administration origins with trusted test TLS. Use distinct authorized and ordinary fixture users. Record OS, browser and screen-reader versions, zoom, theme, and one result per task. Keep recordings and logs clear of credentials, recovery codes and session cookies.

| Task | Expected result |
|---|---|
| Open the sign-in page and navigate with Tab | The skip link reaches main content. Fields announce their labels and the verification requirement. Test invalid credentials and verify that the error is announced once and the form remains operable. |
| Sign in and select another organization using the keyboard | The current organization and application navigation landmarks are clear. Available destinations change. An unavailable destination has a meaningful status. |
| Open a signed application and follow its internal link | The current destination and application toolbar are discoverable. Back and Forward preserve the view. Collapse navigation and confirm the labels remain available to the reader. |
| Use the separate administrative origin | Group rows, action buttons and the audit table announce headings and row context. An ordinary user cannot operate the protected controls. |
| Open the group removal dialog and cancel with Escape | The dialog title and actions are announced. Focus remains in the dialog while open and returns to the opener after cancellation. |
| Open Account → Developer tools → Component catalog | Tabs announce selection and move with arrow keys. The example dialog announces its title and returns focus. Work through the actions with keyboard input. |
| Repeat a task at narrow width, 200% text scaling, high contrast, and in dark mode | Essential content and status text remain readable, operable and in a predictable focus order. |

Store dated observations alongside the browser evidence. File discrepancies against the PRD instead of marking the manual gate passed.

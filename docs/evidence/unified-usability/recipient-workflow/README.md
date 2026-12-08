# Resource-scoped recipient discovery in signed Documents

Chromium exercised the actual signed Documents 1.0.0-dev.20 candidate through a loopback application Gateway on disposable Compose. The application, Authorization, Identity, native sign-in, Registry, controller and PostgreSQL used fresh synthetic accounts and independent disposable state. The browser had no direct permission to reach the private broker. The controller workload credentials were fixture-provisioned.

Two authenticated users exercised individual and group sharing. A separate signed-out context was denied. The account owner searched by name, published email and published username. Two matching display names appeared with different usernames. Grant resolution displayed the authorized person and group labels. A recipient could load the document while a grant applied and could not search the owner's directory for that resource. A foreign organization header, a browser request to the private broker route and signed-out discovery were denied. With the individual grant removed, group membership alone provided access. Removing that membership withdrew access. Suspending another account after the owner had selected it prevented a grant and removed it from subsequent results.

The first authenticated narrow dark capture exposed a Documents-specific inheritance defect. The editor's private dark tokens are attached inside its editing workspace, while the old sharing modal renders as a sibling. The replacement uses the existing shared Dialog and Button controls and Shell tokens.

Documents 1.0.0-dev.22 uses the shared Dialog. Authenticated Chromium opened it by keyboard at desktop and mobile widths, searched the live directory, displayed existing grant labels, and restored trigger focus on Escape. Browser computed styles and actual screenshots confirmed light and dark Shell colors. Documents 1.0.0-dev.23 additionally disables Share until the document is loaded and was active in the final combined browser run.

## Application coverage

| Application | Implemented | Verification |
| --- | --- | --- |
| Documents | Owner sharing search, existing labels, recipient eligibility, and shared themed dialog | Actual signed Compose browser workflows and both-theme visual checks |
| Calendar | Owner or manager search, safe grant changes, and existing permission levels | Signed Compose browser manager delegation, named account and group grants, withdrawal and non-manager denial |
| Mail | Mailbox owner search and checked individual/group grants | Signed Compose browser connection to synthetic TLS mail, named reader grant, non-owner denial and removal |
| Files | File/folder owner search and checked viewer/editor grants | Signed Compose browser folder creation, labeled viewer grant, non-owner denial and removal, and live Files icon |
| Spreadsheets | Workbook owner search and checked viewer/commenter/editor grants | Signed Compose browser workbook creation, reader access, named grant removal and live Spreadsheets icon |
| Presentations | Presentation owner search and checked viewer/commenter/editor grants | Signed Compose browser file creation, commenter grant, resource denial and grant removal |
| Contacts | Address books use private or whole-organization viewer/editor access. There is no person/group grant form. | Individual and group book sharing would change the access model and the CardDAV authorization surface. |

All six existing person-and-group grant workflows were tested against signed applications through the authenticated Gateway. The existing authenticated mobile Shell capture is separate from the per-application sharing runs. Both distinct application icons were observed live.


Files used a disposable S3-compatible service on a private approved egress network. Mail used a private synthetic TLS IMAP/SMTP server. The browser evidence excludes mail connection credentials. The fixture initially paired the apps with a Registry that omitted workload inputs. The input-aware Registry, the matching controller and Gateway, normal fence cleanup and the exact signed image binding resolved the mismatch. Changing the disposable publisher trust invalidated the older fixture integration fences. Persistent owner-dev was outside these operations.

## Final integrated browser verification

Chromium from `mcr.microsoft.com/playwright:v1.65.2-noble` ran against six signed candidates enabled in one synthetic organization on isolated Compose. At 1440 and 390 CSS pixels, in light and dark themes, it verified keyboard operation of the compact Shell and exercised search, clearing and list/grid switching in Documents, Files, Spreadsheets and Presentations. The final signed Presentations candidate kept the library tabs on one line at 390 pixels and applied the shared canvas color in both themes. The evidence includes the before and after screenshots. [Browser results](compose-libraries-browser.txt) · [Library screenshots](libraries/)

A subsequent live directory policy run hid email and username search and confirmed name fallback, exclusion of a private member, page sizes of ten and one, and rejection of a cursor reused with a different query. [Directory results](compose-directory-browser.txt)

The final Calendar change excluding the calendar owner from manager autocomplete passed the pinned Rust tests after the signed browser run. The signed run covered manager discovery authority and revocation. This evidence covers private development on Compose. Workload credential provisioning and production release qualification remain separately tracked.

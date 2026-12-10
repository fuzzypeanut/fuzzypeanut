# Named Contacts address-book sharing

Owner-approved follow-up to unified workspace usability integration. Existing private and organization-wide address-book modes remain supported.

The owner has full control of an address book, including sharing and deletion. Editors can create, modify and delete contacts. Viewers can read contacts. Private books remain owner-only unless the owner explicitly grants access to a person or group. Organization-wide access remains an explicitly configured address-book setting.

Use the existing Authorization group and recipient-discovery contracts. Store resource grants in Contacts-owned storage against stable canonical account or group IDs. Check resource ownership before discovery or grant management. Recheck recipient eligibility when saving grants and live group membership when serving a shared address book. Keep the connected-device credential scoped to the canonical account, organization, protocol and selected books.

| Acceptance criterion | Required evidence |
| --- | --- |
| Owners discover, grant, change and remove individual or group access by human-readable label. Editors and viewers cannot manage grants or delete the book. | Authenticated browser workflows with owner, editor, viewer and unrelated accounts, duplicate names and cross-organization denial. |
| Editors can create, change and delete contacts. Viewers can read them. Revocation or group withdrawal promptly removes access. | Browser and server authorization tests, including suspended accounts and stale selection. |
| CardDAV observes equivalent current book permissions and cannot bypass browser authorization. | Scoped-device DAV discovery, read, write and delete checks before and after grant removal, group withdrawal and account suspension. |
| Existing private and explicitly configured organization-wide modes keep their current behavior and data. | Retained-data upgrade and browser/DAV regressions using existing books and connected-device credentials. |

This work is separate from the current usability rollout and does not change tracked CardDAV protocol, client or production qualification.

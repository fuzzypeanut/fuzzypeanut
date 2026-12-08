# Import contacts from another application

In Contacts, open **Manage Contacts**, then **Import or export**. Choose a source guide and a writable destination address book. Select a CSV or vCard file. For CSV, match the destination fields to columns. A display name or at least one name component is required. Review the contact details and possible duplicates, then choose whether to skip those matches or import them separately. Contacts applies changes after you confirm.

Imports accept up to 100 contacts and 512 KiB per file. For larger books, export smaller sets. Existing destination records stay intact. A repeated vCard UID within the destination book is skipped, even when its source name changed. CSV conflict suggestions use the display name and primary email. Manage photographs in the contact editor.

- Use a vCard from iCloud Contacts or the iPhone Contacts list export. [iCloud export](https://support.apple.com/guide/icloud/import-export-and-print-contacts-mmfba748b2/icloud) · [iPhone export](https://support.apple.com/en-gb/guide/iphone/iph075ddebf2/ios)
- Use the VCF file export on Android or export CSV or vCard in Google Contacts on a computer. [Android export](https://support.google.com/contacts/answer/7199294?co=GENIE.Platform%3DAndroid&hl=en) · [Google Contacts export](https://support.google.com/contacts/answer/7199294/export-back-up-or-restore-contacts-android)
- Use the Contacts CSV export in Outlook or Microsoft 365. Individual Outlook versions have their own export workflow. [Outlook export](https://support.microsoft.com/en-us/outlook/people/import-or-export-contacts-in-outlook-using-a-csv-file)
- For another CardDAV service, export the address book as vCard from that service or a client already configured for it.

## Direct provider qualification

The current wizard reads files locally. Direct provider imports and recurring synchronization remain separate work. Owner-dev remains on loopback. Connecting a client on another device requires a separately authorized deployment and client qualification.

| Direct import | Registration and applicable boundary |
|---|---|
| Google People | An approved Google Cloud OAuth client, People API enabled, registered exact redirect URI, explicit user consent with `https://www.googleapis.com/auth/contacts.readonly`, and approved HTTPS destinations for authorization, token exchange and the People API. Qualify pagination against a registered account. [People API](https://developers.google.com/people/api/rest/v1/people.connections/list/) |
| Microsoft Graph | An approved Microsoft Entra app registration and exact redirect URI, with delegated `Contacts.Read` for the signed-in account. Use the organization's consent policy and approve the identity and Graph destinations. Qualify default and selected folders and continuation URLs using real accounts. [Graph contacts](https://learn.microsoft.com/en-us/graph/api/user-list-contacts?view=graph-rest-1.0) |
| Remote CardDAV | Approve the source HTTPS origin and its certificate trust. Use source-scoped credentials. Require bounded discovery, address-book listing and retrieval with the platform's destination policy and credential isolation. Qualify against a real remote implementation before advertising support. [CardDAV contract](https://www.rfc-editor.org/rfc/rfc6352.html) |

Sign-in provider credentials remain scoped to authentication. Contact migration consent and credentials belong to the import operation. Provider read access, remote address-book choice, safe pagination and preservation of source contacts need direct verification before the corresponding workflow is available. [FuzzyPeanut egress requirements](../../docs/security.md)

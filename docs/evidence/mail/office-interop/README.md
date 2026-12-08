# Signed Mail, Files and Office interoperability

One isolated Compose run of `components/mail/tests/signed/files-interop.sh` with the five signed applications in one organization. Documents, Spreadsheets and Presentations were activated first, then Files, then Mail ([bindings](bindings.json)). Authorization's recipient broker admitted the Files and Office workloads. A second synthetic member was created and enrolled through the administrative Shell, and office-team group membership was withdrawn live through Authorization's operator interface. Synthetic identities, mail and content only. Exit 0, 32 PASS lines plus mailbox checks: [results](qualification.txt).

- **Supported formats:** each provider advertises exactly one editable native export format ([formats](provider-formats.json)): Documents `.fpdoc`, Spreadsheets `.json` and Presentations `.fpslides`, each up to 8 MiB. Unsupported formats are refused with `415 UNSUPPORTED_FORMAT`.
- **Office copies:** a document and a presentation from their provider tabs, and a workbook through a Files link ([picker](office-01-attach-copies.png)). Each SHA-256 matched the provider's published digest, a fresh provider export and the recipient's IMAP mailbox. Sending created one submission and gave the recipient no access to any original.
- **Save to Files:** the recipient saved a received Office copy twice, and the second copy was numbered. Both copies had identical digests.
- **Transfer-time withdrawal:** revoking an individual Documents grant before the first export chunk, and withdrawing group membership between the two chunks of a group-shared workbook, refused the transfer. Mail kept nothing.
- **Link privacy:** a shared folder showed the member only Files aliases marked Not available ([screenshot](office-02-unavailable-links.png)). No title appeared in listings, search or page text before any grant, after both withdrawals or after in-page navigation. Requests naming another organization were denied without metadata, and link content was `404 NOT_FOUND`.
- The earlier Mail and Files scenario ran in the same environment: Attach from Files, a file trashed between listing and transfer, and Save to Files ([attach](interop-01-attach-from-files.png), [saved](interop-03-saved.png)).

Restricted K3s for this combination is not done.

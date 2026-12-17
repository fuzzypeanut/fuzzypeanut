# Persistent owner development installation

This local installation uses Compose project `fuzzypeanut-owner-dev`. It runs the workspace and administrative Shells, native credentials, Identity, Authorization, Audit, Registry, PostgreSQL, and the private controller and activator. The original signed Calendar conformance fixture is retained in its own organization. The native Calendar is a separate signed application installation.

| Surface | Local URL |
| --- | --- |
| Application Shell | [https://fp-app.localhost:18443](https://fp-app.localhost:18443) |
| Administrative Shell | [https://fp-admin.localhost:18444](https://fp-admin.localhost:18444) |

The two HTTPS listeners bind to `127.0.0.1`. The private PostgreSQL, authority, Registry and workload listeners have no host port. Modern browsers typically resolve both `.localhost` names to loopback. If local name resolution requires entries, add `127.0.0.1 fp-app.localhost fp-admin.localhost` to the operating system hosts file and keep both browser URLs as shown. In the browser or operating-system trust store, import only `components/deploy/.secrets/owner-dev/development-ca.crt` as a trusted website CA. In Firefox this is under Settings, Privacy & Security, Certificates, View Certificates, Authorities. Keep the CA private key in the ignored development directory. Prefer importing the CA only into a dedicated local development browser profile when available.

## Existing owner authenticator

Run `bash components/deploy/owner-dev.sh qr` from the repository root in a private terminal. Scan the displayed QR with your authenticator, then clear the terminal and its scrollback. The renderer uses the existing key offline and keeps container logging disabled.

## First sign-in for legacy installations

1. Use login name `owner-admin`.
2. Read your generated password locally from `components/deploy/.secrets/owner-dev/credentials/password`. Add an authenticator entry using the QR command above. The Base32 key is available in `credentials/authenticator-key` for manual entry.
3. Sign in at the administrative URL. Select `owner-development` if prompted. Use a **fresh code from the next time interval** at the application URL because both origins share the same replay-resistant local credential.
4. Keep the recovery codes in `credentials/recovery-codes` private. Use the normal account panel to change the password, rotate recovery codes or enroll a passkey. Once setup is complete, retain the new credentials in your password manager and securely store the recovery codes.

## First sign-in for new installations

A newly bootstrapped installation creates a one-time `credentials/enrollment-invitation` instead of generating a password or authenticator key for the owner. At the administrative URL, select **Use an enrollment invitation**, use that file's code, and choose your own password. Scan the QR or use the manual setup key, verify the authenticator, save the recovery codes, then sign in. The invitation expires after one hour.

If the administrator's authenticator, password or recovery codes are exposed or lost, and signing in to replace them (**Account → Local credentials → Replace authenticator**) is not possible, run `bash components/deploy/owner-dev.sh recover-administrator`. Pass the account ID if the policy names more than one member. First verify the owner independently. The command contains the account: it revokes every session and device credential and retires the old password, authenticator, recovery codes and passkeys. It then writes a one-hour, single-use recovery invitation to `credentials/enrollment-invitation`. The owner enrolls with it as above. The canonical account, its administrator role, memberships, data and grants are kept, and each step is journaled and sent to Audit. A rerun after an interruption completes the remaining steps.

Browser session cookies are host-only. The protected, one-time `bootstrap` command provisions the canonical development account and issues its invitation. Successful browser enrollment grants the protected account administrator role. The local development PostgreSQL volume, verified artifacts, generated TLS inputs, and account data persist across stop, start and updates. Disposable fixtures use different names and directories.

## Operate from the dedicated owner-dev checkout

Use a dedicated checkout of approved local main for this installation (for example
`~/fuzzypeanut-owner-dev`; substitute your own path).
The secrets and persistent runtime configuration remain in their existing private
directory. Use the same absolute path for every lifecycle operation.

```bash
cd ~/fuzzypeanut-owner-dev
export FP_OWNER_DEV_SECRETS_DIR="/absolute/path/to/private/owner-dev"   # the existing private directory
bash components/deploy/owner-dev.sh health
bash components/deploy/owner-dev.sh start
bash components/deploy/owner-dev.sh stop
bash components/deploy/owner-dev.sh status
bash components/deploy/owner-dev.sh logs app admin identity fp-auth admin-auth authorization audit registry controller activator
bash components/deploy/owner-dev.sh update
```

PostgreSQL mounts the private installation's `postgres-config/` files. Those
files were copied byte-for-byte from the running installation before one
container replacement. The same PostgreSQL volume and database cluster were
retained. A repeated Compose up left that container in place. Back up the
installation before changing any of these files. A separate Compose project
continues to host synthetic Mail. Stopping the test service clears its in-memory
mailboxes.

The update command builds local component images from the current checkout. It stops application services after successful builds, takes a restricted PostgreSQL backup under the ignored `backups/` directory, runs the existing component migrations, and starts the same project. Builds limit Rust compiler parallelism to `FP_CARGO_JOBS` (default 2), so a small or shared host stays responsive; raise it on a dedicated machine. When the Docker buildx plugin is installed, Rust builds share one Cargo registry and target cache between components, so third-party crates are downloaded and compiled once rather than once per image; `docker builder prune` reclaims it together with the rest of the host's build cache. Review migration compatibility before running it. Keep database backups and private keys off shared folders and out of Git. The seeded Calendar is independently signed and stays on its staged digest across a platform update. The stop and start commands also handle that named development workload.

This is controlled local development. The dedicated controller has Docker daemon access for its owned test workload. No web service or activation worker receives the socket. Calendar workload credentials are manually provisioned for the exact fence. Keep all data synthetic, keep exposure on loopback, and retain the existing [production security obligations](../../docs/security.md). Server certificates have 90-day development validity. Reissue them under the local CA before expiration.

## Unified workspace

Open [FuzzyPeanut](https://fp-app.localhost:18443/apps/owner-contacts/org.fuzzypeanut.contacts)
and sign in as `owner-admin`. **Owner contacts** is the primary development
organization. Its Shell navigation opens Contacts, Calendar, Documents, Mail, Spreadsheets,
Presentations and Files without changing organizations. The original Calendar, Documents and Mail
organizations still provide access to their existing data. Calendar and
Documents records in those organizations have not been copied. The shared
workspace starts with its own Calendar and Documents records and a separately
connected synthetic Mail account.

Contacts `1.0.0-dev.20` uses the exact dev.19 application artifacts with a new
release version, corrected SDK declarations and a new publisher signature.
Contacts and its connected-device records remain in place.

### Before replacing a signed workload

Verify the intended replacement with the current Registry and trust store before
withdrawing the active release. Preflight the signed package, SDK compatibility,
local image availability, scoped permissions, and connected inputs. Verify the
recovery package is currently admissible and the required backups are readable.
Use the retained-data lifecycle for a stateful reinstall. Under the current
Registry generation contract, approve the entire desired app set first and
reconcile the primary workspace at one final generation. Recheck the exact
fences and optional capability bindings after any future approval change.
Keep backups and publishing keys private.

## Native Calendar

Open [Calendar in the unified workspace](https://fp-app.localhost:18443/apps/owner-contacts/org.fuzzypeanut.calendar). The [original Calendar organization](https://fp-app.localhost:18443/apps/owner-calendar/org.fuzzypeanut.calendar) retains its records. Use **New event** for quick creation. **More options** opens the full editor.

Calendar `1.0.0-dev.3` adds multiple calendars, recurrence, search, sharing and event privacy. It uses the existing app-owned Calendar database on the persistent PostgreSQL volume. The operator used the Registry's retained-data lifecycle to replace the stateful dev.2 release. The signed bundle runs at the qualified OCI digest with fresh exact-fence workload credentials and a separately admitted Audit signer.

Authorization reads the private `authorization/group-admission.json` through the existing owner-dev runtime mount. Calendar group checks are admitted only for the `owner-calendar` organization, the `personal` application route, and the stable `calendar-review` group ID. The group starts without members. An authorized organization operator can assign members, and Calendar managers can grant calendar permissions to the group by its ID. Authorization checks current membership on each request.

The Audit listener is reachable on the private connected network. Both Shell ports use loopback. Use the approved main checkout for future owner-dev lifecycle commands. The manual signing and credential provisioning requirements remain in force for this private controlled-development deployment.

### Calendar interchange and devices

Use **Import calendar** to preview an ICS file and **Export calendar** to
download an authorized calendar. **Connected devices** issues an individual
CalDAV credential for the calendars you select after reauthentication.
Revoke that device in the same dialog. CalDAV writes are available for
calendars you own. Shared and externally subscribed calendars support reads
subject to Calendar permissions. The deployment currently approves no
external ICS destinations.

### Review email invitations

Calendar `1.0.0-dev.10` and Mail `1.0.0-dev.3` use the same unified organization.
Use only the existing synthetic mailboxes. Your workspace login grants
application access. The synthetic mailbox passwords are separate and remain in
the private owner-dev `mailtest/accounts.json` file.

1. In [Mail](https://fp-app.localhost:18443/apps/owner-contacts/org.fuzzypeanut.mail),
   connect `alice@example.test` and `bob@example.test` if they are absent.
   In [Contacts](https://fp-app.localhost:18443/apps/owner-contacts/org.fuzzypeanut.contacts),
   save a contact for Bob. Type Bob’s name in Mail’s **To** field to verify
   autocomplete.
2. In [Calendar](https://fp-app.localhost:18443/apps/owner-contacts/org.fuzzypeanut.calendar),
   choose **New event**, then **More options**. Add Bob using **Attendee email
   or name** and save. Reopen the event, choose **Check Mail accounts and
   delivery**, select Alice, and choose **Send invitations**. The accepted
   status means the SMTP submission server accepted the message. Bob’s Inbox
   confirms receipt.
3. In Bob’s workspace, sync the Mail Inbox. In Calendar, open **Invitations**
   and choose **Check Mail Inbox**. Open the invitation, choose **Add to
   Calendar**, then **Accept**, **Maybe**, or **Decline**. In Alice’s workspace,
   sync Mail and open the RSVP message. Reopen the original event in Calendar
   and choose **Check email replies**. Bob’s response appears with the
   **unverified email** label.
4. Edit and save the meeting, reopen it, check Mail again, then choose
   **Send update**. Reopen the event to send a cancellation using **Send
   cancellation**. Check Bob’s Inbox for each message.

## Contacts Starter

Open [Contacts](https://fp-app.localhost:18443/apps/owner-contacts/org.fuzzypeanut.contacts) using your existing workspace credentials. If opening from the home page, choose **Owner contacts** in the organization picker, then **Contacts**. **New contact** opens the form. Select an entry to view, edit or delete it.

Contacts uses an independent PostgreSQL database in the existing persistent development volume. The primary workspace preserves the separate Calendar conformance organization and its existing deployment. Both the workload and its database have private listeners. The first release uses the development publisher already admitted to owner-dev and operator projection of credentials for the exact execution fence. Keep Contacts data synthetic in this private development environment.

Open Contacts and choose **Connected devices** to name a client, choose its address books and confirm with the native account password and a fresh authenticator code. Enter the displayed username and one-time application password in a CardDAV client on this machine. The server URL is `https://fp-app.localhost:18443/dav/carddav/`. Configure the client to trust the same local development CA as the browser. Revoke a credential from the same dialog to stop that client's subsequent requests. The loopback listener can serve clients on the development machine.

## Native Documents

Documents `1.0.0-dev.14` in the unified workspace includes Editing and Suggesting modes, a review panel, editable DOCX and ODT interchange within the verified subset, and direct PDF download. Open [Documents in the unified workspace](https://fp-app.localhost:18443/apps/owner-contacts/org.fuzzypeanut.documents). The [original Documents organization](https://fp-app.localhost:18443/apps/owner-documents/org.fuzzypeanut.documents) retains its records. Documents opens your library. Create or open a document to enter the editor, and use **Documents** in the editor to return. Open **Share** to grant an individual access by platform account ID or select **Group** and enter the approved group ID. Editors can work concurrently, and the browser offers an encrypted local recovery draft when it has retained unsent changes.

The existing `start`, `stop` and `update` commands on local main handle the signed Documents workload alongside Calendar. Documents uses its own database on the same persistent PostgreSQL volume and its own scoped Audit writer. See the [dev.14 integration record](../../docs/verification-documents.md#documents-dev14-in-persistent-owner-dev) for the exact release and open obligations.

Owner-dev admits the `documents-review` group only for the Documents personal route in `owner-documents`. It starts without members. Existing organization administration can assign membership, and a document owner must grant the group access to that document. Documents checks current membership through Authorization. Keep the Documents draft key in the private operator configuration across workload replacements so retained browser drafts can be reopened by their authorized account.

## Native Mail

Open [Mail in the unified workspace](https://fp-app.localhost:18443/apps/owner-contacts/org.fuzzypeanut.mail). The [original Mail organization](https://fp-app.localhost:18443/apps/owner-mail/org.fuzzypeanut.mail) remains available. Mail owns its databases on the persistent PostgreSQL volume. The two deployments use distinct logical databases and roles so background jobs stay with their own credential keys.

Owner-dev Mail reaches **only** the disposable synthetic test mail service. Do not connect real email accounts. The operator approves the test service's internal network as Mail's single `mail-destinations` egress profile and delivers Mail's credential key through the controller. The workload has no other mail destination and no Internet route.

The test service runs in the separate Compose project `fuzzypeanut-owner-dev-mailtest`, which has no host ports. Its synthetic mailboxes are `owner@example.test`, `alice@example.test` and `bob@example.test`. Generated passwords are in `components/deploy/.secrets/owner-dev/mailtest/accounts.json`. The service keeps messages in memory, so a restart empties every mailbox.

1. In Mail, choose **Connect a mailbox**. Enter your name, `owner@example.test` and the `owner` password from `accounts.json`. **Owner-dev test mail** is detected from the domain. Choose **Test connection**, then **Connect**.
2. Run `bash components/deploy/owner-dev.sh mail-seed` to deliver two synthetic messages from Alice to the owner Inbox.
3. Connect `alice@example.test` the same way to try a second account, replies and threads. Send between the synthetic addresses only. Mail to any other address is accepted by the test service and never leaves it.
4. Use **Sharing** on an account to grant another platform account access by account ID, or grant the operator-admitted `mail-review` group. Group members can read, organize or draft by grant, but sending requires ownership or an individual Full grant.

`start`, `stop` and `update` also handle the Mail workload and the test service. `mail-test` restarts the test service and refreshes the controller's egress approval. Keep all mail synthetic. Production release remains blocked.


## Native Spreadsheets

Open [Spreadsheets](https://fp-app.localhost:18443/apps/owner-contacts/org.fuzzypeanut.spreadsheets) in the unified workspace. Choose **New workbook** to start editing, or open an existing workbook through the library or its direct link. Use **Return to Spreadsheets** to go back to the library.

Signed `1.0.0-dev.10` adds shared and starred workbooks, cell and range discussions, and live collaborative editing. Use **Share** in a workbook's library actions to assign viewer, commenter or editor access by account or group ID. The operator-admitted `sheets-review` group starts without members. Assign membership through the existing organization controls and grant access on each workbook that should be shared.

Normal edits autosave incrementally. The Gateway's 4 MiB request limit remains. Large workbook import and loading use bounded requests. If an edit cannot be saved or conflicts with a newer revision, use **Download recovery copy** to retain the local edits. Encrypted local draft recovery requires editing access and the original account, organization and workbook. Keep the draft key in the private runtime configuration across workload replacements.

The canonical owner-dev lifecycle commands include Spreadsheets. Its database remains independently owned on the persistent PostgreSQL volume. See the [integration and verification record](../../docs/verification-spreadsheets.md#increments-2-and-3-in-persistent-owner-dev).

## Native Presentations

[Presentations](https://fp-app.localhost:18443/apps/owner-contacts/org.fuzzypeanut.presentations)
runs `1.0.0-dev.7` in the unified workspace. Use **New presentation** to
start a deck or open an existing title. **Sharing**, **Comments** and
**Revision history** are available in the editor. Use **File → Open or
import file** for PPTX or ODP. **File → Download** offers PPTX, ODP and PDF.

The existing Authorization admission is scoped to the Presentations route
in `owner-contacts` and the stable `presentations-review` group, which starts
without members. The operator-managed draft key must remain stable across
workload replacements for authorized recovery of encrypted browser drafts.

The canonical lifecycle reconciles the signed workload and its independent
database on the existing PostgreSQL volume. It also preserves the private
object storage used by Files. [Deployment and qualification record](../../docs/verification-presentations.md#combined-owner-dev-integration)

## Native Files

Open [Files](https://fp-app.localhost:18443/apps/owner-contacts/org.fuzzypeanut.files)
in the unified workspace. Use **New** to create folders or upload files, or drop files onto the list or onto a folder.

- **Sharing:** choose **Share** in a row's actions to give a person (account ID) or the operator-admitted `files-review` group viewer or editor access. Access applies to everything inside a shared folder.
- **Shared with me:** lists what others share with you.
- **Versions:** **Version history** downloads or restores earlier versions.
- **Folder downloads:** **Download as ZIP** downloads a folder.
- **Settings:** sets your trash and version retention.

Signed `1.0.0-dev.2` keeps its metadata in its own `fp_files` database on the persistent PostgreSQL volume. File content goes to a private VersityGW provider (provisionally approved for development) in the separate Compose project `fuzzypeanut-owner-dev-storage`:

- **Data:** content lives in the persistent named volume `fuzzypeanut-owner-dev-storage_data`, as organization-namespaced chunk objects.
- **Exposure:** the provider publishes no ports. It is reachable only on its internal `fuzzypeanut-owner-dev-storage_storage` network.
- **Approval:** the operator approves that network as Files' `files-object-storage` egress profile, and the controller delivers the `files-storage-credential` secret. Files' `files-external-storage` profile is bound to an internal network with no member and an empty destination list, so owner-dev approves no external storage.
- **Credentials:** the provider's TLS certificate and root credentials stay in the private `storage/` directory. Browsers never receive them.

`start`, `stop` and `update` handle the provider and the Files workload. Restarting the provider or Files keeps credentials and content.

```bash
bash components/deploy/owner-dev.sh files-storage                       # (re)start the provider and refresh its egress approval
bash components/deploy/owner-dev.sh files-quota show owner-contacts      # operator quota overrides
bash components/deploy/owner-dev.sh files-quota set owner-contacts <member account ID> <bytes>|default
```

The default per-member quota is 10 GiB, set in the operator's storage destination. Browser quota administration is a tracked follow-up.

If a rollout stops after it has retired the existing workloads (for example at the cleanup guard), run `owner-dev.sh files-resume STAMP` with the stamp of its `backups/files-integration-STAMP` directory. It completes the retirements, approves the full set once and reinstalls at the final generation.

### Back up and restore Files

Files metadata (PostgreSQL) and content (storage volume) must be captured as a pair. Content is written before its metadata is committed, and removal is queued in metadata before content is deleted. So a content archive taken after a database dump, with Files paused in between, holds every object the dump references.

1. **Pause Files:** `docker stop <Files workload host>`. The host is the second line of `unified-files-workload` in the private installation directory.
2. **Dump the metadata:**
   ```bash
   docker exec fuzzypeanut-owner-dev-postgres-1 sh -ec 'PGPASSWORD="$(cat /run/fp/admin-password)" pg_dump -U postgres -Fc fp_files' >files.dump
   ```
3. **Archive the content:**
   ```bash
   docker run --rm -v fuzzypeanut-owner-dev-storage_data:/data:ro -v "$PWD:/backup" \
     postgres@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328 tar czf /backup/files-objects.tar.gz -C /data .
   ```
   Keep both files, plus a copy of the private `storage/` directory and `application-inputs/`, off shared folders.
4. **Resume:** `bash components/deploy/owner-dev.sh start`.

To restore into this installation:

1. Stop Files and the provider (`bash components/deploy/owner-dev.sh stop`).
2. Replace the volume contents from `files-objects.tar.gz`. Use a container mounting the volume read-write that removes `/data/*` and extracts the archive.
3. Restore the database with `pg_restore --clean --if-exists -U postgres -d fp_files files.dump`.
4. Run `start`.

Uploads in progress at the time of the backup expire. Objects that the restored metadata does not reference are removed by the Files reconciler after one day. Verify by downloading a few files and comparing their checksums with **Properties**.

To restore into a fresh installation, restore the private configuration first. The same flow then applies after `files` installs the release.

### Recipient discovery rollout

The [recipient discovery contract](../../contracts/recipient-discovery/v1.md) defines the private Identity projection and the Authorization broker. Provision a dedicated Ed25519 projection key, its Identity trust entry and matching Identity workload admission, a separate random 32-byte cursor key, and an exact-fence workload admission per updated application. The Authorization runtime reads `sharing-admission.json`, `sharing-identity.key` and `sharing-cursor.key` from its existing private configuration directory.

Contacts `1.0.0-dev.23` needs a Gateway (Shell) image built from the same revision or later. Earlier Gateways refuse PROPPATCH, COPY, MOVE, ACL, LOCK, UNLOCK and MKCOL and do not forward the `If`, Destination, Overwrite and Accept headers. Ordinary sync keeps working, but moves and conditional `If` requests fail.

Contacts `1.0.0-dev.22` and later share address books by name (PRD 0017). Before activating it, add a `sharing-admission.json` entry for the Contacts workload principal with `resourceType` `address-book`, the `personal` route of its organization, the `org.fuzzypeanut.contacts.personal` action and the approved group IDs; add the principal to Authorization's trust with scope `authorization:sharing-directory` and admit its readiness key; and add a `group-admission.json` entry for the same organization, action and route with the group IDs that may hold address-book grants. Without these entries, grant management and group-shared books fail closed; private and organization-wide books keep working.

Use `owner-dev-sharing.compose.yaml` with both existing Compose files for a broker-enabled qualification. After provisioning, an operator may add an empty `authorization/sharing-enabled` file under the canonical secrets directory. The owner-dev lifecycle then carries the overlay across subsequent starts and updates. Migrate Identity and verify current theme and authorization routes before replacing application workloads. Preserve application databases, existing grant rows and current group admissions. Stage and verify each signed candidate and its recovery package before retiring its predecessor. Keep organization directory visibility explicit. Published contact fields require verified values and separate policy opt-in; provider subjects do not supply these fields.

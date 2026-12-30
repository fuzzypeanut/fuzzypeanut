# Owner checklist

Manual gates only the owner can clear. Under the definition of done of 2026-12-13 ([decision register](decisions.md#definition-of-done-and-sequencing-owner-directed-2026-12-13)) they do not keep a PRD open, but production release ([PRD 0061](../prds/Todo/0061-foundation-release-qualification.md)) needs the ones marked *release*. Tick an item in the pull request that records its result, and add the result to the named verification record.

## Screen-reader reviews

All *release*. Use a fresh `tools/installer/suite.sh install` ([INSTALL.md](../INSTALL.md)), NVDA with Firefox or Chrome on Windows and VoiceOver with Safari on macOS. For each flow, check that every control has a name and role, focus order follows the visual order, dialogs trap and return focus, and status and error messages are announced. Record the screen reader, browser and versions.

- [ ] Shell, sign-in, account panel and administrative Shell (groups, roles, plugins, sources). Closes the manual gate of [PRD 0004](../prds/Done/0004-shell-design-sdks.md); record in [verification-prd-0004](verification-prd-0004.md).
- [ ] Administrative Shell, the dialogs **Disable plugin** and **Uninstall plugin and keep its data**. Both first check which plugins require the plugin, and the result must be read without moving the focus. Then set the browser's network to offline in its developer tools and open the dialog again: the failure must be read. Go online and choose **Try again**: the focus moves to the status text, and "Checking which plugins require …" and the result must each be read once. Some screen readers may read the status twice, because it gets the focus and also changes; record it when that happens. [PRD 0043](../prds/Done/0043-office-editors-require-files.md); record in [verification-prd-0004](verification-prd-0004.md).
- [ ] Enrollment, organization invitation, authenticator replacement and administrator reset. [PRD 0008](../prds/Done/0008-native-enrollment-completion.md); [verification-prd-0008](verification-prd-0008.md).
- [ ] Authentication providers: profile staging, activation and browser binding migration. [PRD 0019](../prds/Done/0019-oidc-profile-and-binding-administration.md); [verification-prd-0019](verification-prd-0019.md).
- [ ] Organization members, role editing and Audit filtering and export. [PRD 0018](../prds/Done/0018-organization-and-audit-administration.md); [verification-prd-0018](verification-prd-0018.md).
- [ ] Contacts, Calendar (all four views, event editor, recurrence and sharing dialogs) and Mail (three-pane reader, compose). [PRD 0005](../prds/Done/0005-conformance-plugin.md), [PRD 0012-2](https://github.com/fuzzypeanut/calendar/blob/main/prds/Done/0012-2-calendar-organize-and-share.md), [PRD 0011](https://github.com/fuzzypeanut/mail/blob/main/prds/Done/0011-mail-proposal.md) M1-01.
- [ ] Files, Documents, Spreadsheets and Presentations (library, editor, sharing and comments; Presentations playback). [PRD 0013](https://github.com/fuzzypeanut/files/blob/main/prds/Done/0013-files-native.md), [0014](https://github.com/fuzzypeanut/documents/blob/main/prds/Done/0014-documents-native.md), [0015](https://github.com/fuzzypeanut/spreadsheets/blob/main/prds/Done/0015-spreadsheets-native.md), [0016](https://github.com/fuzzypeanut/presentations/blob/main/prds/Done/0016-presentations-native.md#outstanding-qualification).

## Client interoperability

A client on another device needs an installation it can reach: install with `FP_BIND`, `FP_APP_HOST` and `FP_ADMIN_HOST` set for your private network ([remote access](../INSTALL.md#4-trust-the-installations-certificate)) and trust `development-ca.crt` on the device. In the app, **Connected devices** issues a per-client password after reauthentication. CardDAV is at `https://<app host>/dav/carddav/` and CalDAV at `https://<app host>/dav/caldav/` (discovery at `/.well-known/carddav` and `/.well-known/caldav`). For each client, record version and platform, and check account setup from the server URL, book or calendar selection, create, edit and delete in both directions, reconnect, incremental sync, a stale-write conflict and revocation (the next sync fails).

- [ ] CardDAV with Thunderbird. [PRD 0005-2](https://github.com/fuzzypeanut/contacts/blob/main/prds/Done/0005-2-contacts-carddav.md); record in [verification-prd-0005](verification-prd-0005.md).
- [ ] CardDAV with Apple Contacts (macOS or iOS). [PRD 0005-2](https://github.com/fuzzypeanut/contacts/blob/main/prds/Done/0005-2-contacts-carddav.md).
- [ ] CardDAV with DAVx5 (Android). [PRD 0005-2](https://github.com/fuzzypeanut/contacts/blob/main/prds/Done/0005-2-contacts-carddav.md).
- [ ] CalDAV with Thunderbird, beyond the operations already recorded, including recurrence and shared-calendar writes. [PRD 0012-4](https://github.com/fuzzypeanut/calendar/blob/main/prds/Done/0012-4-calendar-interoperate.md); record in [verification-calendar](verification-calendar.md).
- [ ] CalDAV with Apple Calendar. [PRD 0012-4](https://github.com/fuzzypeanut/calendar/blob/main/prds/Done/0012-4-calendar-interoperate.md).
- [ ] CalDAV with DAVx5. [PRD 0012-4](https://github.com/fuzzypeanut/calendar/blob/main/prds/Done/0012-4-calendar-interoperate.md).
- [ ] Mail against public providers (for example Gmail and Outlook with app passwords): connect, sync, send, receive. [PRD 0046](https://github.com/fuzzypeanut/mail/blob/main/prds/Done/0046-mail-automation-and-collaboration.md) M4-06; record in [Mail verification](https://github.com/fuzzypeanut/mail/blob/main/VERIFICATION.md).
- [ ] Documents: open the exported DOCX files in Microsoft Word and record fidelity changes, with the Word version and platform. [PRD 0049](https://github.com/fuzzypeanut/documents/blob/main/prds/Done/0049-documents-office-fidelity.md).
- [ ] Spreadsheets: open the exported XLSX files in Microsoft Excel and record fidelity changes, with the Excel version and platform. [PRD 0050](https://github.com/fuzzypeanut/spreadsheets/blob/main/prds/Done/0050-spreadsheets-office-fidelity.md).
- [ ] Presentations: open the PPTX exports in Microsoft PowerPoint and record fidelity changes. [PRD 0016-4](https://github.com/fuzzypeanut/presentations/blob/main/prds/Done/0016-4-presentations-office-interoperability.md).
- [ ] WebDAV for Files with Windows Explorer, macOS Finder and GNOME Files at `https://<app host>/dav/webdav/`, with an application password from **Connected devices** in Files: mount, browse, upload a large file, edit a file (a new revision appears in Files), rename, move, delete (the item goes to the trash), and revocation (the next request fails). Record client version and platform. [PRD 0048](https://github.com/fuzzypeanut/files/blob/main/prds/Done/0048-files-interoperability.md) D-3; record in [Files verification](https://github.com/fuzzypeanut/files/blob/main/VERIFICATION.md#prd-0048-traceability-webdav-and-desktop-sync).
- [ ] Files external storage with a real S3-compatible provider (for example Backblaze B2 or Wasabi): approve it with `suite.sh files-external-storage` after `suite.sh outside-access files-external-storage on`, create an external folder, upload, download and preview a large file, add a revision, delete a file permanently (its objects leave the bucket), and delete the folder. Record the provider, region and Files version. [PRD 0048](https://github.com/fuzzypeanut/files/blob/main/prds/Done/0048-files-interoperability.md) E-18; record in [Files verification](https://github.com/fuzzypeanut/files/blob/main/VERIFICATION.md#prd-0048-increment-2-traceability-external-storage).

## Signed releases in owner-dev

Owner-dev runs from its dedicated checkout ([owner-dev operations](../components/deploy/owner-dev.md#operate-from-the-dedicated-owner-dev-checkout)).

- [ ] Back up and reinstall owner-dev. It was installed before PRD 0031 increment 7, so its databases cannot apply the edited migrations (owner decision 2026-12-12, [decision register](decisions.md)). Take the private backups first. The items below need it.
- [ ] Deploy signed Contacts with named address-book sharing (dev.22 or later), add the owner-dev admission entries and collect authenticated browser evidence with `tests/browser-sharing.mjs` from [fuzzypeanut/contacts](https://github.com/fuzzypeanut/contacts). [PRD 0017](https://github.com/fuzzypeanut/contacts/blob/main/prds/Done/0017-contacts-address-book-sharing.md).
- [ ] Deploy signed Contacts with CardDAV protocol conformance (dev.23 or later). [PRD 0005-3](https://github.com/fuzzypeanut/contacts/blob/main/prds/Done/0005-3-contacts-carddav-protocol-conformance.md).
- [ ] Sign and deploy Calendar with shared-calendar CalDAV writes (dev.14 or later). [PRD 0012-4](https://github.com/fuzzypeanut/calendar/blob/main/prds/Done/0012-4-calendar-interoperate.md).

## Owner acceptances and approvals

- [ ] *Release.* Decide on VersityGW 1.12.0: approve publishing our own image built from its source (recommended), or grant a time-limited exception for six advisories and nine GPL-2.0 base packages. [Review and options](licenses/versitygw.md#decision-for-the-owner).
- [ ] *Release.* Agree to, or change, the proposed list of what must be shown about the security and operation of Contacts, Calendar and Files before 1.0.0, and say whether a person must do the security reviews. AI agents did [those that exist](security-review-1.0.md). [PRD 0061](../prds/Todo/0061-foundation-release-qualification.md#security-and-operation-of-contacts-calendar-and-files-g-6-proposed) (gate G-6).
- [ ] Accept initial administrator recovery. [PRD 0006](../prds/Done/0006-initial-administrator-recovery.md).
- [ ] Accept the Contacts CardDAV protocol conformance results. [PRD 0005-3](https://github.com/fuzzypeanut/contacts/blob/main/prds/Done/0005-3-contacts-carddav-protocol-conformance.md).
- [ ] Approve the drafts [PRD 0041](../prds/Done/0041-external-identity-provider.md) (answer its questions for the owner), [PRD 0042](../prds/Done/0042-cross-app-contextual-actions.md) and [PRD 0052](../prds/Todo/0052-component-repositories.md) (decisions D-2, D-4 and D-5).
- [ ] Authorize publishing the SDKs and design system, and choose where (crates.io and npm, or GitHub Packages). [PRD 0052](../prds/Todo/0052-component-repositories.md) D-3, [PRD 0021](../prds/Done/0021-sdk-contract-completion.md).
- [ ] Confirm or replace the provisional data-ownership answer: each editor keeps its content and grants, and Files stores references. [PRD 0043](../prds/Done/0043-office-editors-require-files.md).
- [ ] Lift the Office feature freeze when Documents and Spreadsheets fidelity work should start. [PRD 0049](https://github.com/fuzzypeanut/documents/blob/main/prds/Done/0049-documents-office-fidelity.md), [PRD 0050](https://github.com/fuzzypeanut/spreadsheets/blob/main/prds/Done/0050-spreadsheets-office-fidelity.md).
- [ ] Register Google and Microsoft OAuth clients, or decide not to. [PRD 0046](https://github.com/fuzzypeanut/mail/blob/main/prds/Done/0046-mail-automation-and-collaboration.md) M4-03 and [PRD 0055](https://github.com/fuzzypeanut/contacts/blob/main/prds/Todo/0055-contacts-provider-migration.md).
- [ ] *Release.* Decide on the open high and critical findings of the PostgreSQL, Python and ORAS images. Recommended: accept them until fixed images exist, at most until 2027-03-31, and until then approve only trusted plugins. [Findings and options](infrastructure-findings.md#decision-for-the-owner).
- [ ] Approve production release once every gate of [PRD 0061](../prds/Todo/0061-foundation-release-qualification.md) has passed.

## Open questions

None of these is decided. Each is built with a provisional answer, or can wait, until you say otherwise. Answer them in an issue or a pull request; an agent then changes the PRD and, where needed, the code.

- [ ] **Must the SDKs be public before 1.0.0?** The SDKs are the building blocks for plugin authors. You decided on 2026-12-17 that they go to crates.io, npm and PyPI only at the official beta ([PRD 0052](../prds/Todo/0052-component-repositories.md#open-decisions) D-3). You also decided that everything PRD 0052 asks for must be finished before 1.0.0 ([PRD 0095](../prds/Todo/0095-stable-releases.md#owner-decisions) S-7), while S-2 there leaves the SDKs out of the 1.0 promise. The two do not fit together, and no beta is planned. Either 1.0.0 counts as that moment and the SDKs are published with it, or they may follow later and 1.0.0 does not wait for them. Until then, plugin authors take them from an exact commit of this repository.
- [ ] **May an administrator look at a member's settings as it works now?** An administrator with that permission can open a member's effective settings, without signatures, templates and other private values. Each look is recorded before anything is shown: who, whose settings, which application and when, but not the values. The member can read that record in their account. If the record cannot be written, nothing is shown. [PRD 0066](../prds/Done/0066-settings-levels.md) S-9.
- [ ] **A publisher key was revoked, and then someone rolls back.** Provisional: the key stays revoked. A requested rollback to a release that was signed with it is refused, so that release cannot be reached any more. [PRD 0095](../prds/Todo/0095-stable-releases.md#owner-decisions) S-10.
- [ ] **An update needs an application that is switched off.** Provisional: the application that needs it is switched off too, and the update says so. For example, if Files is off and the new Documents, Spreadsheets and Presentations need Files, all three are off after the update. The alternative is to refuse the update until Files is on. [PRD 0095](../prds/Todo/0095-stable-releases.md#owner-decisions) S-11.
- [ ] **Is the installation test enough proof for `fp-auth`?** The other applications prove in their own repositories that the Registry admits them. `fp-auth` does not come through the Registry, so its repository installs the platform with it and signs in instead. That passes. Recommended: accept it. [PRD 0052](../prds/Todo/0052-component-repositories.md#r-4-by-repository-amd64) R-4.
- [ ] **May 1.0.0 be released without a test of a power failure?** The tests stop single services, the database and the whole Kubernetes node, and nothing that was confirmed is lost. A real power failure is different, because what the machine still holds in memory is gone too. Showing it needs a machine that can be cut off. Recommended: release without it, and name it in the notes as not tested. [PRD 0061](../prds/Todo/0061-foundation-release-qualification.md).
- [ ] **May 1.0.0 run applications for one organization only?** Provisional: yes. The installer runs them for the organization that it creates. A second organization can have members, groups and settings, but no applications. The [notes](releases/1.0.0-notes.md#known-limits) say so. [What full support would need](releases/1.0.0-notes-evidence.md#a-second-organization).
- [ ] **Work in the background ends when a member's access ends** ([PRD 0098](../prds/Done/0098-background-access.md#decisions)). Mail stops fetching and sending, and Calendar stops refreshing subscriptions, at most 5 seconds later. Please confirm or change each provisional answer:
  - D-1: Mail and Calendar ask Authorization a new question for this, "may these members use this application now?".
  - D-2: Mail and Calendar releases with this need a platform that can answer. They do not fall back to the old rule.
  - D-3: Mail still stops for a member who has not used it for 30 days, even if the member has access.
  - D-4: Resetting a member's sign-in, or restricting how they may sign in, does not stop their background work. Disabling the account does.
  - D-5: If the part of the platform that starts and stops applications is down, an application that you switch off goes on with its background work until that part runs again. Provisional: we leave it so for now, as a separate item.
  - D-6: A message became due while its sender had no access to Mail. If access returns within 24 hours, it is sent. After that it is not sent, appears as "Not sent", and its draft is open again.
  - D-7: A message waits because its sender did not use Mail for 30 days. It is sent when the sender returns, however late that is.

## One-time GitHub setup for PRD 0040

From [PRD 0040 owner actions](../prds/Todo/0040-official-container-distribution.md#owner-actions-manual). Run them in `bash` as `trollboy`; an agent must not.

Before you start:

- **Account.** `gh` acts as its active account, whatever Git uses. Run `gh auth switch --user trollboy` first, and check it with `gh api user --jq .login`. With another account these commands fail with 404 or 403.
- **One directory.** Generate the keys and commit their public halves in the same new worktree, because the second step reads the two `.pub` files there. In your checkout: `git fetch origin && git worktree add -b release-keys ../release-keys origin/main && cd ../release-keys`. Commit only `tools/installer/official-release.json`, with `git commit -s`.
- **Generate the keys once.** A second run replaces both secrets, and the public halves must then be committed again.
- **Do not merge anything else** between the start of the first publish and its Pages deployment. Every merge starts a further release that waits for its own review.
- **Approve within 7 days**; after that the build artifacts are gone and a new run is needed.
- **While you stay a required reviewer, the weekly re-signing (Monday 05:23 UTC) waits for your review too.** The index expires 30 days after it was signed, and new installations are then refused. The daily workflow **Index expiry** fails once fewer than 20 days are left: then look for a signing that failed or waits for you.
- **A re-signing cannot serve an untested release.** `publish` moves `source:dev` before the smoke test, so the re-signing compares it with the release that Pages serves, and fails if they differ. Then repair or re-run the `release-smoke` jobs of the latest published release; the index that Pages serves stays valid until its 30 days are over.
- **Reject unwanted runs promptly.** A release run that waits for your review blocks every other release run on `main`, the weekly re-signing included, because they share the concurrency group `release`. They must: signed out of order, an index could go back to an older serial, which installations refuse. A later merge can replace a waiting re-signing. That is harmless once you approve its release, which signs a new index.
- **Find the run you started** with `gh run list --workflow release.yml --branch main --event workflow_dispatch --limit 1 --repo fuzzypeanut/fuzzypeanut --json databaseId,number,status,createdAt`, and check its creation time: straight after the start, the list can still show an older run.
- **Which packages are still private?** `bash tools/distribution/check-public.sh N`, with N the number of the Release run, asks GHCR without a credential and links each package's settings. A public package cannot be made private again.

- [ ] Create the `release` environment, restricted to `main`, with yourself as required reviewer:

  ```bash
  id=$(gh api users/trollboy --jq .id)
  jq -n --argjson id "$id" '{reviewers:[{type:"User",id:$id}],can_admins_bypass:false,
    deployment_branch_policy:{protected_branches:false,custom_branch_policies:true}}' \
    | gh api -X PUT repos/fuzzypeanut/fuzzypeanut/environments/release --input -
  gh api -X POST repos/fuzzypeanut/fuzzypeanut/environments/release/deployment-branch-policies \
    -f name=main -f type=branch
  ```

- [ ] Generate `FP_RELEASE_PUBLISHER_KEY` and `FP_RELEASE_INDEX_KEY` straight into the environment's secrets. The private keys exist only in the pipe; only the public halves reach the disk.

  ```bash
  set -o pipefail
  for name in publisher index; do
    secret=FP_RELEASE_$(tr a-z A-Z <<<"$name")_KEY
    openssl genpkey -algorithm ED25519 \
      | tee >(openssl pkey -pubout -out "release-$name.pub") \
      | gh secret set "$secret" --env release --repo fuzzypeanut/fuzzypeanut ||
      echo "$secret was NOT stored. Fix the cause, then run this whole step again." >&2
  done
  sleep 1
  for name in publisher index; do
    printf '%s ' "$name"; openssl pkey -pubin -in "release-$name.pub" -outform DER | tail -c 32 | sha256sum
  done
  gh secret list --env release --repo fuzzypeanut/fuzzypeanut
  ```

- [ ] Commit the public halves: in a worktree on a new branch, run the command below, then open a PR. `release-publisher.pub` and `release-index.pub` are public, so an agent may do this step. Until it merges, every publish is refused.

  ```bash
  docker run --rm --network none --user "$(id -u):$(id -g)" -v "$PWD:/repo" -w /repo \
    python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7 \
    python -B tools/distribution/release-keys.py fill tools/installer/official-release.json release-publisher.pub release-index.pub
  ```

- [ ] Enable Pages from GitHub Actions, then allow public packages under organization Settings → Packages:

  ```bash
  gh api -X POST repos/fuzzypeanut/fuzzypeanut/pages -f build_type=workflow
  ```

- [ ] Turn the release path on, once the public keys **and [#269](https://github.com/fuzzypeanut/fuzzypeanut/pull/269)** have merged. Without #269 the signed packages lack the license texts of their browser code. Until the variable is set, merges to `main` skip the release jobs:

  ```bash
  gh variable set FP_RELEASE_ENABLED --body true --repo fuzzypeanut/fuzzypeanut
  ```

- [ ] Start the first publish with `gh workflow run release.yml --ref main -f first_publication=true --repo fuzzypeanut/fuzzypeanut`, then approve it: open that run in Actions and choose Review deployments. Only this first run needs the option, because GHCR answers "denied" for a package that does not exist yet. Once Pages serves a release, the option is refused. Without it `publish` stops before it signs anything. A dispatch from another branch must be refused by the environment (PRD 0040 A-6).
- [ ] Make every GHCR package public (15 images and `source`): organization → Packages → each package → Package settings → Change visibility → Public. Check with `docker logout ghcr.io && docker pull ghcr.io/fuzzypeanut/registry:<tag>`. A component added later needs the same step. The first run's `release-smoke` jobs fail until this is done; then re-run them within seven days of the publish job, while the signed release that they install is still kept: `gh run rerun RUN_ID --failed --repo fuzzypeanut/fuzzypeanut`.
- [ ] Optional, after the first publish: remove yourself as required reviewer so each merge publishes unattended.
- [ ] After the first publish, check that the run's `release-smoke` jobs (Compose and Helm on AMD64 during [the pre-1.0 pause](https://github.com/fuzzypeanut/fuzzypeanut/issues/246)) passed and that `pages` deployed only after them (PRD 0040 A-8, A-14, A-15). They are the first install of a real release with images pulled anonymously from GHCR; until owner actions 1 to 7 are done they cannot run.

## One-time GitHub setup for stable releases (PRD 0095)

Only after a development release has been published with the steps above. Run them in `bash` as `trollboy`; an agent must not. The notes above about the account, one directory and one run of the key step apply here too.

- [ ] Create the two environments, both restricted to `main`. `stable` signs releases and needs your review. `stable-index` signs only the weekly index and has no reviewer.

  ```bash
  id=$(gh api users/trollboy --jq .id)
  for name in stable stable-index; do
    jq -n --argjson id "$id" --arg name "$name" '{can_admins_bypass:false,
      reviewers:(if $name == "stable" then [{type:"User",id:$id}] else [] end),
      deployment_branch_policy:{protected_branches:false,custom_branch_policies:true}}' \
      | gh api -X PUT "repos/fuzzypeanut/fuzzypeanut/environments/$name" --input -
    gh api -X POST "repos/fuzzypeanut/fuzzypeanut/environments/$name/deployment-branch-policies" -f name=main -f type=branch
  done
  ```

- [ ] Generate two new keys, never the development ones, in a new worktree. The index key goes into both environments, so it is held in a shell variable for a moment; it never reaches the disk.

  ```bash
  git fetch origin && git worktree add -b stable-keys ../stable-keys origin/main && cd ../stable-keys
  store() { gh secret set "$1" --env "$2" --repo fuzzypeanut/fuzzypeanut || echo "$1 was NOT stored in $2. Fix the cause, then run this whole step again." >&2; }
  key=$(openssl genpkey -algorithm ED25519)
  openssl pkey -pubout -out stable-publisher.pub <<<"$key"
  store FP_STABLE_PUBLISHER_KEY stable <<<"$key"
  key=$(openssl genpkey -algorithm ED25519)
  openssl pkey -pubout -out stable-index.pub <<<"$key"
  store FP_STABLE_INDEX_KEY stable <<<"$key"
  store FP_STABLE_INDEX_KEY stable-index <<<"$key"
  unset key
  for name in publisher index; do
    printf '%s ' "$name"; openssl pkey -pubin -in "stable-$name.pub" -outform DER | tail -c 32 | sha256sum
  done
  ```

- [ ] Commit the public halves, in one pull request. The second command makes the next development release trust the stable key, so that its installations can move to stable (R-11). An agent may do this step.

  ```bash
  keys() {
    docker run --rm --network none --user "$(id -u):$(id -g)" -v "$PWD:/repo" -w /repo \
      python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7 python -B tools/distribution/release-keys.py "$@"
  }
  keys fill tools/installer/official-release-stable.json stable-publisher.pub stable-index.pub
  keys add-publisher tools/installer/official-release.json stable-publisher.pub org.fuzzypeanut.stable-release-1
  ```

- [ ] Turn the stable workflow on:

  ```bash
  gh variable set FP_STABLE_ENABLED --body true --repo fuzzypeanut/fuzzypeanut
  ```

## Every stable release (PRD 0095)

- [ ] Only for 1.0.0: merge the change that removes the preview title and the preview warnings, among them "do not connect real email accounts", from [README.md](../README.md), [INSTALL.md](../INSTALL.md), [SECURITY.md](../SECURITY.md) and the other pages that have them. It must be the last change before the candidate is made, because 1.0.0 is published from the candidate's commit with its documents ([PRD 0095](../prds/Todo/0095-stable-releases.md) R-8). An agent may prepare this pull request.
- [ ] Choose the candidate: a published development release, at most 30 days old. For 1.0.0 it must be one made after the stable public key was committed. An installation that should move to 1.0.0 must stay on this candidate until 1.0.0 is out: a newer development release is refused and waits for the next stable release ([INSTALL.md](../INSTALL.md)).
- [ ] Merge `docs/releases/X.Y.Z.json` ([format](releases/README.md)) with every gate passed on that candidate. You enter G-9 yourself: it is your approval for production.
- [ ] Start the workflow: `gh workflow run stable.yml --ref main -f version=X.Y.Z --repo fuzzypeanut/fuzzypeanut`. It first checks everything without a key. Then open the run in Actions, read its summary, which names the candidate's digest and the scanner that was used (compare them with your record and with `tools/distribution/scanner.sh`), choose **Review deployments** and approve `stable`. No package is public until the signed release has been installed on fresh hosts.
- [ ] If a job fails after `sign`, use **Re-run failed jobs** within 7 days. The same signed files are used again. If `source:X.Y.Z` is already published, do not start a new run for that version.
- [ ] To withdraw a bad stable release, mark it revoked, raise the versions of the applications, and promote a new candidate under a higher version ([how](release-keys.md#withdrawing-a-stable-release)). This cannot be taken back.
- [ ] Before the next development release, merge the change that makes a version range accept later prereleases ([PRD 0095](../prds/Todo/0095-stable-releases.md) piece 8, pull request #305). Without it the Registry refuses Calendar, Documents, Spreadsheets and Presentations at `1.0.1-dev.N`.
- [ ] In the same step, raise all fifteen base versions in `tools/distribution/images.tsv` ([how](../tools/distribution/README.md)): the **seven applications**, also those that did not change, and the **eight platform images** (`identity`, `fp-auth`, `authorization`, `audit`, `registry`, `deployment-controller`, `gateway`, `shell`), which all get the same version. Check it in a checkout with both changes. It must print fifteen lines, each `ok`. If it prints nothing, the published release could not be read, and nothing was checked. Until all are raised the publication is refused.

  ```bash
  suite=$(curl -fsS https://fuzzypeanut.github.io/fuzzypeanut/stable/suite.json) &&
    awk '!/^#/ && NF { print $1, $5 }' tools/distribution/images.tsv | while read -r name next; do
      last=$(jq -er --arg name "$name" '.platforms.amd64.packages[$name].version // .version' <<<"$suite") || break
      if [[ "$next" != "$last" && "$(printf '%s\n' "$last" "$next" | sort -V | tail -1)" == "$next" ]]; then
        echo "$name $last -> $next ok"
      else
        echo "$name $last -> $next RAISE IT"
      fi
    done
  ```

## External identity provider (PRD 0041)

CI qualifies an installation without fp_auth against a test-only Keycloak. These need a real provider:

- [ ] Install with `FP_IDENTITY=oidc` against your own provider (for example Keycloak or Authentik) with multi-factor authentication required for administrators, following [INSTALL.md](../INSTALL.md#using-an-external-identity-provider). Check that appointing an administrator asks for a fresh sign-in including the second factor, and whether the Shell still warns that multi-factor authentication was not reported (it depends on the provider's `amr`/`acr`).
- [ ] Confirm that phones cannot add CardDAV or CalDAV accounts on such an installation (owner decision 2026-12-17) is acceptable for your household, or ask for device credentials in Identity.

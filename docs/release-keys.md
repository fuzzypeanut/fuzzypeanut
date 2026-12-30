# Release keys: rotation and revocation

How the owner rotates or revokes the official release keys of [PRD 0040](../prds/Todo/0040-official-container-distribution.md) (R-5, R-11), and what installations do. The release workflow's pull-request dry-run follows each procedure below with test-only keys (`tools/distribution/tests/key-rotation.sh`, acceptance A-40 to A-45).

| Key | Secret in the `release` environment | Signs | Installations hold |
| --- | --- | --- | --- |
| Publisher | `FP_RELEASE_PUBLISHER_KEY` or `FP_RELEASE_PUBLISHER_KEY_NEXT` | The seven packages, `suite.json`, the installer bundle and `install.sh` | Publisher trust for `org.fuzzypeanut`, one entry per key ID, in the Registry |
| Index | `FP_RELEASE_INDEX_KEY` | The source index | The official source's index key fingerprint |

Stable releases have two keys of their own ([PRD 0095](../prds/Todo/0095-stable-releases.md) R-10), committed in `tools/installer/official-release-stable.json`:

| Key | Secret | Environment |
| --- | --- | --- |
| Stable publisher | `FP_STABLE_PUBLISHER_KEY` or `FP_STABLE_PUBLISHER_KEY_NEXT` | `stable`, with the owner as required reviewer |
| Stable index | `FP_STABLE_INDEX_KEY` | `stable`, and `stable-index` for the weekly re-signing, which has no reviewer. Replace it in both |

The procedures below are written for the development keys. For the stable ones use these names, the stable file, and key IDs `org.fuzzypeanut.stable-release-N` and `org.fuzzypeanut.stable-index-N`. A merge does not publish a stable release: each step takes effect with the next promotion.

- **Promote soon after a key change.** Until then the weekly signing of the stable index refuses and fails, because the published release still belongs to the old keys. Its index expires at most 30 days after its last signing.
- **A new stable publisher key needs higher versions of all seven applications.** Their packages are signed anew, and a published version never gets another content (PRD 0095 R-2). Raise their base versions, let a development release be made and tested, and promote that one.
- After a revocation, the new stable release marks every stable version that the old key signed as revoked.

## Name the last release before a key change

Every publication, promotion and Pages deployment first verifies what is already published, also that of the other channel. After a change of the signing or index key it is still signed with the old one. So the pull request of every such change also names the last published release, for the changed channel:

```bash
channel=dev file=tools/installer/official-release.json                # or: channel=stable file=tools/installer/official-release-stable.json
for name in suite index; do curl -fsS "https://fuzzypeanut.github.io/fuzzypeanut/$channel/$name.json" -o "last-$name.json"; done
keys previous "$file" last-suite.json last-index.json
rm last-suite.json last-index.json
```

This writes the digests of the two files to `previousSuite` and `previousIndex`. Exactly that release with that index is then still read, with the keys in its own installer bundle, whose digest `suite.json` holds. Nothing else that an old key signs is accepted, also not a new index for the same release, which could leave out the revocations. Without the entry, or if anything was published in between, every command stops and says so; it never goes on without the earlier revocations.

- **Merge nothing else until the first release with the new key is served.** If the weekly signing (Monday) runs before your pull request merges, the index is a new one: run the commands above again in the same pull request.
- **If the index key was stolen**, check before you run `previous` that the index on the site still lists the revocations you know of. The thief may have replaced it, and `previous` would name the replacement:

  ```bash
  jq -r '.plugins[] | .id as $id | .versions[] | select(.revoked) | "\($id) \(.version) \(.revokedReason)"' last-index.json
  ```
- **Remove the entry once the first release with the new key is served**, in a small pull request:

  ```bash
  jq 'del(.previousSuite, .previousIndex)' "$file" >new.json && mv new.json "$file"
  ```

  Until then the old release can still be read. The commands also compare the stable release in the registry with the one that the site serves, and refuse an older index, so that nobody who can only write to the registry can bring the old release back. Known limit: a site that answers 404 for the stable index always counts as one that serves no stable release yet, so this comparison is skipped if Pages is switched off later.
- After a change of a development key, only a development release made with the new key can become a stable one.

The public parts of the development keys are committed in `tools/installer/official-release.json`. `publisher` is the key releases are signed with, and `overlapPublishers` lists further keys that installations trust during a rotation. Releases carry that file in their installer, so a release changes what installations trust only when they install or update to it.

Rules:

- **A key ID is never reused.** An installation's Registry keeps every publisher key it ever trusted under its key ID and can only mark it revoked. The next publisher key is `org.fuzzypeanut.release-2`, then `-3`, and the next index key is `org.fuzzypeanut.index-2`.
- **The weekly re-signing gets only the index key**, which cannot sign a package or a suite (PRD 0095 R-10).
- **Two publisher secrets.** The publish job reads both publisher secrets and signs with the one whose public key is the committed `publisher` (`tools/distribution/write-keys.sh`). The run log names the secret it used. During a rotation the new key waits in the secret not in use, so no private key is ever kept outside the environment.
- **Nothing publishes with a key that does not match.** Until the commit that names a new key has merged, every publish is refused before anything is signed (`release-keys.py check`, A-23).

Run the commands in `bash` as `trollboy`. The private keys exist only in the pipe into `gh secret set`; only public halves reach the disk. Make the commits in a worktree on a new branch and open a PR, as for any change. This helper runs the key tool in a container:

```bash
keys() {
  docker run --rm --network none --user "$(id -u):$(id -g)" -v "$PWD:/repo" -w /repo \
    python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7 \
    python -B tools/distribution/release-keys.py "$@"
}
new_key() {   # new_key SECRET PUBLIC_FILE: a new Ed25519 key straight into SECRET
  set -o pipefail
  openssl genpkey -algorithm ED25519 | tee >(openssl pkey -pubout -out "$2") \
    | gh secret set "$1" --env release --repo fuzzypeanut/fuzzypeanut
  sleep 1
  openssl pkey -pubin -in "$2" -outform DER | tail -c 32 | sha256sum
}
```

## Rotating the publisher key

Rotation takes three releases, so that every installation can follow it with `suite.sh update`.

1. **Commit the new key beside the old one.** Store the new key in the publisher secret that is not in use, here `FP_RELEASE_PUBLISHER_KEY_NEXT`, and commit its public half as an overlap key:

   ```bash
   new_key FP_RELEASE_PUBLISHER_KEY_NEXT release-publisher-2.pub
   keys add-publisher tools/installer/official-release.json release-publisher-2.pub org.fuzzypeanut.release-2
   ```

   The merge publishes the **overlap release**. It is still signed with the old key, so installations that trust only the old key can verify it. Its installer trusts both keys.
2. **Sign with the new key.** Once installations have updated to the overlap release:

   ```bash
   keys sign-with tools/installer/official-release.json org.fuzzypeanut.release-2
   ```

   Also [name the last release](#name-the-last-release-before-a-key-change). The merge publishes a release signed with the new key, from the secret that holds it. The old key stays trusted, so applications installed from packages it signed keep their approval while `update` replaces them with packages signed with the new key. The Registry carries an approval forward only while the key that signed the package is active.
3. **Remove the old key.** Once installations have updated past step 2:

   ```bash
   keys remove-publisher tools/installer/official-release.json org.fuzzypeanut.release-1
   gh secret delete FP_RELEASE_PUBLISHER_KEY --env release --repo fuzzypeanut/fuzzypeanut   # the old key's secret
   ```

   From this release on, the installer's trust holds the old key ID as revoked (`release.py trust`), and a package it signed is refused with `PUBLISHER_UNTRUSTED`. A new installation never trusts it. The free secret takes the key of the next rotation.

An installation still on a release from before step 1 cannot verify a release signed only with the new key, so its own `suite.sh update` refuses it. Update it with the new release's `install.sh`, as in [step 4 below](#revoking-the-publisher-key). The weekly re-signing verifies the published `suite.json` with the committed signing key. Merging step 2 publishes at once, so this matters only while releases are paused.

## Revoking the publisher key

Use this when the key may be compromised. There is no overlap.

1. **Delete the secret.** Nothing more is signed with it. Until step 2 merges, every publish is refused, because no secret holds the committed signing key.

   ```bash
   gh secret delete FP_RELEASE_PUBLISHER_KEY --env release --repo fuzzypeanut/fuzzypeanut   # the compromised key's secret
   ```

2. **Replace and remove the key in one change.** Then merge the PR:

   ```bash
   new_key FP_RELEASE_PUBLISHER_KEY_NEXT release-publisher-2.pub
   keys add-publisher tools/installer/official-release.json release-publisher-2.pub org.fuzzypeanut.release-2
   keys sign-with tools/installer/official-release.json org.fuzzypeanut.release-2
   keys revoke-publisher tools/installer/official-release.json org.fuzzypeanut.release-1
   ```

   Also [name the last release](#name-the-last-release-before-a-key-change). `revoke-publisher` removes the key like `remove-publisher` and also names it in `revokedPublishers`. The signed installer thereby tells installations that the key is compromised and not just rotated out, so that a rollback never trusts it again ([below](#rollback-and-revoked-keys)).

   **Affected versions are marked `revoked`.** The publish job reads the previous published release (`FP_PREVIOUS_SOURCE`, `ghcr.io/fuzzypeanut/source:dev`). The new index lists every version that release listed and the removed key signed, with `revoked: true` and the reason "signed by a withdrawn publisher key". It also carries forward any version already revoked. A fetch of such a version is refused with `VERSION_REVOKED` before anything is downloaded. An installation whose official source is the HTTPS source flags each installed revoked version. The released installer refuses to install a release whose pinned versions are revoked.
3. **Apply ADR 008's emergency trust removal on installations at once**, without waiting for an update. An administrator signs in to the Administrative Shell, opens **Publishers**, and selects **Revoke** for `org.fuzzypeanut.release-1`, after checking that the fingerprint shown is the compromised key's. The Registry marks the key revoked and, in the same transaction, stops carrying forward the approvals of every package it signed. Those applications stop at once and stay withdrawn until step 4. Their data stays. The change is audited. An update to the new release revokes the key too, because the new installer no longer commits it.
4. **Update each installation with the new release's `install.sh`.** The installed release's own `suite.sh update` trusts only the keys it carries, so it refuses a release signed with a new one. It also ignores every key that this installation has revoked, so a thief cannot offer an update signed with the stolen key. Download `install.sh` afresh: never reuse one that you saved earlier. It carries the keys of its own release, so it trusts the stolen key, and its update would follow a release that the thief signed. Check the new key before you run anything it signed:

   ```bash
   channel=dev file=tools/installer/official-release.json                # or: channel=stable file=tools/installer/official-release-stable.json
   curl -fsSLO "https://fuzzypeanut.github.io/fuzzypeanut/$channel/install.sh"
   sed -n '/BEGIN PUBLIC KEY/,/END PUBLIC KEY/p' install.sh | openssl pkey -pubin -outform DER | tail -c 32 | sha256sum
   jq -r .publisher.fingerprint "$file"   # in a checkout of the repository. Go on only if both lines name the same fingerprint:
   bash install.sh update
   ```

   With `FP_HOME`, `FP_PROJECT` or `FP_TARGET` set as for the installation. The update replaces the withdrawn applications with the packages signed with the new key, keeps their data and permissions, and never trusts the revoked key again. An application that an administrator had disabled stays disabled and can be enabled afterwards at the new release, whose key is trusted (INSTALL.md, "Applications that do not run during an update").

## Rotating or revoking the index key

An installation configures its source with exactly one index key fingerprint, so the index key has no overlap. Rotation and revocation are the same change. A compromised index key cannot forge a package, because every manifest is verified with the publisher trust. It can hide versions, mark them revoked or withhold updates.

1. Replace the secret and commit the new fingerprint in one change, then merge the PR. Until it merges, every publish is refused.

   ```bash
   new_key FP_RELEASE_INDEX_KEY release-index-2.pub
   keys index-key tools/installer/official-release.json release-index-2.pub org.fuzzypeanut.index-2
   ```

   Also [name the last release](#name-the-last-release-before-a-key-change). Without it the publish job cannot verify the previous index against the new fingerprint, and stops instead of losing the revoked versions.
2. **On installations**, the installer of an earlier release refuses the new index with `INDEX_KEY_MISMATCH`, and so does the platform for the configured source. `suite.sh update`, run by the newer release's installer, records the fingerprint that installer carries. It removes the source and adds it again with the new fingerprint, then refreshes it. Removing a source keeps every installed application, and only its cached index and fetches go. The update prints `The official source has a new index key`. If the old key was compromised, an administrator can first disable the official source in the Administrative Shell (**Sources**, **Disable**), so that nothing from it is fetched until the update.
3. **Mirrors** (`suite.sh mirror`) hold the index of the release they copy. Make a new mirror from the new release.

## Withdrawing a stable release

A stable release that turns out to be bad is marked revoked and replaced by a higher version (PRD 0095 R-13). Its keys stay.

```bash
gh workflow run stable.yml --ref main -f version=X.Y.Z -f revoke='Why, in one line that everyone can read' --repo fuzzypeanut/fuzzypeanut
```

Then approve `stable` under **Review deployments**. The run signs the stable index again, with the index key alone, and marks the seven packages of `X.Y.Z` revoked (`release.sh revoke`). A Registry refuses to fetch them from then on, with `VERSION_REVOKED`, and so does `install.sh` of that release. Applications that already run are not stopped. A package that the current stable release still uses is kept, unless `X.Y.Z` is the current one. **This cannot be taken back**, and until a higher version is promoted, nobody can install stable.

The same candidate cannot replace the release: its applications have the versions that are now revoked, and a promotion of them is refused before anything is signed. Raise the base versions of the applications, let a new development release be made and tested, and promote that one.

This works for every release whose publisher key is still trusted and whose index was signed with the current index key. If its publisher key was withdrawn, the first release after that has marked its versions revoked already.

**After a change of the index key**, an earlier release cannot be marked revoked by itself. It is no longer offered, so usually nothing needs to be done. If it must be marked, do it **before** you change the index key. Withdraw the publisher key only if that key was stolen: this revokes every release signed with it, also the current one.

## The release update

`suite.sh update` of an installation made from a published release (PRD 0040 increment 7) takes part in each step:

- it verifies the newer release with any publisher key its installer commits, not only the signing key, so that step 2 of a rotation can be followed by update;
- the newer release's installer applies its committed keys (`release_trust`) to the Registry, through `catalog trust`, in two steps: before it replaces the applications it trusts the new keys beside the old ones, and only after the last replacement it revokes the keys the new release no longer commits (PRD 0095 R-17). A failure in between is rolled back to the trust from before the update. Keys that an administrator trusted for another namespace in the Administrative Shell stay as they are;
- it also replaces applications that are withdrawn because their publisher key was revoked (PRD 0095 R-18). It refuses to go on if the new release has no new version of such an application;
- it refuses a release that pins another signed package under an application version that is already installed;
- it runs the shared `index_fingerprint` and `configure_source` steps, so that a new index key reaches the platform.

### Rollback and revoked keys

`suite.sh rollback`, and the automatic rollback of a failed update, restore the database from before the update, and with it the publisher keys trusted then (PRD 0095 R-19):

| Key | After the rollback |
| --- | --- |
| Dropped by the update, in a rotation | Trusted again. The earlier release's applications are signed with it. |
| Revoked in the Administrative Shell | Stays revoked, whichever publisher it belongs to. It is revoked again before any application starts, also in every later rollback. |
| Named in the newer release's `revokedPublishers`, and revoked by the update | The same. |
| Named there, but still trusted because the update failed before it revoked the key and nobody revoked it in the Shell | Still trusted. The rollback names the key and warns: revoke it in the Shell, as in [step 3](#revoking-the-publisher-key). |

- If the key that signed the earlier release was revoked for good, its applications could not run. `rollback` then refuses and changes nothing: update to a newer release instead. The automatic rollback of a failed update still goes back, warns, and leaves those applications withdrawn until an update succeeds.
- If the database cannot be read, the rollback stops instead of guessing. `suite.sh rollback --ignore-revocations` goes back anyway and trusts the keys of the backup. Open **Publishers** afterwards and revoke the compromised keys again.
- After a `suite.sh restore` that did not finish, the database can be incomplete. `rollback` then refuses in the same way, and `start` and `update` refuse as well: run `restore` again, with the same or another backup. A rollback that was interrupted itself can be run again without the option.
- `suite.sh restore` of a backup that you name compares its keys with the current database before it stops anything. If a key that was revoked for good would be trusted again, it refuses and names the key. `suite.sh restore DIRECTORY --replace-data --ignore-revocations` restores it anyway. Without an installation or its data, as on a new host, there is nothing to compare: `restore` goes on and warns. If an earlier `restore` deleted the data and did not finish, it always warns, and every revoked key that the incomplete database still holds counts as revoked for good. In these cases revoke the key again afterwards. If the data exists but the database does not answer, `restore` refuses and changes nothing, unless you give `--ignore-revocations`. If the kept installer of the installed release is damaged, every revoked key counts as revoked for good.

Its pull-request qualification (PRD 0040 A-50) updates to a release that is signed with the overlap key, commits a further key and drops the installed release's signing key. It checks the order in the Registry's journal, and that the Registry's trust then holds exactly that release's keys. The checkout's `suite.sh update` runs the same index-key steps, and its upgrade qualification replaces an installation's index key and checks that the update configures the new fingerprint (A-44).

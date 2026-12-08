# Source history

The public FuzzyPeanut repository begins with a **publication snapshot**: a single commit containing the reviewed tree of the native rewrite. The detailed development history before that point is kept privately by the project. It includes per-feature branches, qualification records and integration commits. Every verification record, PRD and piece of evidence referenced from this repository is included in the snapshot itself.

- The snapshot commit message names the exact private source commit it was produced from, so the published tree can be traced to the development baseline.
- Commit hashes quoted in older records (`STATUS.md`, `docs/verification-*.md`, PRDs) refer to that private history. They identify the reviewed state at the time and cannot be resolved in the public repository.
- All original material is attributed to "The FuzzyPeanut Authors" under Apache-2.0 ([NOTICE](../NOTICE)). Third-party attribution is preserved in [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) and the component notice records.
- Development after the snapshot happens in public. Every contribution is signed off under the [Developer Certificate of Origin](../CONTRIBUTING.md#license-and-sign-off).

## Keeping the public history clean

The private history must never be merged into or pushed to the public repository. It has a different root commit and contains personal commit addresses. These safeguards apply:

- **History check.** The required `History` workflow fails any pull request or push to `main` whose history has a root other than the publication snapshot. Maintainers can also list addresses that must never appear in commits in the `BLOCKED_COMMIT_EMAILS` repository secret, so the addresses are not written into the repository.
- **Server-side email protection.** Maintainers enable GitHub's **Keep my email addresses private** and **Block command line pushes that expose my email** settings.
- **Separate clone.** Maintainers work in a fresh clone of the public repository, never in a private checkout with the public repository added as a remote. Set the public identity in that clone:

  ```bash
  git clone git@github.com:fuzzypeanut/fuzzypeanut.git && cd fuzzypeanut
  git config user.name "<GitHub login>"
  git config user.email "<ID>+<login>@users.noreply.github.com"
  ```

- **Porting unpublished work.** Bring changes from a private branch across as a patch, never with `merge`, `cherry-pick` or `am`, which carry the original commits or author addresses:

  ```bash
  git -C <private checkout> diff <published source commit> <private branch> >change.patch   # review it first
  git apply --index change.patch && git commit -s
  ```

  Review the patch for private deployment state, internal reports and personal data before applying it.

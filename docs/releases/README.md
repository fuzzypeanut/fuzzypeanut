# Release records

`X.Y.Z.json` allows the promotion of one tested development release to the stable release `X.Y.Z` ([PRD 0095](../../prds/Todo/0095-stable-releases.md) R-14, R-15). The [stable workflow](../../.github/workflows/stable.yml) refuses to start without it. `tools/distribution/release-gates.py docs/releases/X.Y.Z.json` checks it.

```json
{
  "schemaVersion": 1,
  "version": "X.Y.Z",
  "candidate": { "version": "0.1.0-dev.N", "digest": "sha256:<of the candidate's published suite.json>" },
  "gates": {
    "G-1": { "outcome": "passed", "candidate": "sha256:<the same digest>", "evidence": ["https://github.com/…"] },
    "G-9": { "outcome": "approved", "candidate": "sha256:<the same digest>", "evidence": ["https://github.com/…"], "by": "<the owner>", "date": "YYYY-MM-DD" }
  }
}
```

- All nine [gates](../../prds/Todo/0095-stable-releases.md#gates-that-block-100) must be there. G-1 to G-8 are `passed`; an open one says `open`, and the promotion is refused. A gate may have a `note`, for example to name a reviewed exception.
- Every gate repeats the digest of the candidate it was tested on. After a new candidate, test again; do not only replace the digest.
- The check proves that the record is complete, not that the evidence is true. The reviewers of the pull request check that.
- **Only the owner enters G-9**, in a pull request that the owner merges. No agent or workflow may write it.
- A candidate can be promoted for 30 days after it was made.

Get the digest from the published release: `curl -fsS https://fuzzypeanut.github.io/fuzzypeanut/dev/suite.json | sha256sum`. Check that its `version` is the candidate's, because the address always serves the newest development release.

The workflow [Candidate qualification](../../.github/workflows/candidate.yml), started by hand with that version and digest, installs the published release with its own `install.sh` on Compose and Restricted K3s, and runs the accessibility and CalDAV tests on it, on request also the Office tests. Its summary names the digest. It covers the automated part of G-3, the CalDAV part of G-6 and, with the Office tests, the automated part of G-5. Whether another kind of run is enough for a gate is not decided.

## Release notes for the next release

What an operator must know before the update. Copy it into the notes of the release and then clear it here. A [draft of the notes for 1.0.0](1.0.0-notes.md) exists, with [the evidence for each statement](1.0.0-notes-evidence.md).

- The Registry now refuses a new package that does not declare its settings. An installation from a source that was confirmed before the update but not yet downloaded is refused afterwards if its package has no declaration. Packages that are already stored keep working and can be reinstalled.

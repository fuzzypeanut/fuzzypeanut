# Release records

## Notes for plugin authors

**First release after 1.0.0.** A version range that names a prerelease, such as `>=1.0.0-dev.1 <2.0.0`, now accepts every prerelease between its bounds, for example `1.0.1-dev.1`. Before, it accepted only prereleases of the version it names. If you want stable versions only, name none: `>=1.0.0 <2.0.0`. An older Registry still applies the old rule, so update the platform before its applications; `suite.sh update` does it in this order.

## The record of a release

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

# Official container distribution

Owner authorization covers local artifacts and CI review. GHCR publication requires separate owner approval and resolution of the applicable binary release gates.

| Gate | Acceptance |
| --- | --- |
| D-1 | Build the same first-party image inventory for Linux AMD64 and ARM64 from digest-pinned inputs and locked dependencies, with Cargo limited to four jobs. |
| D-2 | Produce a digest-indexed suite candidate, preserving independent application versions and validating that each architecture has the exact same component set. |
| D-3 | Verify Registry compatibility and provenance and attach SBOMs, complete approved per-image license notices, and vulnerability results to the exact candidate digests. Fail the release when required evidence is missing. |
| D-4 | Sign the assembled release contract using externally established release trust. Verify the signature before deployment consumes any reference. |
| D-5 | Publish to GHCR only through a separately reviewed release job after the owner authorizes distribution. No package write permissions are needed for the candidate workflow. |

The foundation [binary qualification gates](0009-foundation-release-qualification.md) and [complete-suite installation criteria](0007-installation-complete-suite.md) remain applicable.

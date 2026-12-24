# Contacts R-7 preservation and removal candidate

Date: 2026-12-23

This evidence is scoped to removing the frozen Contacts source from the platform repository. It does not claim an official release or production qualification.

## Preserved source

- Authoritative repository: `https://github.com/fuzzypeanut/contacts`
- Merged commit: `b7e50324355da4f0d7bbd98a6212ea035712c60b`
- Parent main commit: `a8718d70b7df18c7d0a79372f950da651c73f53f`
- Suite version: `1.0.0-dev.28`
- The standalone tree contains a counterpart for every file in the former `components/contacts-starter` tree. Its expected independent-only files include CI, compatibility, release, license and installation harnesses.
- The candidate includes Contacts PR #8 (replay-safe import handling) and PR #9 (creation receipts retained through signed uninstall/reinstall).

## Standalone hosted evidence

At the candidate's parent main commit, GitHub Actions completed successfully:

- CI run 51410085047
- Compatibility run 51410085023
- Release run 51410085208
- History run 51410085094

The Release workflow builds the signed dry-run artifact and installs it through the standard source path with test-only keys. PR #9 extends that installation check to verify the retained creation receipt after reinstall. Contacts PR #10 assigns dev.28 to the changed artifact; its own hosted checks remain required before the platform candidate can advance.

## Platform boundary

The platform already selects Contacts with `component_source contacts` from `compat/suite.json` for application builds, frontend and manifest checks, service and unit qualification, distribution images, release packaging, and installer publication. The exact Git commit is fetched and verified; release code ignores contributor checkout overrides. Deleting `components/contacts-starter` therefore removes the obsolete fallback rather than moving implementation into core.

## Pending verification

With the core Contacts tree absent, AMD64 Docker passed `bash tools/distribution/qualify-ci.sh frontend calendar` and `bash tools/distribution/qualify-ci.sh frontend contacts-starter`, including manifest and capability checks. The removal remains a candidate until the platform pull request passes the existing Docker-only hosted workflows, including the complete-suite Compose and Helm lanes, retained-data upgrade, native qualification on both architectures where applicable, release dry run and container candidates. Failures block R-7 completion and must not be waived by this document.

## Calendar manifest qualification

Calendar `7929ccf` (Calendar #9) obtains the lookup contract from its standalone Contacts pin. The dev.18 Calendar application, Dockerfiles and manifest template are unchanged. Contacts `71e5ab8` and the suite’s merged dev.28 `b7e5032` contain the identical `contact-suggestions.openapi.json` blob `9e3fb3298f4ec477563080121b1a30edb1c0e02a`. The Contacts #10 head and merge trees are identical.

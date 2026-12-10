# Follow-up PRD — Foundation release qualification

Owner-approved transfer from [PRD 0004](../Done/0004-shell-design-sdks.md#controlled-development-integration).

## Dependencies

PRDs 0001–0005, architecture and security contracts, verification records and the production disposition register.

## Acceptance and traceability

- Manual screen-reader verification is mandatory for release. Preserve keyboard, responsive widths, typography and zoom, theme, density, forced colors, reduced motion and broader accessibility requirements plus automated regressions.
- Qualify native ARM64, complete deployment resource evidence, production failure and recovery, downstream Gateway/Shell/cache/subscription revocation, and the full production deployment and security gates on the applicable Compose and Helm targets.
- Retain production vulnerability remediation and digest-scoped security obligations. Keep the fixture-projected workload credential limitation explicit and qualify supported provisioning before production release.

## Third-party notices and license bundles (owner direction, 2026-12-08)

Every binary release is blocked until each published artifact carries its own notices. The artifacts are each container image, frontend bundle, signed plugin package, SDK package and Helm chart.

| ID | Requirement |
| --- | --- |
| N-1 | The release pipeline generates, for each artifact, a notice bundle with the full license text and copyright notices of every third-party component it contains, together with the FuzzyPeanut `LICENSE` and `NOTICE`. For an image this covers the Rust crates and the standard library, musl and the root certificates of each statically linked binary. For a frontend it covers the bundled npm packages and fonts. |
| N-2 | The bundle ships inside the artifact (for example `/usr/share/licenses/` or a bundled `LICENSES` file) and is also published next to it. |
| N-3 | Generation comes from the locked dependency graph and the built artifact, not from hand-maintained lists. The SPDX SBOM and the notice bundle come from the same inputs. |
| N-4 | MPL-2.0 components include their source-availability statement. OFL fonts include their license and copyright notices. |
| N-5 | The release fails if any component in an artifact has an undeclared license, a license outside the approved policy ([docs/licenses](../../docs/licenses/README.md#dependency-licensing-policy)), or a missing notice. |

## Verification status

Automated browser accessibility checks, live AMD64 Compose and Restricted K3s slices, and emulated ARM64 passed. Manual screen-reader, native ARM64 and full production qualification remain open. [Original acceptance](../Done/0004-shell-design-sdks.md) · [Verification record](../../docs/verification-prd-0004.md)

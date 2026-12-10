# Container candidate builds

The candidate workflow builds AMD64 and ARM64 OCI archives using native GitHub runners. It uses the existing component Dockerfiles, pins the target platform, limits Cargo to four jobs, and requests BuildKit provenance and SPDX SBOMs. The verifier checks artifact digests, platform and the SBOM and provenance subjects. Naming follows the intended GHCR repository layout. The workflow records verified digests in CI and keeps all OCI archives on the ephemeral runner. It has GitHub contents read access only.

For a local candidate, use a Docker Buildx builder with the docker-container driver. For Shell, first build Gateway into the same output directory. For example:

```bash
bash tools/distribution/build-image.sh gateway amd64 /tmp/fp-oci
bash tools/distribution/build-image.sh shell amd64 /tmp/fp-oci
```

Every candidate is scanned with a digest-pinned Trivy image whose signature was verified before pinning; the repository variable `FP_TRIVY_IMAGE` can select another reviewed digest. The scan produces a JSON report per candidate and fails on high or critical vulnerabilities. BuildKit SBOM coverage of static Rust binaries and frontend dependencies still needs independent verification. Current output is a development candidate without complete per-artifact redistribution notices, suite assembly, release signing, or binary approval. These gates must hold before a separately reviewed publication workflow is enabled. See the [distribution PRD](../../prds/Todo/0010-official-container-distribution.md).

Use `python3 tools/distribution/assemble-suite.py inputs.json ARTIFACTS` to
assemble an unsigned candidate from the verified archives. `ARTIFACTS` holds
`amd64/` and `arm64/`. The inputs supply a suite `version` and `platforms`
with per-architecture `infrastructure` digest references and `packages`
containing the seven Registry candidate records (`version` and `digest`).
The assembler verifies the OCI bytes again and keeps app versions independent
of the suite version. Package metadata must come from actual Registry admission.
This step does not create or publish a multi-platform GHCR index.

Produce the `packages` records with `verify-packages.sh`. It runs the exact
digest-pinned local Registry on each target architecture without networking,
uses an externally supplied publisher trust file, checks SDK compatibility and
package blobs, and ties each signed manifest to the corresponding candidate OCI
digest. The package directory contains `<app>.json` signed manifests and a
`blobs/` content store in the existing Registry format. Review and supply the
infrastructure pins separately.

For a locally authorized candidate, `sign-suite-candidate.sh` signs the exact
manifest bytes with a local test key in a network-disabled container. Redirect
stdout to the detached signature file. The installer verifies this format using
a separately supplied public key. Official release key custody, package
publication and acceptance of any production signing identity remain separate.

Hosted CI builds independent images in parallel on standard
`ubuntu-24.04` and `ubuntu-24.04-arm` runners. Shell and Gateway share a job and
a local BuildKit builder. Cargo download caches and Docker layers are scoped to
the runner. The frontend jobs cache lockfile-keyed npm dependencies across
runs. Cancellation supersedes earlier jobs for the same pull request branch.

Native qualification runs frontend, service and manifest checks on standard
runners. After the workflow is available on main, dispatch it to run the real
signed Mail, Files and Office Compose scenario and an independent hosted K3s
readiness and Restricted admission probe. The probe does not qualify signed
application interoperability on K3s. The Compose leg reserves runner disk by
removing the unused Android SDK and uses the containerd image store only on its
disposable hosted VM. No OCI archives are uploaded, and qualification evidence
in the job logs does not include the private fixture state.

# shellcheck shell=bash
# The vulnerability scanner of every candidate and release. Sourced by scan-image.sh, scan-infrastructure.sh and
# release.sh. The digest is here and nowhere else, except in plugin-candidate.yml, whose pinned tools are older than this
# file; tests/channels.py compares the two. A change needs a reviewed commit: no repository variable selects a scanner,
# because whoever can write one could otherwise hide a finding from the owner who approves the release.
#
# Trivy 0.77.0 (revision 4443afac), multi-architecture index. Its keyless signature was verified with cosign against the
# aquasecurity/trivy release workflow identity before pinning.
trivy_image=aquasec/trivy@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36
# For tests only, FP_TRIVY_IMAGE names a stand-in in a registry on this machine.
scanner=${FP_TRIVY_IMAGE:-$trivy_image}
[[ "$scanner" == "$trivy_image" || "$scanner" =~ ^localhost:[0-9]+/[a-z0-9./_-]+@sha256:[a-f0-9]{64}$ ]] ||
    { echo "Refused: $scanner is not the scanner that tools/distribution/scanner.sh names" >&2; exit 2; }

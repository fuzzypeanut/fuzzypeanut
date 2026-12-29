#!/usr/bin/env bash
# Negative checks of scan-infrastructure.sh with a recorded scanner: no image is pulled and no database is read.
set -euo pipefail
script=$(realpath "$(dirname "$0")/../scan-infrastructure.sh")
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
mkdir -p "$root"/{bin,docs,tools/installer/tests,components/deploy/helm/suite}
digest() { printf '%s@sha256:%064d' "$1" "$2"; }
db=$(digest postgres 1) store=$(digest versity/versitygw 2) old=$(digest postgres 3)
echo "image: postgres:18-trixie@${db#*@}" >"$root/components/deploy/compose.yaml"
echo "image: $(digest rabbitmq:4 9)" >>"$root/components/deploy/compose.yaml"      # foundation only, not scanned
echo "postgres: docker.io/library/$db" >"$root/components/deploy/helm/suite/values.yaml"
echo "image: $store" >"$root/tools/installer/compose.yaml"
echo "image: $(digest greenmail 8)" >"$root/tools/installer/tests/fixture.yaml"    # test tooling, not scanned
# The stand-in scanner: the last argument is the image; a report exists only for the two pinned images.
cat >"$root/bin/docker" <<'SH'
#!/usr/bin/env bash
image=${!#}
cat "$FP_ROOT/reports/${image##*:}"
SH
chmod +x "$root/bin/docker"
mkdir "$root/reports"
report() {
    jq -n --argjson findings "$2" '{Metadata: {ImageConfig: {architecture: "amd64"}}, Results: [{Vulnerabilities: $findings}]}' \
        >"$root/reports/${1##*:}"
}
finding() { printf '{"Severity":"%s","VulnerabilityID":"%s","PkgName":"%s"}' "$@"; }
export FP_ROOT=$root FP_TRIVY_IMAGE=localhost:5000/$(digest scanner 7) PATH="$root/bin:$PATH"
list() { printf '%s\t%s\t%s\t%s\n' "$@"; }
reset() {
    report "$db" "[$(finding HIGH CVE-1 libc), $(finding CRITICAL CVE-2 libxml2)]"
    report "$store" '[]'
    { list image severity advisory package; list "$db" HIGH CVE-1 libc; list "$db" CRITICAL CVE-2 libxml2; } \
        >"$root/docs/infrastructure-findings.tsv"
}
expect() {
    local wanted=$1 text=$2 status=0
    bash "$script" >"$root/out" 2>&1 || status=$?
    [[ $status == "$wanted" ]] && grep -qF -- "$text" "$root/out" ||
        { echo "FAIL $3: exit $status, wanted $wanted and '$text'" >&2; cat "$root/out" >&2; exit 1; }
    echo "PASS $3"
}
reset
expect 0 "| \`$db\` | 1 | 1 |" 'listed findings pass and are still counted as open'
grep -q 'All of them are open' "$root/out"
report "$store" "[$(finding HIGH CVE-3 stdlib)]"
expect 1 "- $store HIGH CVE-3 stdlib" 'an unlisted finding fails'
reset; report "$db" "[$(finding CRITICAL CVE-1 libc), $(finding CRITICAL CVE-2 libxml2)]"
expect 1 "- $db CRITICAL CVE-1 libc" 'a listed finding that became critical fails'
reset; list "$old" HIGH CVE-1 libc >>"$root/docs/infrastructure-findings.tsv"
expect 1 "- $old" 'a listed image that is no longer pinned fails'
reset; report "$db" "[$(finding HIGH CVE-1 libc)]"
expect 0 "- $db CRITICAL CVE-2 libxml2" 'a finding that disappeared is reported'
reset; rm "$root/reports/${store##*:}"
expect 1 "The scan of $store failed" 'a failed scan fails'
reset; echo '{"Metadata":{"ImageConfig":{"architecture":"amd64"}}}' >"$root/reports/${store##*:}"
expect 1 'recognized no AMD64 packages' 'an empty scan fails'

#!/usr/bin/env bash
# third-party/sqlx-core is the published crate with two corrected functions (third-party/README.md). Shows the
# difference from the published crate and fails when it is not exactly third-party/sqlx-core.patch, or when a function is
# not the one of the release it comes from. Downloads both releases from crates.io, checked against their SHA-256.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
copy=third-party/sqlx-core
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
release() {
    curl -fsSL --retry 3 -o "$work/$1.crate" "https://static.crates.io/crates/sqlx-core/sqlx-core-$1.crate"
    echo "$2  $work/$1.crate" | sha256sum -c --quiet -
    tar -xzf "$work/$1.crate" -C "$work"
}
release 0.8.6 ee6798b1838b6a0f69c007c133b8df5866302197e404e8b6ee8ed3e3a5e68dc6
release 0.9.1 c08f9787cc5aff062567dea2205f8ae37a617b04342633ab4f74944858ea6072
files() { (cd "$1" && find . ! -type d | LC_ALL=C sort); }
diff <(files "$work/sqlx-core-0.8.6") <(files "$copy")
[[ -z "$(git ls-files -s -- "$copy" | grep -v '^100644 ')" ]] || { echo 'A file of the copy has another mode.' >&2; exit 1; }
mkdir "$work/third-party"
cp -R "$copy" "$work/$copy"
status=0
(cd "$work" && diff -ru sqlx-core-0.8.6 "$copy") >"$work/raw" || status=$?
[[ $status == 1 ]] || { echo 'The copy could not be compared, or has no corrections.' >&2; exit 1; }
# Without the times of the files.
sed -E 's/^((---|\+\+\+) [^\t]*)\t.*/\1/' "$work/raw" >"$work/difference"
cat "$work/difference"
cmp "$work/difference" third-party/sqlx-core.patch
echo 'PASS the copy differs from the published crate only by the expected corrections'
# body FILE NAME: the function with its documentation, up to its closing brace.
body() {
    awk -v name="fn $2(" '
        { text = text $0 "\n" }
        index($0, name) { found = 1 }
        $0 == "    }" { if (found) { printf "%s", text; exit } text = "" }
    ' "$1"
}
for place in util.rs:poll_ready tls_rustls.rs:poll_flush; do
    path=src/net/tls/${place%:*}
    ours=$(body "$copy/$path" "${place#*:}")
    [[ -n $ours && $ours == "$(body "$work/sqlx-core-0.9.1/$path" "${place#*:}")" ]] ||
        { echo "$place is not the function of sqlx-core 0.9.1." >&2; exit 1; }
done
echo 'PASS both corrected functions are those of sqlx-core 0.9.1'

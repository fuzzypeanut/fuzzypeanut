#!/usr/bin/env bash
# Negative checks of the notice policy (PRD 0040 A-1, PRD 0061 N-5): license expressions as the bundled npm packages
# declare them, a Go module without a reviewed license file, and a seeded crate under GPL-3.0-only, which notices.sh must
# refuse.
set -euo pipefail
cd "$(dirname "$0")/../../.."
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
docker run --rm --network none -v "$PWD/tools/distribution/notices:/tools:ro" -v "$PWD/LICENSE:/LICENSE:ro" "$python" python -I -c '
import sys
sys.path.insert(0, "/tools")
from assemble import satisfies
accepted = {"MIT", "Apache-2.0", "ISC", "Apache-2.0 WITH LLVM-exception"}
for expression in ("MIT", "(MPL-2.0 OR Apache-2.0)", "(MIT OR GPL-3.0-or-later)", "MIT/Apache-2.0",
                   "MIT OR SEE LICENSE IN FEEL-FREE.md", "(MIT AND ISC)", "Apache-2.0 WITH LLVM-exception OR GPL-2.0"):
    assert satisfies(expression, accepted), expression
for expression in ("GPL-3.0-only", "MIT AND GPL-2.0-only", "SEE LICENSE IN LICENSE", "", "BUSL-1.1", "SSPL-1.0",
                   "UNLICENSED", "MPL-2.0", "(MIT AND (ISC AND AGPL-3.0-only))"):
    assert not satisfies(expression, accepted), expression
print("license expression policy: ok")
import json, tempfile
from pathlib import Path
from assemble import npm
with tempfile.TemporaryDirectory() as directory:
    inputs = Path(directory)
    (inputs / "spdx").mkdir()
    (inputs / "spdx/MIT.json").write_text(json.dumps({"licenseText": "Standard text of MIT"}))
    (inputs / "package.json").write_text("{}")
    package = {"name": "a", "version": "1.0.0", "license": "MIT", "path": directory, "comments": [], "notice": "Attribution of a"}
    for text, refused, license in (("Text of a", None, "Text of a"), (None, None, "Standard text of MIT"),
                                   (None, "Copyright A, under MIT", "Standard text of MIT")):
        (inputs / "npm-modules.json").write_text(json.dumps([{**package, "text": text, "refused": refused}]))
        errors = []
        _, texts = npm(inputs, {"accepted": accepted}, errors)
        assert not errors and f"{license}\n\nAttribution of a" in texts[0], texts
        assert (refused or "ships no license file") in texts[0] or text, texts
        assert not (refused and "ships no license file" in texts[0]), texts
print("a package'"'"'s NOTICE accompanies its license and never replaces it: ok")
from assemble import golang
with tempfile.TemporaryDirectory() as directory:
    inputs = Path(directory)
    (inputs / "go-version.txt").write_text("go1.0.0\n")
    (inputs / "go-LICENSE").write_bytes(Path("/LICENSE").read_bytes())
    (inputs / "go-PATENTS").write_text("Patent grant")
    module = inputs / "module"
    (module / "inner").mkdir(parents=True)
    line = f"example.org/a/b/c\tv1.0.0\t{module}\t{module}/inner\t\n"
    (inputs / "go-packages.tsv").write_text(line)
    def result():
        errors = []
        return golang(inputs, {"accepted": accepted}, errors), errors
    _, errors = result()
    assert errors == ["Go module example.org/a/b/c v1.0.0 has no license file"], errors
    (module / "LICENSE").write_bytes(Path("/LICENSE").read_bytes())
    (components, texts, mpl, _), errors = result()
    assert not errors and not mpl, errors
    assert components[0]["purl"] == "pkg:golang/example.org/a/b@v1.0.0#c", components
    (module / "inner/LICENSE").write_text("Terms nobody has reviewed")
    _, errors = result()
    assert errors == ["Go module example.org/a/b/c v1.0.0: inner/LICENSE is not a reviewed license file (go.toml)"], errors
print("a Go module without a reviewed license file: refused")'
docker run --rm --network none -v "$PWD/tools/distribution/notices:/tools:ro" \
    node@sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623 node --test /tools/notices.test.mjs
# The Shell's build puts its notices in its script with the same code (components/shell/Dockerfile sees only the Shell).
cmp tools/distribution/notices/notices.mjs components/shell/notices.mjs
out=$(mktemp -d)
trap 'rm -rf -- "$out"' EXIT
if log=$(bash tools/distribution/notices.sh tools/distribution/tests/notice-policy seeded amd64 "$out" 2>&1); then
    echo 'FAIL: a crate under GPL-3.0-only was accepted' >&2
    exit 1
fi
if ! grep -q 'failed to satisfy license requirements' <<<"$log" || ! grep -q 'GPL-3.0-only' <<<"$log"; then
    printf '%s\nFAIL: notices.sh failed for another reason\n' "$log" >&2
    exit 1
fi
echo 'seeded GPL-3.0-only crate: refused'

# Every pinned repository must supply its own build and notice inputs.
jq -er '.components[] | .image // (.id | ltrimstr("org.fuzzypeanut."))' compat/suite.json | sort >"$out/pins"
awk '$2 == "@suite" && $3 == "Dockerfile" { print $1 }' tools/distribution/images.tsv | sort >"$out/contexts"
diff -u "$out/pins" "$out/contexts"

# A repository root with its own NOTICE and no platform tree.
app="$out/example"
mkdir "$app"
cp LICENSE "$app/"
if log=$(bash tools/distribution/notices.sh --standalone "$app" example amd64 "$out/incomplete" 2>&1); then
    echo 'FAIL: a standalone project without its own NOTICE produced a notice bundle' >&2
    exit 1
fi
grep -q 'NOTICE' <<<"$log"
printf 'Standalone example\n' >"$app/NOTICE"
bash tools/distribution/notices.sh --standalone "$app" example amd64 "$out/bundle"
cmp "$app/LICENSE" "$out/bundle/LICENSE"
cmp "$app/NOTICE" "$out/bundle/NOTICE"
cp tools/distribution/tests/notice-policy/components/seeded/Cargo.toml "$app/"
if log=$(bash tools/distribution/notices.sh --standalone "$app" example amd64 "$out/missing" 2>&1); then
    echo 'FAIL: a standalone Rust project without its lockfile produced a notice bundle' >&2
    exit 1
fi
grep -q 'Cargo.lock' <<<"$log"
echo 'PASS standalone and core inventory, independent notices and required Rust lockfile'

# A released frontend module carries its own notices, stays valid JavaScript and cannot outgrow the Gateway's limit.
# shellcheck source=tools/distribution/oci.sh
source tools/distribution/oci.sh
module="$out/module"
mkdir "$module"
printf 'Example 1.0.0 MIT\nCopyright (c) Example */ globalThis.escaped = true /*\n' >"$module/FRONTEND-NOTICES.txt"
tar -cf "$module/with.notices.tar" -C "$module" ./FRONTEND-NOTICES.txt
tar -cf "$module/without.notices.tar" -T /dev/null
printf 'export const answer = 42;' >"$module/main.mjs"
refuse_module() {
    if module_notices "$1" "$2" "$3" >"$out/module.log" 2>&1; then
        echo "FAIL: $4" >&2
        exit 1
    fi
    grep -q "$5" "$out/module.log"
}
refuse_module check "$module/with.notices.tar" "$module/main.mjs" 'accepted a module without notices' 'does not carry'
refuse_module attach "$module/without.notices.tar" "$module/main.mjs" 'accepted a bundle without frontend notices' 'holds no'
module_notices attach "$module/with.notices.tar" "$module/main.mjs"
module_notices check "$module/with.notices.tar" "$module/main.mjs"
refuse_module attach "$module/with.notices.tar" "$module/main.mjs" 'attached the notices twice' 'already carries'
docker run --rm --network none -v "$module:/module:ro" \
    node@sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623 node --input-type=module -e '
    const {answer} = await import("/module/main.mjs");
    if (answer !== 42 || globalThis.escaped) throw new Error("The notices changed the module");'
head -c 4194304 /dev/zero | tr '\0' ' ' >"$module/large.mjs"
refuse_module attach "$module/with.notices.tar" "$module/large.mjs" 'accepted a module the Gateway would refuse' 'serves at most'
echo 'PASS notices inside the frontend module'

# The developer path reads the plugin's own commit and cannot silently omit its web inventory.
builder=$PWD/tools/distribution/build-plugin.sh
cp tools/distribution/tests/notice-policy/components/seeded/{Dockerfile,Cargo.lock} "$app/"
cp "$app/Dockerfile" "$app/Web.Dockerfile"
(
    cd "$app"
    git init -q
    git add .
    git -c user.name=Fixture -c user.email=fixture@example.invalid commit --no-gpg-sign -q -s -m 'Web plugin fixture'
    # Neither an uncommitted config nor a missing config is part of the signed source.
    printf 'export default {}\n' >vite.config.ts
    if log=$(bash "$builder" example-org/example amd64 "$out/image" 2>&1); then
        echo 'FAIL: accepted a Web.Dockerfile without a notice configuration' >&2
        exit 1
    fi
    grep -q 'Web.Dockerfile and its Vite' <<<"$log"
    if log=$(bash "$builder" example-org/example amd64 "$out/image" vite.config.ts 2>&1); then
        echo 'FAIL: accepted an uncommitted Vite configuration' >&2
        exit 1
    fi
    grep -q 'configuration in the committed tree' <<<"$log"
    sed -i 's/^license = .*/license-file = "LICENSE"/' Cargo.toml
    git add Cargo.toml vite.config.ts
    git -c user.name=Fixture -c user.email=fixture@example.invalid commit --no-gpg-sign -q -s -m 'File license fixture'
    if log=$(bash "$builder" example-org/example amd64 "$out/image" vite.config.ts 2>&1); then
        echo 'FAIL: accepted an image without an SPDX label' >&2
        exit 1
    fi
    grep -q 'needs an SPDX expression in package.license' <<<"$log"
)
echo 'PASS standalone image builds require the committed web notice inputs'

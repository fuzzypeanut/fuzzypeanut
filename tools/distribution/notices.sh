#!/usr/bin/env bash
# Generates the license notice bundle of one artifact (PRD 0061 N-1 to N-5) from its locked dependency graph.
#
#   notices.sh [--standalone] SOURCE COMPONENT amd64|arm64 OUTPUT_DIRECTORY [VITE_CONFIG...]
#
# For core, COMPONENT is a directory under SOURCE/components. With --standalone,
# SOURCE is the component repository itself and supplies its own LICENSE and NOTICE.
# Rust: cargo-about resolves the crates compiled for the target from Cargo.lock and applies the policy in
# notices/about.toml; `cargo tree` independently lists the same graph, and the two must agree. The Rust standard
# library notice and the musl package copyright come from the toolchain image the Dockerfile builds with.
# Go: `go list` names the packages compiled for the target, from modules that go.sum verifies. Their license files must be
# those reviewed in notices/go.toml. The SBOM check of describe_image.py compares the result with the binary's own list.
# npm: the component's own Vite builds run from its lock file with a read-only plugin (notices/vite-modules.mjs) that
# lists the packages in the bundle and their license texts, including code vendored inside a package (notices.mjs). A
# package that ships no license file gets the SPDX standard text of its declared license (spdx-license-list), with
# the author from its package.json, as cargo-about does for crates.
# assemble.py applies the policy, writes the notices and a CycloneDX inventory of the same components, which the
# BuildKit SBOM scanner reads from the image. Every step runs in a digest-pinned container.
set -euo pipefail
standalone=false
if [[ ${1:-} == --standalone ]]; then standalone=true; shift; fi
[[ $# -ge 4 ]] || { echo 'Usage: notices.sh [--standalone] SOURCE COMPONENT amd64|arm64 OUTPUT_DIRECTORY [VITE_CONFIG...]' >&2; exit 2; }
source=$(cd "$1" && pwd -P) component=$2 arch=$3
shift 3
case "$arch" in amd64) target=x86_64-unknown-linux-musl ;; arm64) target=aarch64-unknown-linux-musl ;; *) exit 2 ;; esac
dir="$source/components/$component"
manifest="components/$component/Cargo.toml"
if $standalone; then
    dir="$source"
    manifest=Cargo.toml
    for file in LICENSE NOTICE; do
        if [[ ! -f "$dir/$file" || ! -s "$dir/$file" || -L "$dir/$file" ]]; then
            echo "$component: expected a nonempty $file in the standalone repository." >&2
            exit 1
        fi
    done
    if [[ -f "$dir/Cargo.toml" && ( ! -f "$dir/Cargo.lock" || ! -s "$dir/Cargo.lock" || -L "$dir/Cargo.lock" ) ]]; then
        echo "$component: standalone Rust builds require Cargo.lock." >&2
        exit 1
    fi
fi
[[ "$component" =~ ^[a-z0-9-]+$ && -d "$dir" ]] || { echo "Unknown component $component" >&2; exit 2; }
mkdir -p "$1"
output=$(cd "$1" && pwd -P)
shift
tools=$(cd "$(dirname "$0")/notices" && pwd -P)
node=node@sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
# cargo-about 0.9.3 release binaries (EmbarkStudios/cargo-about), checked against their published SHA-256.
about_version=0.9.3
about_x86_64=3ad1e94ea1e63d69d1961f4fb15ccbbe9575d906111f96d2cb4dce6df48f71b4
about_aarch64=eb4d9ff6ebd2518152a8308729431a04b3836e71d2bd5ead7aea69f91a71162e

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/in" "$work/cargo" "$work/go"
uid="$(id -u):$(id -g)"

if [[ -f "$dir/Cargo.lock" ]]; then
    # The same toolchain image and musl package the Dockerfile builds with.
    rust=$(grep -om1 'rust@sha256:[0-9a-f]\{64\}' "$dir/Dockerfile")
    musl=$(grep -om1 'musl-tools=[^ ]*' "$dir/Dockerfile")
    docker run --rm -e CARGO_HOME=/cargo -e "ABOUT=$about_version" -e "MANIFEST=$manifest" -e "TARGET=$target" \
        -e "MUSL=$musl" -e "OWNER=$uid" -e "SUM_x86_64=$about_x86_64" -e "SUM_aarch64=$about_aarch64" \
        -v "$work/cargo:/cargo" -v "$source:/src:ro" -v "$tools:/tools:ro" -v "$work/in:/out" "$rust" sh -ec '
        export DEBIAN_FRONTEND=noninteractive
        apt-get update -qq && apt-get install -qq -y --no-install-recommends "$MUSL" ca-certificates curl >/dev/null
        arch=$(uname -m)
        eval "sum=\$SUM_$arch"
        curl -fsSL -o /tmp/about.tgz \
            "https://github.com/EmbarkStudios/cargo-about/releases/download/$ABOUT/cargo-about-$ABOUT-$arch-unknown-linux-musl.tar.gz"
        echo "$sum  /tmp/about.tgz" | sha256sum -c - >/dev/null
        tar -xzf /tmp/about.tgz -C /tmp --strip-components 1
        manifest="/src/$MANIFEST"
        if ! /tmp/cargo-about generate --locked --format json -c /tools/about.toml --target "$TARGET" -m "$manifest" \
            -o /out/cargo-about.json 2>/tmp/about.log; then
            cat /tmp/about.log >&2
            exit 1
        fi
        cargo tree --locked --quiet -e normal --target "$TARGET" --prefix none -f "{p}" --manifest-path "$manifest" \
            >/out/cargo-tree.txt
        doc=$(rustc --print sysroot)/share/doc/rust
        cp "$doc/COPYRIGHT-library.html" /out/rust-COPYRIGHT-library.html
        rustc --version >/out/rustc-version.txt
        cp /usr/share/doc/musl/copyright /out/musl-copyright.txt
        dpkg-query -W -f "\${Version}" musl >/out/musl-version.txt
        chown -R "$OWNER" /out /cargo
    '
fi

if [[ -f "$dir/go.mod" ]]; then
    go=$(grep -om1 'golang@sha256:[0-9a-f]\{64\}' "$dir/Dockerfile")
    docker run --rm --user "$uid" -e HOME=/tmp -e GOMODCACHE=/go-modules -e GOFLAGS='-mod=readonly -modcacherw' \
        -e GOTOOLCHAIN=local -e CGO_ENABLED=0 -e GOOS=linux -e "GOARCH=$arch" \
        -v "$dir:/src:ro" -v "$work/go:/go-modules" -v "$work/in:/out" -w /src "$go" sh -ec '
        go list -deps -f "{{with .Module}}{{if not .Main}}{{.Path}}	{{.Version}}	{{.Dir}}	{{$.Dir}}	{{join $.EmbedFiles \"|\"}}{{end}}{{end}}" \
            . tool | sed "/^$/d" >/out/go-packages.tsv
        go env GOVERSION >/out/go-version.txt
        cp "$(go env GOROOT)/LICENSE" /out/go-LICENSE
        cp "$(go env GOROOT)/PATENTS" /out/go-PATENTS
    '
    [[ -s "$work/in/go-packages.tsv" ]] || { echo "$component: no Go modules were found." >&2; exit 1; }
fi

if [[ $# -gt 0 ]]; then
    mkdir -p "$work/tree"
    if $standalone; then
        # Collect rendered modules beside the design system pinned by this application's Web.Dockerfile.
        platform=$(jq -er '.platform | select(.repository == "https://github.com/fuzzypeanut/fuzzypeanut") | .commit' "$source/compat/suite.json")
        [[ "$platform" =~ ^[0-9a-f]{40}$ ]] || { echo "Invalid platform pin for $component" >&2; exit 1; }
        git init -q "$work/platform"
        git -C "$work/platform" -c transfer.fsckObjects=true fetch -q --depth 1 https://github.com/fuzzypeanut/fuzzypeanut "$platform"
        [[ $(git -C "$work/platform" rev-parse --verify 'FETCH_HEAD^{commit}') == "$platform" ]]
        git -C "$work/platform" archive FETCH_HEAD components/design-system/src | tar --strip-components=1 -xf - -C "$work/tree"
        cp -a "$source" "$work/tree/$component"
        web="/work/$component"
    else
        cp -a "$source/components" "$work/tree/"
        web="/work/components/$component"
        if [[ "$component" == shell ]]; then
            install -D -m 0644 "$source/contracts/settings/core-appearance-v1.json" "$work/tree/contracts/settings/core-appearance-v1.json"
        fi
    fi
    docker run --rm --user "$uid" -e HOME=/tmp -e npm_config_cache=/tmp/npm -v "$work/tree:/work" \
        -v "$tools:/tools:ro" -v "$work/in:/out" -w "$web" "$node" sh -ec '
        npm ci --no-audit --no-fund --loglevel=error
        [ -e ../node_modules ] || ln -s "$(basename "$PWD")/node_modules" ../node_modules
        node /tools/vite-modules.mjs /out/npm-modules.json "$@"
        mkdir /tmp/tool && cp /tools/package.json /tools/package-lock.json /tmp/tool/
        npm ci --prefix /tmp/tool --ignore-scripts --no-audit --no-fund --loglevel=error
        cp -r /tmp/tool/node_modules/spdx-license-list/licenses /out/spdx
    ' sh "$@"
fi

mkdir -p "$work/tree"
docker run --rm --network none --user "$uid" -v "$work/in:/in:ro" -v "$work/cargo:/cargo:ro" -v "$work/go:/go-modules:ro" -v "$work/tree:/work:ro" \
    -v "$source/LICENSE:/LICENSE:ro" -v "$source/NOTICE:/NOTICE:ro" -v "$tools:/tools:ro" -v "$output:/output" \
    -v "$source:/src:ro" "$python" python -I /tools/assemble.py --artifact "$component" --policy /tools/about.toml /in /output

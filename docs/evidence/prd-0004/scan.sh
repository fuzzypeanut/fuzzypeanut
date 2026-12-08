#!/usr/bin/env bash
set -euo pipefail
out=${1:?Supply a local evidence directory}
image=${FP_SCAN_SHELL_IMAGE:-fuzzypeanut-shell:prd0004-current}
lock_component=${FP_SCAN_RUNTIME_LOCK:-gateway}
root=$(mktemp -d /tmp/fp-shell-scan.XXXXXXXX)
trap 'rm -rf "$root"' EXIT
chmod 755 "$root"
mkdir -p "$out"
syft=anchore/syft@sha256:5999d209a342e55e9edf70bf8930fb5b86d8f2a783fa401178372c50e21b1d36
grype=anchore/grype@sha256:391bfda62888fb4e98ff5c4c81598f7431a3c1eac3f8519d69d1ff00df247c1d
docker image inspect "$image" --format '{{.Id}} {{.Os}}/{{.Architecture}} {{.Size}} bytes, user {{.Config.User}}'
docker save -o "$root/runtime.tar" "$image"
chmod 644 "$root/runtime.tar"
mkdir "$root/$lock_component"
cp "components/$lock_component/Cargo.lock" "$root/$lock_component/Cargo.lock"
targets=("$lock_component")
if [[ "$lock_component" == gateway ]]; then
    mkdir "$root/sdk" "$root/npm"
    cp components/sdk-rust/Cargo.lock "$root/sdk/Cargo.lock"
    cp components/shell/package-lock.json "$root/npm/package-lock.json"
    targets+=(sdk npm)
fi
docker run --rm --network none "$syft" version
docker run --rm --network none "$grype" version
docker run --rm --network none -e SYFT_CHECK_FOR_APP_UPDATE=false -v "$root:/scan:ro" "$syft" docker-archive:/scan/runtime.tar -o spdx-json > "$root/runtime.spdx.json"
for target in "${targets[@]}"; do
    input=Cargo.lock
    if [[ "$target" == npm ]]; then input=package-lock.json; fi
    docker run --rm --network none -e SYFT_CHECK_FOR_APP_UPDATE=false -v "$root:/scan:ro" "$syft" "file:/scan/$target/$input" -o spdx-json > "$root/$target.spdx.json"
done
for target in runtime "${targets[@]}"; do
    docker run --rm --network none -e GRYPE_DB_AUTO_UPDATE=false -e GRYPE_CHECK_FOR_APP_UPDATE=false -v "${FP_GRYPE_DB:-/tmp/fp-prd0002-grype}:/db:ro" -e GRYPE_DB_CACHE_DIR=/db -v "$root:/scan:ro" "$grype" "sbom:/scan/$target.spdx.json" -o json > "$root/$target.grype.json"
    jq -r --arg target "$target" '$target + " matches " + (.matches | length | tostring) + ", database " + .descriptor.db.status.built' "$root/$target.grype.json"
    for format in spdx grype; do
        gzip -nc "$root/$target.$format.json" > "$out/$target.$format.json.gz"
    done
done

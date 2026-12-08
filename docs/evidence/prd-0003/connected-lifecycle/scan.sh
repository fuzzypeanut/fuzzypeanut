set -eu
evidence=$1
root=$(mktemp -d /tmp/fp-prd0003-runtime-scan.XXXXXXXX)
chmod 755 "$root"
mkdir -p "$evidence"
syft=anchore/syft@sha256:5999d209a342e55e9edf70bf8930fb5b86d8f2a783fa401178372c50e21b1d36
grype=anchore/grype@sha256:391bfda62888fb4e98ff5c4c81598f7431a3c1eac3f8519d69d1ff00df247c1d
trap 'rm -rf "$root"' EXIT
for component in ${FP_SCAN_COMPONENTS:-registry deployment-controller gateway}; do
 case "$component" in
  registry) tag=${FP_REGISTRY_SCAN_TAG:-prd0003-lifecycle-tested} ;;
  deployment-controller) tag=${FP_CONTROLLER_SCAN_TAG:-prd0003-connected} ;;
  gateway) tag=prd0003-secured ;;
 esac
 image="fuzzypeanut-$component:$tag"
 docker image inspect "$image" --format "$component {{.Id}} {{.Os}}/{{.Architecture}} {{.Size}} {{.Config.User}}"
 docker save -o "$root/$component.tar" "$image"
 chmod 644 "$root/$component.tar"
 cid=$(docker create --network none "$image")
 docker cp "$cid:/usr/local/bin/fp-$component" "$root/fp-$component"
 docker rm "$cid" >/dev/null
 docker run --rm --network none -e SYFT_CHECK_FOR_APP_UPDATE=false -v "$root:/scan:ro" "$syft" "docker-archive:/scan/$component.tar" -o spdx-json >"$root/$component.runtime.spdx.json"
 docker run --rm --network none -e GRYPE_DB_AUTO_UPDATE=false -e GRYPE_CHECK_FOR_APP_UPDATE=false \
  -v /tmp/fp-prd0002-grype:/db:ro -e GRYPE_DB_CACHE_DIR=/db -v "$root:/scan:ro" \
  "$grype" "sbom:/scan/$component.runtime.spdx.json" -o json >"$root/$component.runtime.grype.json"
 jq -r --arg name "$component.runtime" '$name + " matches " + (.matches | length | tostring) + ", advisory database " + .descriptor.db.status.built' "$root/$component.runtime.grype.json"
 docker run --rm --network none -e SYFT_CHECK_FOR_APP_UPDATE=false -v "$PWD/components/$component/Cargo.lock:/src/Cargo.lock:ro"   "$syft" file:/src/Cargo.lock -o spdx-json >"$root/$component.cargo.spdx.json"
 docker run --rm --network none -e GRYPE_DB_AUTO_UPDATE=false -e GRYPE_CHECK_FOR_APP_UPDATE=false   -v /tmp/fp-prd0002-grype:/db:ro -e GRYPE_DB_CACHE_DIR=/db -v "$root:/scan:ro"   "$grype" "sbom:/scan/$component.cargo.spdx.json" -o json >"$root/$component.cargo.grype.json"
 jq -r --arg name "$component.cargo" '$name + " packages matched " + (.matches | length | tostring) + ", advisory database " + .descriptor.db.status.built' "$root/$component.cargo.grype.json"
 for input in runtime cargo; do
  for artifact in spdx grype; do
   gzip -nc "$root/$component.$input.$artifact.json" >"$evidence/$component.$input.$artifact.json.gz"
  done
 done

done
docker run --rm --network none -v "$root:/scan:ro" --entrypoint bash rust@sha256:c0a38f5662afdb298898da1d70b909af4bda4e0acff2dc52aea6360a9b9c6956 \
 -ec 'for bin in /scan/fp-*; do echo "$bin"; readelf -h "$bin" | grep Machine; ! readelf -l "$bin" | grep INTERP; ! readelf -d "$bin" | grep NEEDED; echo "PASS no interpreter or dynamic dependencies"; done'

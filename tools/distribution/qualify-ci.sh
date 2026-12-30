#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
node=node@sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
rust=rust@sha256:c0a38f5662afdb298898da1d70b909af4bda4e0acff2dc52aea6360a9b9c6956
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
default_app=${2:-}
# Use the installer pins and each repository's own test entry points.
source tools/installer/components.sh
source tools/distribution/qualification-images.sh
export FP_PLATFORM_DIR="$PWD"
app=
case "${1:-}:$default_app" in
  files-browser:*) default_app=files ;;
  mail-browser:*|mail-performance:*) default_app=mail ;;
esac
app_source=
case "$default_app" in
  contacts-starter|calendar|files|mail|documents|spreadsheets|presentations)
    app=${default_app%-starter}
    unset "FP_COMPONENT_DIR_${app^^}"
    app_source=$(XDG_CACHE_HOME="$work/cache" component_source "$app")
    ;;
esac
build() {
    local context=$1 dockerfile=$2 tag=$3
    qualification_bases "$dockerfile"
    awk '{print} /^FROM .* AS .*$/ {print "ENV CARGO_BUILD_JOBS=4"}' "$dockerfile" >"$work/Dockerfile"
    docker build -f "$work/Dockerfile" -t "$tag" "${@:4}" "$context"
}
build_provider() {
    # Conformance and Shell fixtures must match the provider image under test.
    source tools/installer/components.sh
    unset FP_COMPONENT_DIR_FP_AUTH
    provider=$(component_source fp-auth)
    build "$provider" "$provider/Dockerfile" fp-ci-fp-auth:local
}
# Checks, tests and builds an application frontend into $work/tree/app/dist.
build_frontend() {
    qualification_bases "$app_source/Web.Dockerfile"
    mkdir -p "$work/tree/app/dist"
    docker build -f "$app_source/Web.Dockerfile" -t fp-ci-web:local "$app_source"
    local cid
    cid=$(docker create fp-ci-web:local none)
    docker cp "$cid:/dist/." "$work/tree/app/dist/" || { docker rm "$cid"; return 1; }
    docker rm "$cid" >/dev/null
}
case "${1:-}" in
  frontend)
    [[ "$default_app" =~ ^(contacts-starter|calendar|mail|documents|spreadsheets|presentations|files)$ ]]
    build_frontend
    FP_TEST_DIST="$work/tree/app/dist" bash "$app_source/tests/manifest.sh"
    ;;
  service)
    [[ "$default_app" =~ ^(contacts-starter|calendar|documents|files|mail)$ ]]
    build components/authorization components/authorization/Dockerfile fp-ci-authorization:local
    build "$app_source" "$app_source/Dockerfile" fp-ci-app:local
    export FP_TEST_AUTHORIZATION_IMAGE=fp-ci-authorization:local
    case "$default_app" in
      contacts-starter)
        # Seed retained books and DAV state with the standalone revision selected by platform main.
        git fetch --no-tags --depth=1 origin main
        git show FETCH_HEAD:compat/suite.json >"$work/base.json"
        base=$(components_manifest="$work/base.json" component_source contacts)
        build "$base" "$base/Dockerfile" fp-ci-contacts-base:local
        FP_TEST_CONTACTS_IMAGE=fp-ci-app:local FP_TEST_CONTACTS_UPGRADE_IMAGE=fp-ci-contacts-base:local \
          bash "$app_source/tests/run.sh" ;;
      calendar)
        build components/audit components/audit/Dockerfile fp-ci-audit:local
        CALENDAR_IMAGE=fp-ci-app:local CALENDAR_AUTHORIZATION_IMAGE=fp-ci-authorization:local CALENDAR_AUDIT_IMAGE=fp-ci-audit:local \
          CALENDAR_INCREMENT_TWO=1 CALENDAR_GROUP_TEST=1 CALENDAR_INCREMENT_THREE=1 CALENDAR_MAIL_TEST=1 \
          CALENDAR_INTERCHANGE_TEST=1 CALENDAR_SUBSCRIPTION_TEST=1 CALENDAR_DAV_TEST=1 \
          bash "$app_source/tests/run-service.sh" ;;
      documents) FP_TEST_DOCUMENTS_IMAGE=fp-ci-app:local bash "$app_source/tests/run-backend.sh" ;;
      files) FP_TEST_FILES_IMAGE=fp-ci-app:local bash "$app_source/tests/run.sh" ;;
      mail)
        # The suite runs the tests that need its PostgreSQL in the image of the Dockerfile's test target.
        build "$app_source" "$app_source/Dockerfile" fp-ci-app-test:local --target test
        FP_TEST_MAIL_IMAGE=fp-ci-app:local FP_TEST_MAIL_UNIT_IMAGE=fp-ci-app-test:local FP_TEST_GROUPS=1 \
          bash "$app_source/tests/run.sh" ;;
    esac
    ;;
  files-browser)
    # The Files module in Chromium under the Shell CSP against the real service, Authorization and storage.
    build_frontend
    build components/authorization components/authorization/Dockerfile fp-ci-authorization:local
    build "$app_source" "$app_source/Dockerfile" fp-ci-app:local
    docker build -t fp-ci-browser:local -f components/shell/tests/Dockerfile components/shell
    mkdir -p "$RUNNER_TEMP/files-evidence"
    FP_TEST_SUITE=ui FP_TEST_AUTHORIZATION_IMAGE=fp-ci-authorization:local FP_TEST_FILES_IMAGE=fp-ci-app:local \
      FP_TEST_BROWSER_IMAGE=fp-ci-browser:local FP_TEST_DIST="$work/tree/app/dist" \
      FP_FILES_SCREENSHOTS="$RUNNER_TEMP/files-evidence" bash "$app_source/tests/run.sh"
    ;;
  mail-browser|mail-performance)
    # Mail's Chromium suite (GreenMail) or its Dovecot performance suite with browser frame timing.
    build_frontend
    build components/authorization components/authorization/Dockerfile fp-ci-authorization:local
    build "$app_source" "$app_source/Dockerfile" fp-ci-app:local
    docker build -t fp-ci-browser:local -f components/shell/tests/Dockerfile components/shell
    suite=ui; [[ "$1" == mail-performance ]] && suite=performance
    mkdir -p "$RUNNER_TEMP/mail-evidence"
    FP_TEST_SUITE=$suite FP_TEST_DIST="$work/tree/app/dist" FP_MAIL_SCREENSHOTS="$RUNNER_TEMP/mail-evidence" \
      FP_TEST_MAIL_IMAGE=fp-ci-app:local FP_TEST_AUTHORIZATION_IMAGE=fp-ci-authorization:local FP_TEST_BROWSER_IMAGE=fp-ci-browser:local \
      bash "$app_source/tests/run.sh"
    ;;
  platform)
    case "$default_app" in
      fp-auth)
        build_provider
        build components/identity components/identity/Dockerfile fp-ci-identity:local
        FP_TEST_FP_AUTH_IMAGE=fp-ci-fp-auth:local FP_TEST_IDENTITY_IMAGE=fp-ci-identity:local \
          FP_PLATFORM_DIR="$PWD" bash "$provider/tests/run.sh" ;;
      authorization)
        build components/authorization components/authorization/Dockerfile fp-ci-authorization:local
        FP_TEST_AUTHORIZATION_IMAGE=fp-ci-authorization:local bash components/authorization/tests/run.sh ;;
      identity)
        build components/identity components/identity/Dockerfile fp-ci-identity:local
        build components/authorization components/authorization/Dockerfile fp-ci-authorization:local
        FP_TEST_IDENTITY_IMAGE=fp-ci-identity:local FP_TEST_AUTHORIZATION_IMAGE=fp-ci-authorization:local \
          bash components/identity/tests/run.sh ;;
      oidc-wrapper)
        build components/oidc-wrapper components/oidc-wrapper/Dockerfile fp-ci-oidc-wrapper:local
        build components/identity components/identity/Dockerfile fp-ci-identity:local
        FP_TEST_OIDC_IMAGE=fp-ci-oidc-wrapper:local FP_TEST_IDENTITY_IMAGE=fp-ci-identity:local \
          bash components/oidc-wrapper/tests/run.sh ;;
      audit)
        build components/audit components/audit/Dockerfile fp-ci-audit:local
        FP_TEST_AUDIT_IMAGE=fp-ci-audit:local bash components/audit/tests/run.sh ;;
      *) echo "No platform suite for $default_app" >&2; exit 2 ;;
    esac
    ;;
  unit)
    # Rust unit tests of one component, in its pinned build image.
    case "$default_app" in deployment-controller|authorization|gateway|registry|contacts-starter|identity|files) ;; *) echo "No unit suite for $default_app" >&2; exit 2 ;; esac
    if [[ -n "$app" ]]; then
      qualification_bases "$app_source/Dockerfile"
      docker build --target test "$app_source"
      exit 0
    fi
    rust=$(sed -n 's/^FROM \(rust@sha256:[0-9a-f]*\) AS build$/\1/p' "components/$default_app/Dockerfile")
    [[ -n "$rust" ]]
    mkdir -p "$work/cargo" "$work/target" "$work/build"
    build_env=()
    if [[ "$default_app" == registry ]]; then
      # The Registry embeds its schemas and SDK versions at build time, as its Dockerfile does.
      docker run --rm --network none --user "$(id -u):$(id -g)" -v "$PWD/components:/c:ro" -v "$work/build:/out" -w /tmp \
        "$python" sh -ec 'cp /c/sdk-typescript/package.json typescript.json; cp /c/sdk-rust/Cargo.toml rust.toml
          cp /c/sdk-python/pyproject.toml python.toml; python -I /c/registry/sdk-releases.py > /out/sdk-releases.json'
      build_env=(-e FP_MANIFEST_SCHEMA=/src/contracts/plugin-manifest.schema.json
        -e FP_SOURCES_SCHEMA=/src/contracts/sources/v1.schema.json -e FP_SDK_RELEASES=/build/sdk-releases.json
        -e FP_SERVICE_INTERFACES=/src/contracts/services/interfaces.json)
    fi
    docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/cargo -e CARGO_TARGET_DIR=/target "${build_env[@]}" \
      -v "$work/cargo:/cargo" -v "$work/target:/target" -v "$work/build:/build:ro" -v "$PWD/components:/src/components:ro" \
      -v "$PWD/contracts:/src/contracts:ro" -w "/src/components/$default_app" "$rust" cargo test --locked -j 4
    if [[ "$default_app" == registry ]]; then
      bash components/registry/tests/run-pool.sh "$work/cargo" "$work/target" "$work/build"
    fi
    ;;
  sdk)
    # Generator check and HTTPS conformance for all three SDKs, then each SDK's wire fixtures and
    # local release packaging (publication is a separate, owner-authorized release gate).
    bash contracts/conformance/run-sdk-https.sh
    # Contract schemas, fixtures and vectors (contracts/conformance/validate.py), offline after a hash-locked install.
    mkdir -p "$work/conformance"
    docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD/contracts/conformance/requirements.lock:/requirements.lock:ro" \
      -v "$work/conformance:/deps" "$python" python -m pip install --disable-pip-version-check --no-cache-dir \
      --require-hashes -r /requirements.lock --target /deps
    docker run --rm --network none --user "$(id -u):$(id -g)" -e PYTHONPATH=/deps -v "$work/conformance:/deps:ro" \
      -v "$PWD/contracts:/contracts:ro" "$python" \
      sh -ec 'python -B /contracts/conformance/validate.py; python -B /contracts/services/conformance/selftest.py'
    docker run --rm --network none --user "$(id -u):$(id -g)" -e PYTHONPATH=/work/components/sdk-python \
      -v "$PWD:/work:ro" -w /work "$python" python -B -m unittest discover -s components/sdk-python/tests -p test_wire.py
    mkdir -p "${RUNNER_TEMP:?}/fp-npm" "$work/packages"
    docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -e npm_config_cache=/cache \
      -v "$PWD:/work:ro" -v "$RUNNER_TEMP/fp-npm:/cache" -v "$work/packages:/packages" "$node" sh -ec '
        mkdir -p /tmp/w/components
        cp -R /work/contracts /tmp/w/
        cp -R /work/components/sdk-typescript /tmp/w/components/
        cd /tmp/w/components/sdk-typescript
        npm ci
        npm run build
        ./node_modules/.bin/tsc --strict --noEmit --target ES2022 --module NodeNext tests/personal-settings.ts
        # Backends keep a copy of this file and check it with their own settings.
        ./node_modules/.bin/tsc --strict --exactOptionalPropertyTypes --noUncheckedIndexedAccess --noEmit --target ES2022 --lib ES2022,DOM --module NodeNext src/services.ts
        node --test tests/wire.mjs tests/services.mjs
        npm pack --pack-destination /packages
        for file in LICENSE NOTICE; do
            tar -xOzf /packages/fuzzypeanut-sdk-*.tgz "package/$file" | cmp "/work/$file" -
        done
        cp -R /work/components/design-system /tmp/w/components/
        cd /tmp/w/components/design-system
        npm pack --pack-destination /packages
        mkdir /tmp/consumer
        cd /tmp/consumer
        tar -xzf /packages/fuzzypeanut-design-system-*.tgz
        for file in LICENSE NOTICE; do cmp "/work/$file" "package/$file"; done
        cp -R /work/components/design-system/tests package/
        node --test package/tests/theme.mjs
        node --input-type=module < /work/tools/distribution/check-design-exports.mjs
      '
    mkdir -p "$work/cargo" "$work/target"
    docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/cargo -e CARGO_TARGET_DIR=/target \
      -v "$work/cargo:/cargo" -v "$work/target:/target" -v "$PWD:/work:ro" -w /work/components/sdk-rust \
      "$rust" sh -ec '
        cargo test --locked -j 4
        cargo package --locked --allow-dirty -j 4
        cd office-provider
        cargo package --locked --allow-dirty -j 4
        for crate in fuzzypeanut-sdk fp-office-provider; do
            for file in LICENSE NOTICE; do
                tar -xOzf /target/package/"$crate"-*.crate --wildcards "$crate-*/$file" | cmp "/work/$file" -
            done
        done
      '
    docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD/components/sdk-python:/source:ro" \
      -v "$work/packages:/packages" -v "$PWD/LICENSE:/LICENSE:ro" -v "$PWD/NOTICE:/NOTICE:ro" "$python" sh -ec '
        cp -R /source /tmp/sdk-python
        python -m pip wheel --disable-pip-version-check --no-cache-dir --no-deps /tmp/sdk-python -w /packages
        python -m zipfile -e /packages/fuzzypeanut_sdk-*.whl /tmp/wheel
        for file in LICENSE NOTICE; do cmp "/$file" /tmp/wheel/*.dist-info/licenses/"$file"; done
      '
    echo "PASS packaged LICENSE and NOTICE match the project in both npm packages, both crates and the wheel"
    ls -l "$work/packages" "$work/target/package"
    ;;
  browser)
    # The Shell and Gateway Chromium suite with real platform services and Dex. Each mode set is a
    # separate fresh fixture run. The provider modes run again with the Gateway and the OIDC adapters on Restricted
    # K3s (PRD 0019); plugin admission and other modes stay with their own gates.
    # The Gateway accepts account and provider administration only on the administrative origin.
    # CI runs "browser images" and "browser tests" as two steps with their own limits. Without a second word both run.
    [[ "$default_app" =~ ^(|images|tests)$ ]]
    wheels="${RUNNER_TEMP:-$work}/shell-browser-wheels"
    if [[ "$default_app" != tests ]]; then
      build_provider
      for component in identity authorization gateway oidc-wrapper audit; do
        build "components/$component" "components/$component/Dockerfile" "fp-ci-$component:local"
      done
      build . components/registry/Dockerfile fp-ci-registry:local
      build . components/shell/Dockerfile fp-ci-shell:local --build-arg FP_GATEWAY_IMAGE=fp-ci-gateway:local
      docker build -t fp-ci-browser:local -f components/shell/tests/Dockerfile components/shell
      mkdir "$wheels"
      docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$provider/tests:/tests:ro" -v "$wheels:/wheels" \
        "$python" python -m pip download --disable-pip-version-check --no-cache-dir --only-binary=:all: \
        --require-hashes -r /tests/rust-requirements.lock --dest /wheels
    fi
    if [[ "$default_app" == images ]]; then exit 0; fi
    export FP_TEST_WHEELS="$wheels" FP_TEST_BROWSER_IMAGE=fp-ci-browser:local FP_TEST_SHELL_IMAGE=fp-ci-shell:local \
      FP_TEST_AUTH_IMAGE=fp-ci-fp-auth:local FP_TEST_IDENTITY_IMAGE=fp-ci-identity:local \
      FP_TEST_AUTHORIZATION_IMAGE=fp-ci-authorization:local FP_TEST_REGISTRY_IMAGE=fp-ci-registry:local \
      FP_TEST_OIDC_IMAGE=fp-ci-oidc-wrapper:local FP_TEST_AUDIT_IMAGE=fp-ci-audit:local
    bash components/shell/tests/run-connections.sh
    # The step ends after 35 minutes and usually takes 13. Two groups that run out of time leave room for the others. After those two something
    # general is wrong: stop, and name the groups that did not run.
    failed=() skipped=() expired=0
    # Without services: an application that keeps the page busy, in Chromium and Firefox.
    bash components/shell/tests/run-standstill-live.sh || failed+=(run-standstill-live.sh)
    for modes in 'FP_TEST_APPEARANCE=1' \
        'FP_TEST_OPTIONAL_BINDINGS=1' \
        'FP_TEST_SETTINGS_DECLARATIONS=1' \
        'FP_TEST_CONTEXTUAL_ACTIONS=1' \
        'FP_TEST_ADMIN_SHELL=1 FP_TEST_GROUP_REMOVAL=1' \
        'FP_TEST_ADMIN_SHELL=1 FP_TEST_APPLICATION_ACCESS=1' \
        'FP_TEST_ADMIN_SHELL=1 FP_TEST_SERVER_SETTINGS=1' \
        'FP_TEST_ADMIN_SHELL=1 FP_TEST_PLUGIN_DISABLE=1 FP_TEST_PLUGIN_UNINSTALL=1' \
        'FP_TEST_ADMIN_SHELL=1 FP_TEST_ENROLLMENT=1 FP_TEST_BOOTSTRAP_ENROLLMENT=1' \
        'FP_TEST_ADMIN_SHELL=1 FP_TEST_ACCOUNT_ADMIN=1 FP_TEST_ENROLLMENT=1' \
        'FP_TEST_ADMIN_SHELL=1 FP_TEST_SOURCE_TRUST=1' \
        'FP_TEST_ADMIN_SHELL=1 FP_TEST_PROVIDER_SWITCH=1' \
        'FP_TEST_ADMIN_SHELL=1 FP_TEST_SOURCE_INSTALL=1' \
        'FP_TEST_ADMIN_SHELL=1 FP_TEST_ACCOUNT_ADMIN=1 FP_TEST_ENROLLMENT=1 FP_TEST_FEDERATED_ENROLLMENT=1' \
        'FP_TEST_ADMIN_SHELL=1 FP_TEST_PROVIDER_POLICY=1 FP_TEST_PROVIDER_LINK=1 FP_TEST_PROVIDER_ACTIVATION=1 FP_TEST_OIDC_PROFILE_CATALOG=1' \
        'FP_TEST_ADMIN_SHELL=1 FP_TEST_PROVIDER_POLICY=1 FP_TEST_PROVIDER_LINK=1 FP_TEST_PROVIDER_ACTIVATION=1 FP_TEST_OIDC_PROFILE_CATALOG=1 FP_TEST_PROVIDER_MIGRATION=1' \
        'FP_TEST_ADMIN_SHELL=1 FP_TEST_PROVIDER_POLICY=1 FP_TEST_PROVIDER_LINK=1 FP_TEST_SLOW_PROVIDER=1' \
        'FP_TEST_ADMIN_K3S=1 FP_TEST_ADMIN_SHELL=1 FP_TEST_PROVIDER_POLICY=1 FP_TEST_PROVIDER_LINK=1 FP_TEST_PROVIDER_ACTIVATION=1 FP_TEST_OIDC_PROFILE_CATALOG=1' \
        'FP_TEST_ADMIN_K3S=1 FP_TEST_ADMIN_SHELL=1 FP_TEST_PROVIDER_POLICY=1 FP_TEST_PROVIDER_LINK=1 FP_TEST_PROVIDER_ACTIVATION=1 FP_TEST_OIDC_PROFILE_CATALOG=1 FP_TEST_PROVIDER_MIGRATION=1'; do
      if ((expired == 2)); then skipped+=("$modes"); continue; fi
      echo "::group::Browser suite $modes"
      # run-browser.sh limits the browser. This limit also covers the start and the end of the services.
      status=0
      # shellcheck disable=SC2086 # Each entry is a list of NAME=1 assignments.
      env $modes timeout -k 60 420 bash components/shell/tests/run-browser.sh || status=$?
      echo '::endgroup::'
      if ((status)); then failed+=("$modes (status $status)"); fi
      if ((status == 124 || status == 137)); then expired=$((expired + 1)); fi
    done
    if ((${#skipped[@]})); then printf 'Not run after two groups ran out of time: %s\n' "${skipped[@]}" >&2; fi
    if ((${#failed[@]})); then printf 'Browser suite failed: %s\n' "${failed[@]}" >&2; exit 1; fi
    ;;
  sources)
    # PRD 0031 source fetching: the Registry fetcher against HTTPS, OCI Distribution and local directory sources.
    build . components/registry/Dockerfile fp-ci-registry:local
    FP_TEST_REGISTRY_IMAGE=fp-ci-registry:local bash components/registry/tests/run-sources.sh
    # The platform reference test of the provider author checks (contracts/plugin-manifest.md).
    mkdir "$work/wheels"
    docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD/components/identity/tests:/tests:ro" -v "$work/wheels:/wheels" \
      "$python" python -m pip download --disable-pip-version-check --no-cache-dir --only-binary=:all: \
      --require-hashes -r /tests/requirements.lock --dest /wheels
    FP_TEST_CATALOG_ONLY=1 FP_TEST_REGISTRY_IMAGE=fp-ci-registry:local FP_TEST_WHEELS="$work/wheels" \
      bash components/gateway/tests/run-tls.sh
    ;;
  provisioning)
    # PRD 0031 increment 4: controller provisioning against PostgreSQL and the Docker Engine, and the Registry's
    # provisioning records. Requires Docker's containerd image store.
    build components/deployment-controller components/deployment-controller/Dockerfile fp-ci-deployment-controller:local
    build . components/registry/Dockerfile fp-ci-registry:local
    # FP_TEST_K3S=1: then on Restricted K3s without a Secret read (PRD 0031 IN-7).
    FP_TEST_K3S=1 FP_TEST_CONTROLLER_IMAGE=fp-ci-deployment-controller:local FP_TEST_REGISTRY_IMAGE=fp-ci-registry:local \
      bash components/deployment-controller/tests/live_provisioning.sh
    ;;
  enrollment)
    # PRD 0031 increment 3: a browser-requested install that the unattended controller enrolls itself (workload CA
    # certificate, Identity-admitted readiness key, bundle) and activates, then cleans up, on Compose or Restricted K3s.
    [[ "$default_app" =~ ^(compose|k3s)$ ]]
    for component in identity authorization gateway deployment-controller; do
      build "components/$component" "components/$component/Dockerfile" "fp-ci-$component:local"
    done
    build . components/registry/Dockerfile fp-ci-registry:local
    build . components/shell/Dockerfile fp-ci-shell:local --build-arg FP_GATEWAY_IMAGE=fp-ci-gateway:local
    docker build -t fp-ci-browser:local -f components/shell/tests/Dockerfile components/shell
    # The synthetic workload, staged as digest-bound OCI blobs like a verified package.
    fixture_image=fuzzypeanut/prd0003-app-readiness:ingress
    # On Compose the image keeps BuildKit's attestation index, so the controller loads an index from the package
    # store. The K3s fixture imports the image into containerd under the approved digest only, which must then be
    # the image manifest itself.
    attestations=()
    if [[ "$default_app" == k3s ]]; then attestations=(--provenance=false --sbom=false); fi
    docker build "${attestations[@]}" -t "$fixture_image" -f components/deployment-controller/tests/Readiness.Dockerfile \
      components/deployment-controller/tests
    mkdir "$work/oci" "$work/wheels"
    docker image inspect "$fixture_image" --format 'docker.io/{{index .RepoDigests 0}}' >"$work/oci/image"
    docker save "$fixture_image" | tar -x -C "$work/oci" blobs/sha256
    docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD/components/identity/tests:/tests:ro" \
      -v "$work/wheels:/wheels" "$python" python -m pip download --disable-pip-version-check --no-cache-dir \
      --only-binary=:all: --require-hashes -r /tests/requirements.lock --dest /wheels
    k3s=0
    if [[ "$default_app" == k3s ]]; then k3s=1; fi
    # The workload takes part in calls between applications (PRD 0100). FP_TEST_LIVE_SERVICES=0: one that does not.
    FP_TEST_LIVE_SERVICES="${FP_TEST_LIVE_SERVICES:-1}" \
      FP_TEST_K3S=$k3s FP_TEST_CONNECTED=1 FP_TEST_LIVE_READINESS=1 FP_TEST_LIVE_NATIVE_INSTALL=1 \
      FP_TEST_LIVE_NATIVE_WATCH=1 FP_TEST_LIVE_ENROLLMENT=1 FP_LIVE_IMAGE_TAG="$fixture_image" \
      FP_LIVE_BLOBS="$work/oci/blobs/sha256" FP_LIVE_IMAGE_FILE="$work/oci/image" FP_TEST_WHEELS="$work/wheels" \
      FP_TEST_REGISTRY_IMAGE=fp-ci-registry:local FP_TEST_CONTROLLER_IMAGE=fp-ci-deployment-controller:local \
      FP_TEST_IDENTITY_IMAGE=fp-ci-identity:local FP_TEST_AUTHORIZATION_IMAGE=fp-ci-authorization:local \
      FP_TEST_SHELL_IMAGE=fp-ci-shell:local FP_TEST_BROWSER_IMAGE=fp-ci-browser:local \
      bash components/deployment-controller/tests/live_automatic_compose.sh
    ;;
  signed-compose)
    df -h "$RUNNER_TEMP"
    docker build -t fp-ci-browser:local -f components/shell/tests/Dockerfile components/shell
    FP_TEST_BROWSER_IMAGE=fp-ci-browser:local FP_CARGO_JOBS=4 bash tools/distribution/files-interop.sh
    df -h "$RUNNER_TEMP"
    ;;
  *) echo 'Usage: qualify-ci.sh frontend APP | service APP | platform fp-auth|authorization|identity|oidc-wrapper|audit | sdk | browser | files-browser | mail-browser | mail-performance | unit COMPONENT | sources | provisioning | enrollment compose|k3s | signed-compose' >&2; exit 2 ;;
esac

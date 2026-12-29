#!/usr/bin/env bash
# Sourced by the disposable live lifecycle fixture.
verify_live_browser_and_ingress() {
    if [[ "${FP_TEST_LIVE_BROWSER:-0}" != 1 ]]; then
        fixture verify-ingress
        return
    fi
    fixture browser-session
    docker run -d --name "$project-browser" --pull never "${fixture_network_options[@]}" \
        --network "${project}_postgres" \
        -v "$root/browser/session.json:/browser/session.json:ro" \
        -v "$PWD/components/deployment-controller/tests/browser_lifecycle.mjs:/fixture-test/browser_lifecycle.mjs:ro" \
        -v "$PWD/tools/installer/tests/withhold-errors.mjs:/withhold-errors.mjs:ro" -e NODE_OPTIONS=--import=/withhold-errors.mjs \
        --entrypoint node "${FP_TEST_BROWSER_IMAGE:-fuzzypeanut-shell-browser:prd0004-profile-final}" browser_lifecycle.mjs >/dev/null
    local ready=0
    for _ in $(seq 1 25); do
        if docker logs "$project-browser" 2>&1 | grep -Fq 'signed browser module reached'; then
            ready=1
            break
        fi
        [[ "$(docker inspect --format '{{.State.Running}}' "$project-browser")" == true ]] || break
        sleep 1
    done
    if [[ "$ready" != 1 ]]; then docker logs "$project-browser"; return 1; fi
    fixture verify-ingress
    local result
    result=$(docker wait "$project-browser")
    docker logs "$project-browser"
    [[ "$result" == 0 ]]
}

#!/usr/bin/env bash
# check-served.sh against a local web server: when a run may be the first publication, and the warning before an index
# expires (PRD 0095 R-5).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
python_image=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
work=$(mktemp -d)
chmod 0755 "$work"
server=fp-served-test-$$
trap 'docker rm -f "$server" >/dev/null 2>&1 || true; rm -rf -- "$work"' EXIT
docker run -d --name "$server" --read-only --cap-drop ALL --security-opt no-new-privileges --user "$(id -u):$(id -g)" \
    -p 127.0.0.1::8000 -v "$work:/site:ro" "$python_image" python -B -m http.server -d /site 8000 >/dev/null
url=http://$(docker port "$server" 8000/tcp | head -n 1)/
curl -fsS --retry 20 --retry-all-errors --retry-delay 1 "$url" >/dev/null
check() { FP_PLAIN_HTTP=1 bash tools/distribution/check-served.sh "$@" >"$work/log" 2>&1; }
accepted() { check "$1" "$url" || { cat "$work/log" >&2; echo "FAIL $2" >&2; exit 1; }; }
refused() { # CHECK MESSAGE [URL]
    if check "$1" "${3:-$url}" || ! grep -qF -- "$2" "$work/log"; then
        cat "$work/log" >&2; echo "FAIL $1: expected a refusal with '$2'" >&2; exit 1
    fi
}
index() { # TREE DAYS
    mkdir -p "$work/$1"
    printf '{"source":{"expiresAt":"%s"}}\n' "$(date -u -d "+$2 days +1 hour" +%Y-%m-%dT%H:%M:%SZ)" >"$work/$1/index.json"
}

accepted first-publication 'an empty site was refused'
accepted expiry 'an empty site was reported'
tag() { [[ "$(FP_PLAIN_HTTP=1 bash tools/distribution/check-served.sh dev-tag "$1" "$url" 2>"$work/log")" == "$2" ]] || { cat "$work/log" >&2; echo "FAIL dev-tag '$1': expected '$2'" >&2; exit 1; }; }
tag dev.7 dev.7
tag '' ''
grep -q 'none to keep' "$work/log"
mkdir "$work/dev"
echo '{"source":{"serial":9}}' >"$work/dev/index.json"
tag '' dev.9
tag dev.9 dev.9
tag dev.10 dev.10
tag dev.8 ''
grep -q 'dev.8 is older' "$work/log"
tag dev ''
echo 'PASS a deployment keeps the served development release or moves it forward, never back'
serial() { [[ "$(FP_PLAIN_HTTP=1 bash tools/distribution/check-served.sh serial "$1" "$url" 2>"$work/log")" == "$2" ]] || { cat "$work/log" >&2; echo "FAIL serial '$1': expected '$2'" >&2; exit 1; }; }
serial dev 9
serial stable ''
if FP_PLAIN_HTTP=1 bash tools/distribution/check-served.sh serial other "$url" 2>/dev/null; then echo 'FAIL an unknown tree was read' >&2; exit 1; fi
index dev 23
if FP_PLAIN_HTTP=1 bash tools/distribution/check-served.sh serial dev "$url" 2>/dev/null; then echo 'FAIL an index without a serial was read' >&2; exit 1; fi
echo 'PASS the served serial is read, is empty without a release, and stops if it cannot be read'
refused first-publication 'dev/ already serves a release'
accepted expiry 'an index signed a week ago was reported'
index stable 19
refused expiry 'The stable index was not signed again::It expires in 19 days'
index stable 30
index dev 19
refused expiry 'The dev index was not signed again'
index dev -2
refused expiry 'It expires in -2 days'
rm -r "${work:?}/dev"
refused first-publication 'stable/ already serves a release'
echo '{}' >"$work/stable/index.json"
refused expiry 'no readable expiry'
docker stop "$server" >/dev/null
refused first-publication 'cannot be read'
refused expiry 'cannot be read'
refused expiry 'cannot be read' "${url/http:/https:}"
echo 'PASS a run is the first publication only while the site serves no index, and an ageing index is reported'

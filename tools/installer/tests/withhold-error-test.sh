#!/usr/bin/env bash
# The handler at the top of both browser suites: an uncaught error is printed without typed values, invitations, cookies
# and credentials, and still ends the test with exit code 1. Runs each suite's own block against errors as Playwright words them.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
chmod 0755 "$work"
node=node@sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623
token=$(printf 'Test-only_%033d' 7)
for suite in suite-browser oidc-browser; do
    {
        printf '%s\n' "import {writeSync} from 'node:fs'" "import {inspect} from 'node:util'"
        sed -n "/^process.on('uncaughtException'/,/^\/\/ End of the block/p" "$suite.mjs"
        cat <<'END'
const [token, how] = process.argv.slice(2)
const link = 'https://fp-admin.localhost:8444/#invitation=' + token
const error = new Error(`locator.fill: Timeout 30000ms exceeded.\nCall log:\n  - fill("Pass "word") ${token}")\n  - navigating to "${link}", waiting until "load"\n  - next=${encodeURIComponent(link)}&after\n    - Authorization: Basic Sent-credential\n    - cookie: __Host-first=Sent-cookie; second=Sent-cookie\n  - after`)
error.log = [`fill("${token}")`, link, '    - authorization: Bearer Sent-credential', '    - Cookie: __Host-first=Sent-cookie; second=Sent-cookie']
if (how === 'await') await Promise.reject(error)
if (how === 'timer') setTimeout(() => { throw error })
if (how === 'promise') Promise.reject(error)
setInterval(() => {}, 1000)
END
    } >"$work/$suite.mjs"
    grep -q '^process.on' "$work/$suite.mjs"
    for how in await timer promise; do
        status=0
        docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --user "$(id -u):$(id -g)" \
            -v "$work/$suite.mjs:/test.mjs:ro" "$node" timeout 20 node /test.mjs "$token" "$how" >"$work/log" 2>&1 || status=$?
        [[ $status == 1 ]] || { cat "$work/log" >&2; echo "$suite, $how: exit code $status instead of 1" >&2; exit 1; }
        if grep -qF -e "$token" -e 'Pass "word' "$work/log"; then echo "$suite, $how: the error shows a typed value or the invitation" >&2; exit 1; fi
        if grep -qF Sent-cookie "$work/log"; then echo "$suite, $how: the error shows a cookie" >&2; exit 1; fi
        if grep -qF Sent-credential "$work/log"; then echo "$suite, $how: the error shows an Authorization header" >&2; exit 1; fi
        grep -qF -- '- cookie: [withheld]' "$work/log"
        grep -qF -- '- Authorization: [withheld]' "$work/log"
        grep -qF 'fill([withheld])' "$work/log"
        grep -qF '#invitation=[withheld]' "$work/log"
        grep -qF '%23invitation%3D[withheld]' "$work/log"
        grep -q 'Timeout 30000ms exceeded' "$work/log"
        grep -q -- '- after' "$work/log"
    done
done
echo 'PASS an uncaught error in a browser suite is printed without typed values, invitations, cookies and credentials, and still fails the test'

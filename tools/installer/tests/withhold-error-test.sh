#!/usr/bin/env bash
# withhold-errors.mjs: what a browser test prints, and its uncaught error, appear without typed values, invitations,
# cookies, credentials, passwords and seeds, and the error still ends the test with exit code 1. browser_run loads it
# before every script. Here it runs with errors as Playwright words them, and then with the start of every script that
# browser_run is given, whose own handlers and output must not get past it.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
chmod 0755 "$work"
node=node@sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623
token=$(printf 'Test-only_%033d' 7)
grep -qF 'exec node --import /withhold-errors.mjs "$@"' browser.sh
grep -qF -- '-v "$browser_errors:/withhold-errors.mjs:ro"' browser.sh
# The plugin tools use this browser.sh, not the one of the platform commit that a plugin pins.
grep -qxF 'source "$tools/../installer/tests/browser.sh"' ../../distribution/install-plugin.sh

# A stand-in for the browser, whose first use fails as Playwright does.
cat >"$work/playwright-core.mjs" <<'END'
const token = process.env.TEST_TOKEN, how = process.env.TEST_HOW
const link = 'https://fp-admin.localhost:8444/#invitation=' + token
const error = new Error(`locator.fill: Timeout 30000ms exceeded.\nCall log:\n  - fill("Pass "word") ${token}")\n  - navigating to "${link}", waiting until "load"\n  - next=${encodeURIComponent(link)}&after\n    - Authorization: Basic Sent-credential\n    - cookie: __Host-first=Sent-cookie; second=Sent-cookie\n  - after\nanswer {"id":"kept","password":"Sent-password","seed": "Sent-password"}`)
error.log = [`fill("${token}")`, link, '    - authorization: Bearer Sent-credential', '    - Cookie: __Host-first=Sent-cookie; second=Sent-cookie']
error.actual = {password: 'Sent-password', token}
export async function fail() {
  if (how === 'await') throw error
  if (how === 'timer') setTimeout(() => { throw error })
  if (how === 'promise') Promise.reject(error)
  if (how === 'printed') { console.log('FAIL one: ' + error.message); console.error(error); process.stdout.write(Buffer.from(error.stack + '\n')); process.exit(1) }
  if (how === 'copied') throw new Error('it did not happen within 30 s: ' + error.message)
  await new Promise(() => setInterval(() => {}, 1000))
}
export const chromium = {launch: fail}
END
printf '%s\n' "import {fail} from 'playwright-core'" 'await fail()' >"$work/fail.mjs"
printf '{"type":"module","exports":"./playwright-core.mjs"}' >"$work/package.json"
mkdir "$work/state"
printf '{"pluginId":"org.example.test","name":"Test"}' >"$work/state/install.json"
printf '{"login":"test","password":"Sent-password","key":"ABCDEFGH"}' >"$work/state/account.json"
printf '%s' "$token" >"$work/state/enrollment-invitation"
printf '%s' 00000000-0000-4000-8000-000000000000 >"$work/state/actor"
printf '{}' >"$work/state/session.json"
chmod -R a+rX "$work/state"

# check NAME SCRIPT HOW [ARGUMENT]
check() {
    local name="$1, $3" status=0
    docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --user "$(id -u):$(id -g)" \
        -e FP_APP_ORIGIN=https://fp-app.localhost:8443 -e FP_ADMIN_ORIGIN=https://fp-admin.localhost:8444 \
        -e FP_ORGANIZATION=household -e FP_IDP_ORIGIN=https://idp.localhost:8445 -e TEST_TOKEN="$token" -e TEST_HOW="$3" -v "$work/state:/state:ro" \
        -v "$PWD/withhold-errors.mjs:/withhold-errors.mjs:ro" -v "$2:/fixture-test/test.mjs:ro" \
        -v "$work/package.json:/fixture-test/node_modules/playwright-core/package.json:ro" \
        -v "$work/playwright-core.mjs:/fixture-test/node_modules/playwright-core/playwright-core.mjs:ro" \
        "$node" timeout 20 node --import /withhold-errors.mjs /fixture-test/test.mjs "${@:4}" >"$work/log" 2>&1 || status=$?
    # The output is not repeated here: it may show what the check is about.
    [[ $status == 1 ]] || { echo "$name: exit code $status instead of 1" >&2; exit 1; }
    local secret
    for secret in "$token" 'Pass "word' Sent-cookie Sent-credential Sent-password; do
        ! grep -qF -e "$secret" "$work/log" || { echo "$name: the output shows ${secret:0:9}..." >&2; exit 1; }
    done
    local kept
    for kept in '- cookie: [withheld]' '- Authorization: [withheld]' 'fill([withheld])' '#invitation=[withheld]' \
        '%23invitation%3D[withheld]' 'Timeout 30000ms exceeded' '- after' '"id":"kept"'; do
        grep -qF -e "$kept" "$work/log" || { echo "$name: the output lacks $kept" >&2; exit 1; }
    done
}
for how in await timer promise printed copied; do check withhold-errors "$work/fail.mjs" "$how"; done
check suite-browser "$PWD/suite-browser.mjs" await enroll
check oidc-browser "$PWD/oidc-browser.mjs" await enroll
check foundation-applications "$PWD/foundation-applications.mjs" await accounts
check contacts-import "$PWD/contacts-import.mjs" await import
check install-plugin "$PWD/../../distribution/tests/install-plugin.mjs" await
echo 'PASS what a browser test prints and its uncaught error show no typed values, invitations, cookies and credentials, and the error still fails the test'

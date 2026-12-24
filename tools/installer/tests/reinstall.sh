# shellcheck shell=bash disable=SC2154
# Issue #124, sourced by qualify.sh (Compose) and helm.sh (Helm) after the Ledger plugin phase, while the re-enrolled
# administrator can still sign in: Ledger, uninstalled with its data retained and then with its data purged, installs
# again from Available plugins. The administrator's steps run in the Shells (suite-browser.mjs reinstall_*). The
# operator binds the data owner's receipt key with the Registry's catalog CLI, and this test plays the independent
# data owner (components/deploy/data-owner/README.md): it deletes Ledger's rows and signs the receipt with that key.
# Once the receipt is verified the controller drops the purged database, which no organization holds, and the
# reinstall provisions a fresh one. Test use only.
#
# The caller defines: browser PHASE, pass TEXT, workloads_running LABEL, registry_sql SQL, postgres_sql DATABASE SQL
# (as the PostgreSQL administrator), registry_catalog [--input FILE] ARGS... (the Registry's operator CLI, with FILE
# readable at /input/file), and sets work and browser_image.

# The data owner's Ed25519 receipt key, with Node's crypto in the browser image: SCRIPT runs with ARGS.
data_owner() {
    docker run --rm --network none --user "$(id -u):$(id -g)" -v "$work:/work" --entrypoint node "$browser_image" \
        -e "$1" -- "${@:2}"
}

browser reinstall_retained
owner_key=$(data_owner "const {generateKeyPairSync} = require('node:crypto')
const {privateKey, publicKey} = generateKeyPairSync('ed25519')
require('node:fs').writeFileSync('/work/ledger-owner.pem', privateKey.export({type: 'pkcs8', format: 'pem'}), {mode: 0o600})
process.stdout.write(publicKey.export({format: 'jwk'}).x)")
registry_catalog purge bind-owner household registration net.example.ledger ledger-retained "$owner_key" |
    jq -e '.state == "bound"' >/dev/null
browser reinstall_purge
purge_request=$(registry_sql "SELECT request_id FROM registry_purge WHERE organization='household'
    AND plugin='net.example.ledger' AND confirmed_at IS NOT NULL AND completed_at IS NULL")
[[ -n "$purge_request" ]] || { echo 'No confirmed purge of Ledger' >&2; exit 1; }
plan_hash=$(registry_catalog purge status household "$purge_request" | jq -er 'select(.state == "confirmed") | .planHash')
ledger_database=$(jq -er '.role | sub("_r$"; "")' "$work/reinstall.json")
postgres_sql "$ledger_database" 'DELETE FROM ledger_migration' >/dev/null
signature=$(data_owner "const {createPrivateKey, sign} = require('node:crypto')
const key = createPrivateKey(require('node:fs').readFileSync('/work/ledger-owner.pem'))
process.stdout.write(sign(null, Buffer.from('fp.retained-purge.v1/deleted/' + process.argv[1]), key).toString('base64url'))" \
    "$plan_hash")
jq -n --arg planHash "$plan_hash" --arg signature "$signature" '{$planHash, $signature}' >"$work/ledger-receipt.json"
chmod 0644 "$work/ledger-receipt.json"
registry_catalog --input "$work/ledger-receipt.json" purge complete household "$purge_request" /input/file |
    jq -e '.state == "purged"' >/dev/null
dropped="SELECT state FROM registry_provisioned_database WHERE plugin='net.example.ledger'"
for _ in $(seq 1 150); do
    [[ "$(registry_sql "$dropped")" == dropped ]] && break
    sleep 2
done
[[ "$(registry_sql "$dropped")" == dropped ]] || { echo "Ledger's database was not dropped: $(registry_sql "$dropped")" >&2; exit 1; }
[[ "$(postgres_sql postgres "SELECT count(*) FROM pg_database WHERE datname='$ledger_database'")" == 0 ]]
pass "the data owner deleted Ledger's retained rows and its signed receipt was verified; the controller then dropped Ledger's database, which no organization holds any more"
browser reinstall_fresh
workloads_running 'after reinstalling Ledger'

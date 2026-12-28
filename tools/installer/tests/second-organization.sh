# shellcheck shell=bash disable=SC2154
# PRD 0066 S-13 and S-5, sourced by qualify.sh after its last phase that expects one organization: the operator creates
# a second organization on the installed platform with Authorization's own command. The administrator first sees what it
# will inherit, and the command and the Shell must agree on it. An organization cannot be removed again, so nothing may
# run after this that expects a single one. Installing an application for the new organization is not part of this check.
#
# The caller defines: browser PHASE, pass TEXT, postgres_sql DATABASE SQL, registry_catalog ARGS..., service_container
# NAME, and sets work.
second=workshop
authorization_operator() {
    local container
    container=$(service_container authorization)
    docker run --rm --network "container:$container" --user 999:999 -v "$work/second-policy.json:/input/policy.json:ro" \
        -v "$FP_HOME/runtime/operator:/bootstrap:ro" -e FP_DATABASE_URL_FILE=/bootstrap/authorization-url \
        "$(docker inspect --format '{{.Config.Image}}' "$container")" "$@"
}
browser inheritance
# The first organization's policy without any settings permission, so whatever the new one has came from the command.
postgres_sql fp_authorization "SELECT snapshot FROM organization_policy WHERE organization_id='household'" |
    jq --arg second "$second" 'def plain: map(select(startswith("platform.settings.") | not));
        walk(if . == "household" then $second else . end)
        | .organization.allow |= plain | .members |= map_values(.scopes.allow |= ((. // []) | plain))
        | .entitlements |= map(select(.action | startswith("platform.settings.") | not))' >"$work/second-policy.json"
chmod 0644 "$work/second-policy.json"
organizations="SELECT string_agg(organization_id || ' ' || revision, ',' ORDER BY organization_id) FROM organization_policy"
before=$(postgres_sql fp_authorization "$organizations")
authorization_operator install-policy --preview qualification "$second" 0 /input/policy.json >"$work/second-preview.json"
[[ "$(postgres_sql fp_authorization "$organizations")" == "$before" ]] || { echo 'The preview changed a policy' >&2; exit 1; }
jq -e --slurpfile shell "$work/inheritance.json" --rawfile actor "$work/actor" \
    '.inheritedServerSettings.appearance == $shell[0].appearance and .settingsAdministrators == [{actorId: ($actor | rtrimstr("\n")), skipped: {},
        granted: ["platform.settings.organization.manage", "platform.settings.diagnose"]}]' \
    "$work/second-preview.json" >/dev/null || { cat "$work/second-preview.json" >&2; exit 1; }
authorization_operator install-policy qualification "$second" 0 /input/policy.json >"$work/second-created.json"
cmp "$work/second-preview.json" "$work/second-created.json"
[[ "$(postgres_sql fp_authorization "$organizations")" == "$before,$second 1" ]]
# S-5: organization settings and diagnosis by default, never server settings.
granted=$(postgres_sql fp_authorization "SELECT string_agg(rule->>'action', ',' ORDER BY rule->>'action')
    FROM organization_policy, jsonb_array_elements(snapshot->'entitlements') rule
    WHERE organization_id='$second' AND rule->>'action' LIKE 'platform.settings.%'")
[[ "$granted" == platform.settings.diagnose,platform.settings.organization.manage ]] || { echo "Granted: $granted" >&2; exit 1; }
for key in owner-app owner-admin; do
    registry_catalog controller-key admit-gateway "$key" "$second" default "/bootstrap/$key.pub" >/dev/null
done
pass 'the operator command previews the same server theme as the Shell, changes nothing while previewing, and gives the new administrator organization settings and diagnosis'
FP_SECOND_ORGANIZATION=$second browser second_organization

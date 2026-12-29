-- PRD 0066 S-3. Settings v1 replaces application configuration v1, also for infrastructure providers (PRD 0054 P-2).
-- registry_browser_applications stays as in 0042: its configuration column recognizes the withdrawn contract, so the
-- listing can leave the route of a package admitted earlier out instead of taking it for another application entry.

-- As in 0039, also for infrastructure providers. Admission refuses a personal level there.
CREATE OR REPLACE VIEW registry_browser_settings AS
SELECT a.organization, a.plugin, a.candidate, c.manifest->'settings' AS declarations
FROM registry_serving_activation a
JOIN registry_candidate c ON c.digest=a.candidate AND c.architecture=a.architecture
WHERE c.manifest->>'category' IN ('application','infrastructure-provider')
  AND jsonb_array_length(c.manifest->'settings') > 0;

-- Where a serving provider answers settings v1. The administrative pages use it. The workspace has no use for it.
CREATE VIEW registry_provider_settings_routes AS
SELECT a.organization, a.plugin, a.candidate, c.manifest->>'name' AS label, p.route->>'prefix' AS path
FROM registry_serving_activation a
JOIN registry_runtime_activation r USING (organization,plugin)
JOIN registry_intent i ON i.organization=r.organization AND i.request_id=r.request_id
JOIN registry_candidate c ON c.digest=a.candidate AND c.architecture=a.architecture
CROSS JOIN LATERAL jsonb_array_elements(i.snapshot->'routingPlans') AS p(route)
WHERE p.route->'methods' ? 'GET' AND c.manifest->>'category'='infrastructure-provider'
  AND jsonb_array_length(c.manifest->'settings') > 0
  AND NOT EXISTS (
      SELECT FROM jsonb_array_elements(c.manifest->'registrations'->'routes') AS declared(route)
      WHERE declared.route->>'prefix'=p.route->>'prefix'
        AND declared.route->'contract'->>'path'='/contracts/plugin-configuration/v1.openapi.yaml');
REVOKE ALL ON registry_provider_settings_routes FROM PUBLIC;
GRANT SELECT ON registry_provider_settings_routes TO fp_registry_runtime;

-- As in 0042, except that configurable means settings v1 at the server or organization level.
CREATE OR REPLACE FUNCTION registry_browser_providers(org text, signing_issuer text, signing_key text, signing_pem text,
    deadline timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    offers jsonb;
    managed text[];
BEGIN
    IF NOT registry_trust_admin_signer(org,signing_issuer,signing_key,signing_pem,deadline) THEN RETURN NULL; END IF;
    -- Capabilities with a provider declaration, and every selection even when its provider is gone.
    SELECT array_agg(DISTINCT capability) INTO managed FROM (
        SELECT capability FROM registry_provider_offers WHERE organization=org AND declaration IS NOT NULL
        UNION SELECT capability FROM registry_provider_selection WHERE organization=org) listed;
    SELECT coalesce(jsonb_agg(jsonb_build_object('capability',o.capability,'pluginId',o.plugin,'candidate',o.candidate,
            'name',o.name,'packageVersion',o.package_version,'version',o.version,'path',o.path,'native',o.native,
            'declaration',o.declaration,
            'configurable',EXISTS (SELECT FROM registry_browser_settings b
                WHERE b.organization=org AND b.plugin=o.plugin
                  AND jsonb_path_exists(b.declarations,'$[*].levels[*] ? (@ == "server" || @ == "organization")')),
            'test',(SELECT jsonb_build_object('code',t.code,
                    'testedAt',to_char(t.tested_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                    'current',t.candidate=o.candidate AND t.tested_at>clock_timestamp()-interval '1 hour')
                FROM registry_provider_test t
                WHERE t.organization=org AND t.capability=o.capability AND t.plugin=o.plugin)
        ) ORDER BY o.capability,o.native DESC,o.plugin),'[]'::jsonb) INTO offers
    FROM registry_provider_offers o WHERE o.organization=org AND o.capability=ANY(managed);
    RETURN jsonb_build_object(
        'revision',coalesce((SELECT revision FROM registry_provider_state WHERE organization=org),0),
        'capabilities',to_jsonb(coalesce(managed,'{}'::text[])),
        'offers',offers,
        'selections',registry_provider_selections(org),
        'natives',coalesce((SELECT jsonb_object_agg(wanted,n.version)
            FROM unnest(managed) wanted CROSS JOIN LATERAL registry_native_provider(org,wanted) n),'{}'::jsonb),
        'consumers',coalesce((SELECT jsonb_agg(jsonb_build_object('capability',consumed.value->>'id','pluginId',p.plugin,
                'name',c.manifest->>'name','range',consumed.value->>'range',
                'required',consumed.value->'optional' IS DISTINCT FROM 'true'::jsonb,
                'serving',EXISTS (SELECT FROM registry_serving_activation a WHERE a.organization=org AND a.plugin=p.plugin))
                ORDER BY p.plugin,consumed.value->>'id')
            FROM registry_approval p JOIN registry_candidate c ON c.digest=p.candidate AND c.architecture=p.architecture
            CROSS JOIN LATERAL jsonb_array_elements(c.manifest->'capabilities'->'consumed') consumed(value)
            WHERE p.organization=org AND consumed.value->>'id'=ANY(managed)),'[]'::jsonb),
        'history',coalesce((SELECT jsonb_agg(jsonb_build_object('operation',e.operation,'capability',e.capability,
                'pluginId',e.plugin,'previous',e.previous,'code',e.code,'actorId',e.actor,
                'occurredAt',to_char(e.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"')) ORDER BY e.revision DESC)
            FROM (SELECT * FROM registry_provider_event WHERE organization=org ORDER BY revision DESC LIMIT 20) e),'[]'::jsonb));
END;
$$;

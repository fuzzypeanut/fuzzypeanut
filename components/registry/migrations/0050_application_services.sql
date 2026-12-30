-- PRD 0100. Calls between applications (contracts/services/v1.md, handoff 1.17). A package offers a platform interface
-- through a capability of its own, and a consumer states whether it uses one provider or many.

-- As in 0042, also listing each capability under the interface that it implements. Such an offer is not native, so it
-- binds for a use with one provider only once selected. PUBLISHED marks it, and CONTRACT is the digest of its file.
CREATE OR REPLACE VIEW registry_provider_offers AS
SELECT a.organization, a.architecture, a.plugin, a.candidate, package.manifest->>'name' AS name,
       package.manifest->>'version' AS package_version, offer.capability, offer.native,
       offered.value->>'version' AS version, route.value->>'prefix' AS path, route.value->'methods' AS methods,
       declaration.value AS declaration, offered.value->'contract'->>'digest' AS contract, offer.published
FROM registry_serving_activation a
JOIN registry_candidate package ON package.digest=a.candidate AND package.architecture=a.architecture
JOIN registry_runtime_activation runtime ON runtime.organization=a.organization AND runtime.plugin=a.plugin
JOIN registry_intent intent ON intent.organization=runtime.organization AND intent.request_id=runtime.request_id
CROSS JOIN LATERAL jsonb_array_elements(package.manifest->'capabilities'->'provided') offered(value)
CROSS JOIN LATERAL jsonb_array_elements(intent.snapshot->'routingPlans') route(value)
LEFT JOIN LATERAL (
    SELECT value FROM jsonb_array_elements(package.manifest->'providerDeclarations')
    WHERE value->>'capability'=offered.value->>'id' LIMIT 1
) declaration ON true
CROSS JOIN LATERAL (VALUES (offered.value->>'id',true,false),(declaration.value->>'implements',false,false),
    (offered.value->>'interface',false,true)) offer(capability,native,published)
WHERE offered.value->>'route'=route.value->>'routeId' AND route.value->'methods' ? 'GET'
  AND offer.capability IS NOT NULL;

-- As in 0042. A use with many providers is no binding.
CREATE OR REPLACE VIEW registry_live_optional_routes AS
SELECT consumer.organization, consumer.plugin, consumer.candidate,
       declared.value->>'id' AS capability, declared.value->>'range' AS version_range,
       offered.version, offered.plugin AS provider, offered.candidate AS provider_candidate, offered.path
FROM registry_serving_activation consumer
JOIN registry_candidate package ON package.digest=consumer.candidate AND package.architecture=consumer.architecture
CROSS JOIN LATERAL jsonb_array_elements(package.manifest->'capabilities'->'consumed') declared(value)
LEFT JOIN registry_bound_offers offered ON offered.organization=consumer.organization
    AND offered.architecture=consumer.architecture AND offered.plugin<>consumer.plugin
    AND offered.capability=declared.value->>'id'
WHERE package.manifest->>'category'='application' AND declared.value->'optional'='true'::jsonb
  AND declared.value->>'providers' IS DISTINCT FROM 'many';

-- As in 0042, for a provider that was selected for an interface.
CREATE OR REPLACE FUNCTION registry_provider_migrations(org text, wanted text, selected text)
RETURNS TABLE(plugin text, migration text) LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    WITH known AS (
        SELECT a.plugin, a.candidate, a.architecture, 9223372036854775807::bigint AS generation
        FROM registry_active a WHERE a.organization=org
        UNION ALL
        SELECT h.plugin, h.candidate, h.architecture, i.organization_generation
        FROM registry_activation_history h JOIN registry_intent i USING (organization,request_id)
        WHERE h.organization=org AND NOT EXISTS (
            SELECT FROM registry_purge p JOIN registry_uninstall u ON u.organization=p.organization AND u.request_id=p.uninstall
            WHERE p.organization=org AND p.plugin=h.plugin AND p.completed_at IS NOT NULL
              AND u.generation>=i.organization_generation)
    )
    SELECT DISTINCT ON (k.plugin) k.plugin, declaration.value->>'migration'
    FROM known k JOIN registry_candidate c ON c.digest=k.candidate AND c.architecture=k.architecture
    CROSS JOIN LATERAL jsonb_array_elements(c.manifest->'capabilities'->'provided') offered(value)
    LEFT JOIN LATERAL jsonb_array_elements(c.manifest->'providerDeclarations') declaration(value)
        ON declaration.value->>'capability'=offered.value->>'id'
    WHERE CASE WHEN selected IS NULL THEN offered.value->>'id'=wanted
        ELSE k.plugin=selected AND wanted IN (offered.value->>'id',declaration.value->>'implements',offered.value->>'interface') END
    ORDER BY k.plugin, k.generation DESC
$$;

-- An installation ends when its uninstallation completes, unless the platform replaces the package in an update of its
-- own. PRD 0102 records which of them were such replacements. Rows stay after a purge, so a number never comes back.
ALTER TABLE registry_uninstall ADD COLUMN IF NOT EXISTS replacing boolean NOT NULL DEFAULT false;
CREATE FUNCTION registry_installation(org text, plugin_id text) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT 1+count(*) FROM registry_uninstall
    WHERE organization=org AND plugin=plugin_id AND completed_at IS NOT NULL AND NOT replacing
$$;
REVOKE ALL ON FUNCTION registry_installation(text,text) FROM PUBLIC;
-- The number must never go back: a grant of an earlier installation would work again.
CREATE FUNCTION registry_keep_uninstall() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    RAISE EXCEPTION 'a completed uninstallation cannot be changed or removed';
END;
$$;
REVOKE ALL ON FUNCTION registry_keep_uninstall() FROM PUBLIC,fp_registry_runtime;
CREATE TRIGGER registry_keep_uninstall_update BEFORE UPDATE ON registry_uninstall FOR EACH ROW
    WHEN (OLD.completed_at IS NOT NULL AND (NEW.completed_at IS NULL OR
        (OLD.organization,OLD.plugin,OLD.replacing) IS DISTINCT FROM (NEW.organization,NEW.plugin,NEW.replacing)))
    EXECUTE FUNCTION registry_keep_uninstall();
CREATE TRIGGER registry_keep_uninstall_delete BEFORE DELETE ON registry_uninstall FOR EACH ROW
    WHEN (OLD.completed_at IS NOT NULL) EXECUTE FUNCTION registry_keep_uninstall();

-- What CONSUMER uses of WANTED, and every offer of it in the organization, or only that of ONLY_PROVIDER. An ID below
-- fp. is an interface, which only an offer with a checked contract file can serve.
CREATE FUNCTION registry_service_state(org text, consumer text, wanted text, only_provider text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    WITH package AS MATERIALIZED (
        SELECT a.plugin, a.candidate, a.architecture, c.manifest
        FROM registry_serving_activation a
        JOIN registry_candidate c ON c.digest=a.candidate AND c.architecture=a.architecture
        WHERE a.organization=org AND a.plugin=consumer
    ), used AS MATERIALIZED (
        SELECT p.candidate, p.architecture, declared.value AS entry
        FROM package p CROSS JOIN LATERAL jsonb_array_elements(p.manifest->'capabilities'->'consumed') declared(value)
        WHERE declared.value->>'id'=wanted AND declared.value ? 'providers'
    ), offers AS (
        SELECT o.plugin, o.name, o.candidate, o.version, o.path, o.contract,
               used.entry->>'providers'='many' OR CASE WHEN s.plugin IS NULL THEN o.native
                   ELSE s.plugin=o.plugin AND s.candidate=o.candidate END AS selected
        FROM used JOIN registry_provider_offers o ON o.organization=org AND o.architecture=used.architecture
            AND o.capability=wanted AND o.plugin<>consumer AND o.published=starts_with(wanted,'fp.')
        LEFT JOIN registry_provider_selection s ON s.organization=org AND s.capability=wanted
        WHERE only_provider IS NULL OR o.plugin=only_provider
        ORDER BY o.plugin, o.version LIMIT 201
    )
    SELECT jsonb_build_object(
        'consumer', jsonb_build_object('active', EXISTS (SELECT FROM package),
            'installation', CASE WHEN EXISTS (SELECT FROM registry_intent WHERE organization=org AND plugin=consumer)
                THEN registry_installation(org,consumer) END)
            || coalesce((SELECT jsonb_build_object('use',entry->>'providers','range',entry->>'range','candidate',candidate,
                'contract',entry->'contract'->>'digest',
                'returnPath',(SELECT route.value->>'prefix' FROM registry_runtime_activation r
                    JOIN registry_intent i ON i.organization=r.organization AND i.request_id=r.request_id
                    CROSS JOIN LATERAL jsonb_array_elements(i.snapshot->'routingPlans') route(value)
                    WHERE r.organization=org AND r.plugin=consumer AND route.value->>'routeId'=entry->>'returnRoute'))
                FROM used), '{}'::jsonb),
        'offers', coalesce((SELECT jsonb_agg(jsonb_build_object('pluginId',plugin,'name',name,'candidate',candidate,
            'version',version,'path',path,'contract',contract,'selected',selected,
            'installation',registry_installation(org,plugin)) ORDER BY plugin,version) FROM offers), '[]'::jsonb))
$$;
REVOKE ALL ON FUNCTION registry_service_state(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry_service_state(text,text,text,text) TO fp_registry_runtime;

-- As in 0046. A use with many providers takes no part in a selection.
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
            WHERE p.organization=org AND consumed.value->>'id'=ANY(managed)
              AND consumed.value->>'providers' IS DISTINCT FROM 'many'),'[]'::jsonb),
        'history',coalesce((SELECT jsonb_agg(jsonb_build_object('operation',e.operation,'capability',e.capability,
                'pluginId',e.plugin,'previous',e.previous,'code',e.code,'actorId',e.actor,
                'occurredAt',to_char(e.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"')) ORDER BY e.revision DESC)
            FROM (SELECT * FROM registry_provider_event WHERE organization=org ORDER BY revision DESC LIMIT 20) e),'[]'::jsonb));
END;
$$;

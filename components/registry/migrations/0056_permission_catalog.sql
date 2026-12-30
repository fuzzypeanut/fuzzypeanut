-- PRD 0102 PP-01. What the installed plugins of an organization let people do, so that an administrator picks a permission
-- from a list instead of typing its ID. Only for the administrative Gateway, after Authorization allowed the reader.
CREATE FUNCTION registry_permission_catalog(org text, signing_issuer text, signing_key text, signing_pem text,
    deadline timestamptz) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    WITH installed AS (
        -- An approved plugin runs its last activated release until an approved change of the release is active.
        SELECT DISTINCT ON (a.plugin) a.plugin,coalesce(h.candidate,a.candidate) AS candidate,a.architecture,'active' AS state
            FROM registry_approval a
            LEFT JOIN registry_eligible_activation h ON h.organization=a.organization AND h.plugin=a.plugin
            WHERE a.organization=org
        UNION ALL
        SELECT d.plugin,d.candidate,d.architecture,'disabled' FROM registry_disabled_plugins(org) d
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object('pluginId',i.plugin,'name',c.manifest->'name',
        'version',c.manifest->'version','candidate',i.candidate,'state',i.state,'permissions',coalesce((
            SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id',definition->'id','name',definition->'name',
                'description',definition->'description','replaces',coalesce(definition->'replaces','[]'::jsonb),'routes',coalesce((
                    SELECT jsonb_agg(route->'id' ORDER BY route->>'id')
                    FROM jsonb_array_elements(c.manifest#>'{registrations,routes}') route
                    WHERE route->>'permission'=definition->>'id'),'[]'::jsonb))) ORDER BY position)
            FROM jsonb_array_elements(c.manifest#>'{permissions,definitions}') WITH ORDINALITY AS listed(definition,position)
        ),'[]'::jsonb)) ORDER BY i.plugin),'[]'::jsonb)
    FROM installed i JOIN registry_candidate c ON c.digest=i.candidate AND c.architecture=i.architecture
    HAVING EXISTS (SELECT FROM registry_controller_key k WHERE k.organization=org AND k.issuer=signing_issuer
        AND k.key_id=signing_key AND k.public_key=signing_pem AND k.allow_catalog_admin AND NOT k.withdrawn)
        AND NOT pg_is_in_recovery() AND clock_timestamp()<deadline
$$;
-- What the signed package of the release that the organization confirmed last says about its permissions: which it
-- defines, and which take the place of earlier ones on which route. The Gateway passes this on to Authorization, so a
-- browser cannot name a replacement itself, and refuses an answer about another candidate than this one. A package from a
-- source counts from its confirmation on, before it is loaded. reported: Authorization confirmed every event recorded so
-- far, so no late one of an earlier release undoes the answer.
CREATE FUNCTION registry_permission_release(org text, plugin_id text, signing_issuer text, signing_key text, signing_pem text,
    deadline timestamptz) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT CASE WHEN EXISTS (SELECT FROM registry_controller_key k WHERE k.organization=org AND k.issuer=signing_issuer
        AND k.key_id=signing_key AND k.public_key=signing_pem AND k.allow_catalog_admin AND NOT k.withdrawn)
        AND NOT pg_is_in_recovery() AND clock_timestamp()<deadline
    THEN coalesce((
        SELECT jsonb_build_object('candidate',candidate,'reported',NOT EXISTS (
                SELECT FROM registry_permission_event e WHERE e.organization=org AND e.plugin=plugin_id AND e.delivered_at IS NULL),
            'defined',coalesce((
                SELECT jsonb_agg(definition->'id') FROM jsonb_array_elements(manifest#>'{permissions,definitions}') definition),'[]'),
            'replacements',coalesce((
                SELECT jsonb_agg(jsonb_build_object('from',earlier,'action',definition->'id','routeId',route->'id'))
                FROM jsonb_array_elements(manifest#>'{permissions,definitions}') definition,
                    jsonb_array_elements(coalesce(definition->'replaces','[]')) earlier,
                    jsonb_array_elements(manifest#>'{registrations,routes}') route
                WHERE route->>'permission'=definition->>'id'),'[]'))
        FROM (
            (SELECT 1 AS place,s.candidate,convert_from(m.manifest,'UTF8')::jsonb AS manifest
                FROM registry_source_install s JOIN registry_source_manifest m
                ON m.source=s.source AND m.plugin=s.plugin AND m.digest=s.command->>'manifestDigest' AND m.state='fetched'
                WHERE s.organization=org AND s.plugin=plugin_id AND s.state='fetching' ORDER BY s.created_at DESC LIMIT 1)
            UNION ALL
            SELECT 2,a.candidate,c.manifest FROM registry_approval a JOIN registry_candidate c ON c.digest=a.candidate
                AND c.architecture=a.architecture WHERE a.organization=org AND a.plugin=plugin_id
            ORDER BY place LIMIT 1) release),'{}'::jsonb) END
$$;
REVOKE ALL ON FUNCTION registry_permission_release(text,text,text,text,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry_permission_release(text,text,text,text,text,timestamptz) TO fp_registry_runtime;
REVOKE ALL ON FUNCTION registry_permission_catalog(text,text,text,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry_permission_catalog(text,text,text,text,timestamptz) TO fp_registry_runtime;

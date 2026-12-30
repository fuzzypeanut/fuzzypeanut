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
        'version',c.manifest->'version','state',i.state,'permissions',coalesce((
            SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id',definition->'id','name',definition->'name',
                'description',definition->'description','routes',coalesce((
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
REVOKE ALL ON FUNCTION registry_permission_catalog(text,text,text,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry_permission_catalog(text,text,text,text,timestamptz) TO fp_registry_runtime;

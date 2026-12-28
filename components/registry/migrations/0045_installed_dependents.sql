-- PRD 0043. Name the plugins that keep another one from being uninstalled, also disabled ones.
-- Open pull requests hold 0041 to 0044. This migration does not depend on them.

-- Which plugins of org require a plugin directly, by the rule of DEPENDENCY_IN_USE in registry_uninstall_retained: their
-- latest intent and their last activation count, until they are uninstalled.
CREATE FUNCTION registry_installed_dependents(org text)
RETURNS TABLE(provider text, consumer text, name jsonb, approved boolean)
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    WITH held AS (
        SELECT i.plugin,i.candidate,i.architecture,
            row_number() OVER (PARTITION BY i.plugin ORDER BY i.organization_generation DESC,
                i.trust_generation DESC) AS latest,
            row_number() OVER (PARTITION BY i.plugin ORDER BY (h.request_id IS NOT NULL) DESC,
                i.organization_generation DESC,i.trust_generation DESC) AS last_activated
        FROM registry_intent i LEFT JOIN registry_activation_history h USING (organization,request_id)
        WHERE i.organization=org
            AND NOT EXISTS (SELECT FROM registry_uninstall u WHERE u.organization=org AND u.plugin=i.plugin
                AND u.completed_at IS NOT NULL AND u.generation>=i.organization_generation)
    )
    SELECT DISTINCT ON (dep->>'id',held.plugin) dep->>'id',held.plugin,c.manifest->'name',
        EXISTS (SELECT FROM registry_approval a WHERE a.organization=org AND a.plugin=held.plugin)
    FROM held JOIN registry_candidate c ON c.digest=held.candidate AND c.architecture=held.architecture
    CROSS JOIN LATERAL jsonb_array_elements(c.manifest->'dependencies') dep
    WHERE (held.latest=1 OR held.last_activated=1) AND dep->'optional'='false'::jsonb AND dep->>'id'<>held.plugin
    ORDER BY dep->>'id',held.plugin,held.latest
$$;
REVOKE ALL ON FUNCTION registry_installed_dependents(text) FROM PUBLIC,fp_registry_runtime;

-- As in 0040, with the disabled plugins that require each approved one.
CREATE OR REPLACE FUNCTION registry_browser_approved_plugins(org text, signing_issuer text, signing_key text,
    signing_pem text, deadline timestamptz)
RETURNS TABLE(generation bigint,plugins jsonb)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    WITH RECURSIVE approved AS MATERIALIZED (
        SELECT a.plugin, a.candidate, a.architecture, p.manifest
        FROM registry_approval a JOIN registry_candidate p ON p.digest=a.candidate AND p.architecture=a.architecture
        WHERE a.organization=org
    ), required(provider,consumer,architecture) AS (
        SELECT dep->>'id', a.plugin, a.architecture
        FROM approved a CROSS JOIN LATERAL jsonb_array_elements(a.manifest->'dependencies') dep
        WHERE dep->'optional'='false'::jsonb
        UNION
        SELECT dep->>'id', r.consumer, r.architecture
        FROM required r JOIN approved a ON a.plugin=r.provider AND a.architecture=r.architecture
        CROSS JOIN LATERAL jsonb_array_elements(a.manifest->'dependencies') dep
        WHERE dep->'optional'='false'::jsonb
    ), dependents AS MATERIALIZED (
        SELECT * FROM registry_installed_dependents(org)
    )
    SELECT coalesce(o.generation,0),coalesce((
        SELECT jsonb_agg(jsonb_build_object('pluginId',a.plugin,'candidate',a.candidate,'architecture',a.architecture,
            'name',a.manifest->'name','publisher',a.manifest->'publisher',
            'requiredBy',ARRAY(SELECT consumer FROM required r WHERE r.provider=a.plugin
                AND r.architecture=a.architecture AND r.consumer<>a.plugin ORDER BY consumer),
            'disabledDependents',coalesce((SELECT jsonb_agg(jsonb_build_object('pluginId',d.consumer,'name',d.name) ORDER BY d.consumer)
                FROM dependents d WHERE d.provider=a.plugin AND NOT d.approved),'[]'::jsonb)) ORDER BY a.plugin)
        FROM approved a
    ),'[]'::jsonb)
    FROM registry_controller_key k LEFT JOIN registry_organization o USING(organization)
    WHERE k.organization=org AND k.issuer=signing_issuer AND k.key_id=signing_key
        AND k.public_key=signing_pem AND k.allow_catalog_admin AND NOT k.withdrawn
        AND NOT pg_is_in_recovery() AND clock_timestamp()<deadline
$$;

-- As in 0017, with the plugins that must be uninstalled before each listed one.
CREATE OR REPLACE FUNCTION registry_browser_uninstall(org text, actor uuid, runtime_target text,
    signing_issuer text, signing_key text, signing_pem text, deadline timestamptz,
    plugin_id text, request uuid, expected bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    outcome text;
BEGIN
    PERFORM 1 FROM registry_controller_key WHERE organization=org AND issuer=signing_issuer AND key_id=signing_key
        AND public_key=signing_pem AND allow_catalog_admin AND NOT withdrawn FOR SHARE;
    IF NOT FOUND OR pg_is_in_recovery() OR deadline<=clock_timestamp() THEN
        RETURN jsonb_build_object('code','ACCESS_DENIED');
    END IF;
    IF plugin_id IS NOT NULL THEN
        outcome := registry_uninstall_retained(org,plugin_id,request::text,runtime_target,expected,actor::text,actor,deadline);
        IF outcome IN ('cleanupPending','uninstalled') THEN
            RETURN jsonb_build_object('state',outcome,'data','retained');
        END IF;
        RETURN jsonb_build_object('code',outcome);
    END IF;
    RETURN jsonb_build_object('generation',coalesce((SELECT generation FROM registry_organization WHERE organization=org),0),
        'plugins',coalesce((
            WITH dependents AS MATERIALIZED (SELECT * FROM registry_installed_dependents(org))
            SELECT jsonb_agg(jsonb_build_object('pluginId',latest.plugin,
                'state',CASE WHEN u.request_id IS NULL THEN 'disabled'
                    WHEN u.completed_at IS NULL THEN 'cleanupPending' ELSE 'uninstalled' END,
                'request',CASE WHEN u.browser_actor=actor AND u.target=runtime_target AND u.completed_at IS NULL
                    THEN jsonb_build_object('requestId',u.request_id,'generation',u.generation) END,
                'dependents',coalesce((SELECT jsonb_agg(jsonb_build_object('pluginId',d.consumer,'name',d.name) ORDER BY d.consumer)
                    FROM dependents d WHERE d.provider=latest.plugin),'[]'::jsonb))
                ORDER BY latest.plugin)
            FROM (
                SELECT plugin,max(organization_generation) AS generation FROM registry_intent
                WHERE organization=org GROUP BY plugin
            ) latest
            LEFT JOIN LATERAL (
                SELECT * FROM registry_uninstall
                WHERE organization=org AND plugin=latest.plugin AND generation>=latest.generation
                ORDER BY generation DESC,completed_at DESC NULLS FIRST,request_id LIMIT 1
            ) u ON true
            WHERE NOT EXISTS (SELECT FROM registry_approval WHERE organization=org AND plugin=latest.plugin)
        ),'[]'::jsonb));
END;
$$;

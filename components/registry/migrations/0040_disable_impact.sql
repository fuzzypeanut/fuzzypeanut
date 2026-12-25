-- PRD 0043. Include other approved applications that depend on this approval,
-- directly or transitively, in the same authorized catalog snapshot.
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
    )
    SELECT coalesce(o.generation,0),coalesce((
        SELECT jsonb_agg(jsonb_build_object('pluginId',a.plugin,'candidate',a.candidate,'architecture',a.architecture,
            'name',a.manifest->'name','publisher',a.manifest->'publisher',
            'requiredBy',ARRAY(SELECT consumer FROM required r WHERE r.provider=a.plugin
                AND r.architecture=a.architecture AND r.consumer<>a.plugin ORDER BY consumer)) ORDER BY a.plugin)
        FROM approved a
    ),'[]'::jsonb)
    FROM registry_controller_key k LEFT JOIN registry_organization o USING(organization)
    WHERE k.organization=org AND k.issuer=signing_issuer AND k.key_id=signing_key
        AND k.public_key=signing_pem AND k.allow_catalog_admin AND NOT k.withdrawn
        AND NOT pg_is_in_recovery() AND clock_timestamp()<deadline
$$;

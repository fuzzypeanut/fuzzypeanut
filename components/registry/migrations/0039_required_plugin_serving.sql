-- PRD 0043. Keep the admission graph intact for version checks on replacement.
-- Serving additionally requires every mandatory plugin, including transitive
-- dependencies, to be eligible in this organization on this architecture.
-- Plan the traversal separately. Inlining it into each side of the browser
-- catalog joins expands the entire admission graph for every occurrence.
CREATE FUNCTION registry_requirements_met(org text, arch text, root_plugin text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,public,pg_temp AS $$
    WITH RECURSIVE eligible AS MATERIALIZED (
        SELECT a.plugin, c.manifest->'dependencies' AS dependencies
        FROM registry_eligible_activation a
        JOIN registry_candidate c ON c.digest=a.candidate AND c.architecture=a.architecture
        WHERE a.organization=org AND a.architecture=arch
    ), required(plugin) AS (
        SELECT root_plugin
        UNION
        SELECT dep->>'id'
        FROM required r JOIN eligible e ON e.plugin=r.plugin
        CROSS JOIN LATERAL jsonb_array_elements(e.dependencies) dep
        WHERE dep->'optional'='false'::jsonb
    )
    SELECT NOT EXISTS (
        SELECT FROM required r WHERE NOT EXISTS (SELECT FROM eligible e WHERE e.plugin=r.plugin)
    )
$$;
REVOKE ALL ON FUNCTION registry_requirements_met(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry_requirements_met(text,text,text) TO fp_registry_runtime;

CREATE VIEW registry_serving_activation AS
SELECT a.*
FROM registry_eligible_activation a
JOIN registry_candidate own ON own.digest=a.candidate AND own.architecture=a.architecture
WHERE NOT (own.manifest->'dependencies' @> '[{"optional":false}]'::jsonb)
   OR registry_requirements_met(a.organization,a.architecture,a.plugin);
REVOKE ALL ON registry_serving_activation FROM PUBLIC;
GRANT SELECT ON registry_serving_activation TO fp_registry_runtime;

-- As in 0015, using the serving set for both sides of a binding.
CREATE OR REPLACE VIEW registry_browser_optional_routes AS
SELECT consumer.organization, consumer.plugin, consumer.candidate,
       declared.value->>'id' AS capability,
       link.value->>'version' AS version,
       provider.plugin AS provider,
       provider.candidate AS provider_candidate,
       route.value->>'prefix' AS path
FROM registry_serving_activation consumer
JOIN registry_candidate c ON c.digest=consumer.candidate AND c.architecture=consumer.architecture
JOIN registry_runtime_activation runtime ON runtime.organization=consumer.organization AND runtime.plugin=consumer.plugin
JOIN registry_intent intent ON intent.organization=runtime.organization AND intent.request_id=runtime.request_id
CROSS JOIN LATERAL jsonb_array_elements(c.manifest->'capabilities'->'consumed') declared(value)
JOIN LATERAL jsonb_each(intent.snapshot->'bindings') link ON link.key=declared.value->>'id'
JOIN registry_serving_activation provider
  ON provider.organization=consumer.organization AND provider.architecture=consumer.architecture
  AND provider.plugin=link.value->>'plugin' AND provider.candidate=link.value->>'candidate'
JOIN registry_candidate provider_package ON provider_package.digest=provider.candidate
  AND provider_package.architecture=provider.architecture
CROSS JOIN LATERAL jsonb_array_elements(provider_package.manifest->'capabilities'->'provided') offered(value)
JOIN registry_runtime_activation provider_runtime
  ON provider_runtime.organization=provider.organization AND provider_runtime.plugin=provider.plugin
JOIN registry_intent provider_intent
  ON provider_intent.organization=provider_runtime.organization AND provider_intent.request_id=provider_runtime.request_id
CROSS JOIN LATERAL jsonb_array_elements(provider_intent.snapshot->'routingPlans') route(value)
WHERE c.manifest->>'category'='application' AND declared.value->'optional'='true'::jsonb
  AND offered.value->>'id'=declared.value->>'id'
  AND offered.value->>'route'=route.value->>'routeId'
  AND route.value->'methods' ? 'GET';

-- As in 0024, using the serving set for both sides of a binding.
CREATE OR REPLACE VIEW registry_browser_applications AS
SELECT a.organization, a.plugin, a.candidate, c.manifest->>'name' AS label,
       p.route->>'prefix' AS path,
       CASE WHEN approval.frontend THEN c.manifest->'frontend' ELSE NULL END AS frontend,
       EXISTS (
           SELECT FROM jsonb_array_elements(c.manifest->'registrations'->'routes') AS declared(route)
           WHERE declared.route->>'prefix'=p.route->>'prefix'
             AND declared.route->'contract'->>'path'='/contracts/plugin-configuration/v1.openapi.yaml'
             AND p.route->'methods' ? 'PUT'
       ) AS configuration,
       c.manifest->'registrations'->'navigation' AS navigation
FROM registry_serving_activation a
JOIN registry_runtime_activation r USING (organization,plugin)
JOIN registry_intent i ON i.organization=r.organization AND i.request_id=r.request_id
JOIN registry_approval approval ON approval.organization=a.organization AND approval.plugin=a.plugin
JOIN registry_candidate c ON c.digest=a.candidate AND c.architecture=a.architecture
CROSS JOIN LATERAL jsonb_array_elements(i.snapshot->'routingPlans') AS p(route)
WHERE p.route->'methods' ? 'GET' AND c.manifest->>'category'='application';

-- As in 0025, using the serving set for both sides of a binding.
CREATE OR REPLACE VIEW registry_live_optional_routes AS
SELECT consumer.organization, consumer.plugin, consumer.candidate,
       declared.value->>'id' AS capability, declared.value->>'range' AS version_range,
       offered.version, offered.provider, offered.provider_candidate, offered.path
FROM registry_serving_activation consumer
JOIN registry_candidate package ON package.digest=consumer.candidate AND package.architecture=consumer.architecture
CROSS JOIN LATERAL jsonb_array_elements(package.manifest->'capabilities'->'consumed') declared(value)
LEFT JOIN LATERAL (
  SELECT capability.value->>'version' AS version, provider.plugin AS provider,
         provider.candidate AS provider_candidate, route.value->>'prefix' AS path
  FROM registry_serving_activation provider
  JOIN registry_candidate provider_package ON provider_package.digest=provider.candidate
    AND provider_package.architecture=provider.architecture
  JOIN registry_runtime_activation runtime ON runtime.organization=provider.organization AND runtime.plugin=provider.plugin
  JOIN registry_intent intent ON intent.organization=runtime.organization AND intent.request_id=runtime.request_id
  CROSS JOIN LATERAL jsonb_array_elements(provider_package.manifest->'capabilities'->'provided') capability(value)
  CROSS JOIN LATERAL jsonb_array_elements(intent.snapshot->'routingPlans') route(value)
  WHERE provider.organization=consumer.organization AND provider.architecture=consumer.architecture
    AND provider.plugin<>consumer.plugin AND capability.value->>'id'=declared.value->>'id'
    AND capability.value->>'route'=route.value->>'routeId' AND route.value->'methods' ? 'GET'
) offered ON true
WHERE package.manifest->>'category'='application' AND declared.value->'optional'='true'::jsonb;

-- As in 0033, using the serving set for both sides of a binding.
CREATE OR REPLACE VIEW registry_capability_providers AS
SELECT provider.organization, provider.plugin, provider.candidate,
       capability.value->>'id' AS capability, capability.value->>'version' AS version,
       route.value->>'prefix' AS path
FROM registry_serving_activation provider
JOIN registry_candidate package ON package.digest=provider.candidate AND package.architecture=provider.architecture
JOIN registry_runtime_activation runtime ON runtime.organization=provider.organization AND runtime.plugin=provider.plugin
JOIN registry_intent intent ON intent.organization=runtime.organization AND intent.request_id=runtime.request_id
CROSS JOIN LATERAL jsonb_array_elements(package.manifest->'capabilities'->'provided') capability(value)
CROSS JOIN LATERAL jsonb_array_elements(intent.snapshot->'routingPlans') route(value)
WHERE package.manifest->>'category'='application'
  AND capability.value->>'route'=route.value->>'routeId' AND route.value->'methods' ? 'GET';

-- As in 0034, using the serving set for both sides of a binding.
CREATE OR REPLACE VIEW registry_live_contributions AS
SELECT provider.organization, provider.plugin AS provider, provider.candidate AS provider_candidate,
       contribution.value AS contribution,
       (SELECT route.value->>'prefix'
          FROM registry_runtime_activation runtime
          JOIN registry_intent intent ON intent.organization=runtime.organization AND intent.request_id=runtime.request_id
          CROSS JOIN LATERAL jsonb_array_elements(intent.snapshot->'routingPlans') route(value)
          WHERE runtime.organization=provider.organization AND runtime.plugin=provider.plugin
            AND route.value->>'permission'=contribution.value->>'permission' AND route.value->'methods' ? 'GET'
          ORDER BY char_length(route.value->>'prefix'), route.value->>'prefix' LIMIT 1) AS permission_path,
       host.plugin AS host, host.candidate AS host_candidate, host.point
FROM registry_serving_activation provider
JOIN registry_candidate package ON package.digest=provider.candidate AND package.architecture=provider.architecture
CROSS JOIN LATERAL jsonb_array_elements(COALESCE(package.manifest->'registrations'->'contributions', '[]'::jsonb))
    contribution(value)
LEFT JOIN LATERAL (
  SELECT declared.plugin, declared.candidate, point.value AS point
  FROM registry_serving_activation declared
  JOIN registry_candidate host_package ON host_package.digest=declared.candidate
    AND host_package.architecture=declared.architecture
  CROSS JOIN LATERAL jsonb_array_elements(COALESCE(host_package.manifest->'registrations'->'extensionPoints', '[]'::jsonb))
      point(value)
  WHERE declared.organization=provider.organization AND declared.architecture=provider.architecture
    AND declared.plugin<>provider.plugin AND host_package.manifest->>'category'='application'
    AND point.value->>'id'=contribution.value->>'point'
  LIMIT 1
) host ON true
WHERE package.manifest->>'category'='application';

-- As in 0037, using the serving set for both sides of a binding.
CREATE OR REPLACE VIEW registry_browser_settings AS
SELECT a.organization, a.plugin, a.candidate, c.manifest->'settings' AS declarations
FROM registry_serving_activation a
JOIN registry_candidate c ON c.digest=a.candidate AND c.architecture=a.architecture
WHERE c.manifest->>'category'='application' AND jsonb_array_length(c.manifest->'settings') > 0;

-- Resolve against eligible runtimes in the same statement snapshot.
-- The view exposes declarations even when no active provider offers the capability.
CREATE VIEW registry_live_optional_routes AS
SELECT consumer.organization, consumer.plugin, consumer.candidate,
       declared.value->>'id' AS capability, declared.value->>'range' AS version_range,
       offered.version, offered.provider, offered.provider_candidate, offered.path
FROM registry_eligible_activation consumer
JOIN registry_candidate package ON package.digest=consumer.candidate AND package.architecture=consumer.architecture
CROSS JOIN LATERAL jsonb_array_elements(package.manifest->'capabilities'->'consumed') declared(value)
LEFT JOIN LATERAL (
  SELECT capability.value->>'version' AS version, provider.plugin AS provider,
         provider.candidate AS provider_candidate, route.value->>'prefix' AS path
  FROM registry_eligible_activation provider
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

REVOKE ALL ON registry_live_optional_routes FROM PUBLIC;
GRANT SELECT ON registry_live_optional_routes TO fp_registry_runtime;

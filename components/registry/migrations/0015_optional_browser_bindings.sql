-- The consumer's signed manifest supplies optionality, including for historical snapshots.
CREATE VIEW registry_browser_optional_routes AS
SELECT consumer.organization, consumer.plugin, consumer.candidate,
       declared.value->>'id' AS capability,
       link.value->>'version' AS version,
       provider.plugin AS provider,
       provider.candidate AS provider_candidate,
       route.value->>'prefix' AS path
FROM registry_eligible_activation consumer
JOIN registry_candidate c ON c.digest=consumer.candidate AND c.architecture=consumer.architecture
JOIN registry_runtime_activation runtime ON runtime.organization=consumer.organization AND runtime.plugin=consumer.plugin
JOIN registry_intent intent ON intent.organization=runtime.organization AND intent.request_id=runtime.request_id
CROSS JOIN LATERAL jsonb_array_elements(c.manifest->'capabilities'->'consumed') declared(value)
JOIN LATERAL jsonb_each(intent.snapshot->'bindings') link ON link.key=declared.value->>'id'
JOIN registry_eligible_activation provider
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

CREATE VIEW registry_runtime_optional_bindings AS
SELECT active.organization, active.request_id, declared.value->>'id' AS capability
FROM registry_runtime_activation active
JOIN registry_intent intent ON intent.organization=active.organization AND intent.request_id=active.request_id
JOIN registry_candidate candidate ON candidate.digest=intent.candidate AND candidate.architecture=intent.architecture
CROSS JOIN LATERAL jsonb_array_elements(candidate.manifest->'capabilities'->'consumed') declared(value)
WHERE declared.value->'optional'='true'::jsonb;

REVOKE ALL ON registry_browser_optional_routes, registry_runtime_optional_bindings FROM PUBLIC;
GRANT SELECT ON registry_browser_optional_routes, registry_runtime_optional_bindings TO fp_registry_runtime;

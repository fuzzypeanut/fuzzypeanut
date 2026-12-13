-- Each active application's provided capabilities with the route prefix that serves them. The Gateway resolves its
-- CardDAV and CalDAV targets from this view rather than from fixed plugin IDs (handoff 1.14).
CREATE VIEW registry_capability_providers AS
SELECT provider.organization, provider.plugin, provider.candidate,
       capability.value->>'id' AS capability, capability.value->>'version' AS version,
       route.value->>'prefix' AS path
FROM registry_eligible_activation provider
JOIN registry_candidate package ON package.digest=provider.candidate AND package.architecture=provider.architecture
JOIN registry_runtime_activation runtime ON runtime.organization=provider.organization AND runtime.plugin=provider.plugin
JOIN registry_intent intent ON intent.organization=runtime.organization AND intent.request_id=runtime.request_id
CROSS JOIN LATERAL jsonb_array_elements(package.manifest->'capabilities'->'provided') capability(value)
CROSS JOIN LATERAL jsonb_array_elements(intent.snapshot->'routingPlans') route(value)
WHERE package.manifest->>'category'='application'
  AND capability.value->>'route'=route.value->>'routeId' AND route.value->'methods' ? 'GET';

REVOKE ALL ON registry_capability_providers FROM PUBLIC;
GRANT SELECT ON registry_capability_providers TO fp_registry_runtime;

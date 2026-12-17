-- Contextual actions 1.0.0 (contracts/contextual-actions-v1.md). Each contribution of an active application, with the
-- GET route prefix of the provider route that carries its permission, and the active host application that declares
-- its extension point. A missing host or route stays visible as NULL so the Registry can report why it is left out.
CREATE VIEW registry_live_contributions AS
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
FROM registry_eligible_activation provider
JOIN registry_candidate package ON package.digest=provider.candidate AND package.architecture=provider.architecture
CROSS JOIN LATERAL jsonb_array_elements(COALESCE(package.manifest->'registrations'->'contributions', '[]'::jsonb))
    contribution(value)
LEFT JOIN LATERAL (
  SELECT declared.plugin, declared.candidate, point.value AS point
  FROM registry_eligible_activation declared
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

REVOKE ALL ON registry_live_contributions FROM PUBLIC;
GRANT SELECT ON registry_live_contributions TO fp_registry_runtime;

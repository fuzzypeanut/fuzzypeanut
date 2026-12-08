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
FROM registry_eligible_activation a
JOIN registry_runtime_activation r USING (organization,plugin)
JOIN registry_intent i ON i.organization=r.organization AND i.request_id=r.request_id
JOIN registry_approval approval ON approval.organization=a.organization AND approval.plugin=a.plugin
JOIN registry_candidate c ON c.digest=a.candidate AND c.architecture=a.architecture
CROSS JOIN LATERAL jsonb_array_elements(i.snapshot->'routingPlans') AS p(route)
WHERE p.route->'methods' ? 'GET' AND c.manifest->>'category'='application';

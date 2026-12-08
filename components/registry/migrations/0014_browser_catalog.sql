CREATE VIEW registry_browser_applications AS
SELECT a.organization, a.plugin, a.candidate, c.manifest->>'name' AS label,
       p.route->>'prefix' AS path,
       CASE WHEN approval.frontend THEN c.manifest->'frontend' ELSE NULL END AS frontend
FROM registry_eligible_activation a
JOIN registry_runtime_activation r USING (organization,plugin)
JOIN registry_intent i ON i.organization=r.organization AND i.request_id=r.request_id
JOIN registry_approval approval ON approval.organization=a.organization AND approval.plugin=a.plugin
JOIN registry_candidate c ON c.digest=a.candidate AND c.architecture=a.architecture
CROSS JOIN LATERAL jsonb_array_elements(i.snapshot->'routingPlans') AS p(route)
WHERE c.manifest->>'category'='application' AND p.route->'methods' ? 'GET';
REVOKE ALL ON registry_browser_applications FROM PUBLIC;
GRANT SELECT ON registry_browser_applications TO fp_registry_runtime;

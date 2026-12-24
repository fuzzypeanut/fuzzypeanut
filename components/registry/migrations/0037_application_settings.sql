-- Only public declarations from the active signed candidate, never its manifest or settings values.
CREATE VIEW registry_browser_settings AS
SELECT a.organization, a.plugin, a.candidate, c.manifest->'settings' AS declarations
FROM registry_eligible_activation a
JOIN registry_candidate c ON c.digest=a.candidate AND c.architecture=a.architecture
WHERE c.manifest->>'category'='application' AND jsonb_array_length(c.manifest->'settings') > 0;
REVOKE ALL ON registry_browser_settings FROM PUBLIC;
GRANT SELECT ON registry_browser_settings TO fp_registry_runtime;

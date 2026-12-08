-- The private read gate may deny execution on a terminal per-target record.
GRANT SELECT (organization, request_id, target, state)
    ON registry_execution_observation TO fp_registry_runtime;

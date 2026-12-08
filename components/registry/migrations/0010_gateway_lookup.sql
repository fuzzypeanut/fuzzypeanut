ALTER TABLE registry_controller_key ADD COLUMN allow_route_lookup boolean NOT NULL DEFAULT false;
ALTER TABLE registry_controller_key ADD CHECK (NOT (allow_activation AND allow_route_lookup));

GRANT SELECT ON registry_eligible_activation TO fp_registry_runtime;
GRANT SELECT (organization,plugin,request_id,target) ON registry_runtime_activation TO fp_registry_runtime;

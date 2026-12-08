CREATE TABLE registry_execution_observation (
    organization text NOT NULL,
    request_id text NOT NULL,
    target text NOT NULL CHECK (target IN ('compose','kubernetes')),
    state text NOT NULL CHECK (state IN ('running','quarantined','cleaned')),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (organization,request_id,target),
    FOREIGN KEY (organization,request_id) REFERENCES registry_execution_fence
);
REVOKE ALL ON registry_execution_observation FROM PUBLIC,fp_registry_runtime;

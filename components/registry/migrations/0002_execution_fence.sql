CREATE TABLE registry_execution_fence (
    organization text NOT NULL,
    request_id text NOT NULL,
    nonce uuid NOT NULL UNIQUE,
    prepared_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (organization,request_id),
    FOREIGN KEY (organization,request_id) REFERENCES registry_intent
);
REVOKE ALL ON registry_execution_fence FROM PUBLIC,fp_registry_runtime;

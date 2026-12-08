CREATE TABLE registry_uninstall (
    organization text NOT NULL REFERENCES registry_organization,
    request_id text NOT NULL,
    plugin text NOT NULL,
    target text NOT NULL CHECK (target IN ('compose','kubernetes')),
    generation bigint NOT NULL,
    completed_at timestamptz,
    PRIMARY KEY (organization,request_id)
);
CREATE UNIQUE INDEX registry_one_pending_uninstall
    ON registry_uninstall (organization,plugin) WHERE completed_at IS NULL;
REVOKE ALL ON registry_uninstall FROM PUBLIC,fp_registry_runtime;

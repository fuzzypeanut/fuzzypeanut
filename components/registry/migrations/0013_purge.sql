CREATE TABLE registry_purge (
    organization text NOT NULL,
    request_id text NOT NULL,
    plugin text NOT NULL,
    uninstall text NOT NULL,
    plan jsonb NOT NULL,
    confirmation_hash text NOT NULL,
    confirmed_at timestamptz,
    completed_at timestamptz,
    receipt text,
    PRIMARY KEY (organization,request_id),
    FOREIGN KEY (organization,uninstall) REFERENCES registry_uninstall (organization,request_id)
);
CREATE UNIQUE INDEX registry_one_pending_purge
    ON registry_purge (organization,plugin) WHERE confirmed_at IS NOT NULL AND completed_at IS NULL;
REVOKE ALL ON registry_purge FROM PUBLIC,fp_registry_runtime;

CREATE TABLE registry_purge_owner (
    organization text NOT NULL REFERENCES registry_organization,
    plugin text NOT NULL,
    scope_id text NOT NULL,
    public_key text NOT NULL,
    PRIMARY KEY (organization,plugin,scope_id)
);
REVOKE ALL ON registry_purge_owner FROM PUBLIC,fp_registry_runtime;

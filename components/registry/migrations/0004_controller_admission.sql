CREATE TABLE registry_controller_key (
    issuer text NOT NULL,
    organization text NOT NULL,
    key_id text NOT NULL,
    public_key text NOT NULL,
    withdrawn boolean NOT NULL DEFAULT false,
    PRIMARY KEY (issuer,organization,key_id),
    UNIQUE (issuer,organization,public_key)
);
REVOKE ALL ON registry_controller_key FROM PUBLIC,fp_registry_runtime;

-- The private transport has only the grants needed to inspect current fences.
GRANT SELECT ON registry_controller_key,registry_execution_fence,registry_intent,
    registry_organization,registry_authority TO fp_registry_runtime;

CREATE TABLE workload_key_state (
    issuer varchar(128) NOT NULL,
    public_key varchar(512) NOT NULL,
    admitted_at timestamptz,
    admitted_by varchar(128),
    withdrawn_at timestamptz,
    withdrawn_by varchar(128),
    PRIMARY KEY (issuer,public_key)
);
REVOKE ALL ON workload_key_state FROM PUBLIC,fp_authorization_runtime;
GRANT SELECT ON workload_key_state TO fp_authorization_runtime;

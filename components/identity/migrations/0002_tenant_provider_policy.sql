CREATE TABLE organization_auth_policy (
    organization_id varchar(128) PRIMARY KEY
);
CREATE TABLE organization_provider (
    organization_id varchar(128) NOT NULL REFERENCES organization_auth_policy(organization_id),
    provider_id varchar(128) NOT NULL REFERENCES provider(id),
    PRIMARY KEY (organization_id,provider_id)
);

ALTER TABLE identity_operator_journal ADD COLUMN organization_id varchar(128)
    REFERENCES organization_auth_policy(organization_id);
REVOKE ALL ON organization_auth_policy,organization_provider FROM PUBLIC,fp_identity_runtime;
GRANT SELECT ON organization_auth_policy,organization_provider TO fp_identity_runtime;

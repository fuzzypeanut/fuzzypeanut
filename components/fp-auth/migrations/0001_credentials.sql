CREATE TABLE local_account (
    id uuid PRIMARY KEY,
    login varchar(128) NOT NULL UNIQUE,
    password_hash text NOT NULL,
    encrypted_totp bytea NOT NULL,
    last_step bigint NOT NULL DEFAULT -1,
    enabled boolean NOT NULL DEFAULT true
);
CREATE TABLE recovery_code (
    account_id uuid NOT NULL REFERENCES local_account(id),
    digest bytea NOT NULL CHECK (octet_length(digest) = 32),
    PRIMARY KEY (account_id,digest)
);
CREATE TABLE auth_budget (
    principal bytea NOT NULL CHECK (octet_length(principal) = 32),
    budget_window bigint NOT NULL,
    attempts integer NOT NULL CHECK (attempts > 0),
    PRIMARY KEY (principal,budget_window)
);
CREATE INDEX auth_budget_window ON auth_budget(budget_window);
CREATE TABLE credential_event (
    id uuid PRIMARY KEY,
    account_id uuid REFERENCES local_account(id),
    action varchar(64) NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON local_account,recovery_code,auth_budget,credential_event,_sqlx_migrations
    FROM PUBLIC,fp_fp_auth_runtime;
GRANT SELECT ON local_account,recovery_code,auth_budget TO fp_fp_auth_runtime;
GRANT UPDATE (last_step) ON local_account TO fp_fp_auth_runtime;
GRANT DELETE ON recovery_code TO fp_fp_auth_runtime;
GRANT INSERT,UPDATE ON auth_budget TO fp_fp_auth_runtime;
GRANT INSERT ON credential_event TO fp_fp_auth_runtime;

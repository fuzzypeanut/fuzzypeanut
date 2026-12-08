CREATE TABLE account_appearance (
    account uuid PRIMARY KEY REFERENCES canonical_user(id) ON DELETE CASCADE,
    revision bigint NOT NULL CHECK (revision > 0),
    preferences jsonb NOT NULL CHECK (jsonb_typeof(preferences) = 'object')
);
GRANT SELECT, INSERT, UPDATE ON account_appearance TO fp_identity_runtime;

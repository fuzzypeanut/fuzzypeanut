ALTER TABLE local_account ADD COLUMN passkey_generation bigint NOT NULL DEFAULT 0;
ALTER TABLE passkey_challenge ADD COLUMN passkey_generation bigint;
UPDATE passkey_challenge SET passkey_generation=0 WHERE purpose='enroll';
GRANT UPDATE (passkey_generation) ON local_account TO fp_fp_auth_runtime;
GRANT DELETE ON passkey_credential TO fp_fp_auth_runtime;

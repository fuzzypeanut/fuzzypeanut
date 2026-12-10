-- Credential changes for the platform Audit ledger (AR-5). credential_event already records each change durably;
-- these columns let the serving process deliver the auditable ones once, with the canonical account as target.
-- fp_auth learns an account's canonical ID from Identity when it establishes a session; events of an account that
-- has never had one wait until it does. Audit accepts identical replays, so both Shell instances may deliver.
ALTER TABLE local_account ADD COLUMN canonical_actor uuid;
ALTER TABLE credential_event ADD COLUMN audit_delivered_at timestamptz;
CREATE INDEX credential_event_audit_pending ON credential_event(occurred_at, id)
    WHERE audit_delivered_at IS NULL AND action IN ('initial_enrollment','authenticator_replaced','password_changed',
        'recovery_codes_rotated','passkey_removed','operator_retire','session_revocation_incomplete');
GRANT UPDATE (canonical_actor) ON local_account TO fp_fp_auth_runtime;
GRANT SELECT (id, account_id, action, occurred_at, audit_delivered_at) ON credential_event TO fp_fp_auth_runtime;
GRANT UPDATE (audit_delivered_at) ON credential_event TO fp_fp_auth_runtime;

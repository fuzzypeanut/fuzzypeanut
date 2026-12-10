-- PRD 0008: an account administrator's authenticator reset retires the target's native credentials from the serving
-- process, not only from the operator command. The runtime may now disable a credential account and free its sign-in
-- name, and a credential event can name the administrator who caused it so Audit attributes the retirement.
GRANT UPDATE (enabled, login) ON local_account TO fp_fp_auth_runtime;
ALTER TABLE credential_event ADD COLUMN actor varchar(128) CHECK (actor ~ '^[A-Za-z0-9._:-]{1,128}$');
DROP INDEX credential_event_audit_pending;
CREATE INDEX credential_event_audit_pending ON credential_event(occurred_at, id)
    WHERE audit_delivered_at IS NULL AND action IN ('initial_enrollment','authenticator_replaced','password_changed',
        'recovery_codes_rotated','passkey_removed','operator_retire','admin_retire','session_revocation_incomplete');
GRANT SELECT (actor) ON credential_event TO fp_fp_auth_runtime;

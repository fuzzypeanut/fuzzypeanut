-- Account security events for the platform Audit ledger (AR-5). Identity records metadata only: the action, the
-- attributable actor (operator name, workload or account), the target account and when it happened. The serving
-- process delivers undelivered rows to Audit with its own signed writer proof; Audit accepts an identical replay, so
-- concurrent replicas and retries are safe. The journal trigger covers operator recovery; self-service session
-- revocation writes its row directly.
CREATE TABLE identity_audit_outbox (
    id uuid PRIMARY KEY,
    action varchar(96) NOT NULL CHECK (action ~ '^fp\.identity\.[a-z.-]+$'),
    actor varchar(128) NOT NULL CHECK (actor ~ '^[A-Za-z0-9._:-]{1,128}$'),
    target uuid NOT NULL REFERENCES canonical_user(id),
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    delivered_at timestamptz
);
CREATE INDEX identity_audit_outbox_pending ON identity_audit_outbox(occurred_at, id) WHERE delivered_at IS NULL;
REVOKE ALL ON identity_audit_outbox FROM PUBLIC, fp_identity_runtime;
GRANT SELECT, INSERT ON identity_audit_outbox TO fp_identity_runtime;
GRANT UPDATE (delivered_at) ON identity_audit_outbox TO fp_identity_runtime;

CREATE FUNCTION identity_audit_from_journal() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    actor text := CASE WHEN NEW.actor ~ '^[A-Za-z0-9._:-]{1,128}$' THEN NEW.actor ELSE 'fp.identity' END;
BEGIN
    IF NEW.user_id IS NULL THEN RETURN NEW; END IF;
    IF NEW.action = 'issue-recovery-invitation' THEN
        -- One operator command: the recovery request, the account's containment and its session revocation.
        INSERT INTO identity_audit_outbox(id,action,actor,target,occurred_at) VALUES
            (gen_random_uuid(),'fp.identity.account.recovery.request',actor,NEW.user_id,NEW.created_at),
            (gen_random_uuid(),'fp.identity.account.recovery.contain',actor,NEW.user_id,NEW.created_at),
            (gen_random_uuid(),'fp.identity.account.sessions.revoke',actor,NEW.user_id,NEW.created_at);
    ELSIF NEW.action = 'accept-recovery-invitation' THEN
        INSERT INTO identity_audit_outbox(id,action,actor,target,occurred_at)
            VALUES (gen_random_uuid(),'fp.identity.account.recovery.complete',NEW.user_id::text,NEW.user_id,NEW.created_at);
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION identity_audit_from_journal() FROM PUBLIC, fp_identity_runtime;
CREATE TRIGGER identity_audit_from_journal AFTER INSERT ON identity_operator_journal
    FOR EACH ROW EXECUTE FUNCTION identity_audit_from_journal();

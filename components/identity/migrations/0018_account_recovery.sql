-- Operator recovery of an account whose native credentials may be compromised. In one transaction the account is
-- contained: its bindings with the selected provider are retired, every platform session and device credential is
-- revoked, the session generation advances, and any open invitation is withdrawn. A single-use, one-hour recovery invitation then lets
-- the owner enroll new credentials through the ordinary ceremony. The canonical account, its administrator role,
-- organization memberships and grants are untouched. Returns the retired subjects for the credential provider.
ALTER TABLE account_invitation ADD COLUMN recovery boolean NOT NULL DEFAULT false;

CREATE FUNCTION issue_recovery_invitation(operator_name text, target uuid, selected_provider text, token bytea)
RETURNS SETOF text LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    revision bigint;
    request uuid := gen_random_uuid();
BEGIN
    PERFORM FROM canonical_user WHERE id=target AND enabled FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'account unavailable'; END IF;
    IF EXISTS (SELECT FROM identity_binding WHERE user_id=target AND enabled AND provider_id<>selected_provider) THEN
        RAISE EXCEPTION 'account has sign-in bindings with another provider';
    END IF;
    SELECT p.revision INTO revision FROM provider p WHERE id=selected_provider AND enabled FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'provider unavailable'; END IF;
    RETURN QUERY UPDATE identity_binding SET enabled=false
        WHERE user_id=target AND provider_id=selected_provider AND enabled RETURNING subject::text;
    UPDATE platform_session SET revoked_at=clock_timestamp() WHERE user_id=target AND revoked_at IS NULL;
    UPDATE canonical_user SET session_generation=session_generation+1 WHERE id=target;
    UPDATE device_credential SET revoked_at=clock_timestamp() WHERE account=target AND revoked_at IS NULL;
    UPDATE account_invitation SET revoked_at=clock_timestamp()
        WHERE account_id=target AND revoked_at IS NULL AND bound_at IS NULL;
    INSERT INTO account_invitation(request_id,token_digest,account_id,provider_id,provider_revision,administrator,recovery)
        VALUES(request,token,target,selected_provider,revision,target,true);
    INSERT INTO identity_operator_journal(id,action,actor,user_id,provider_id)
        VALUES(request,'issue-recovery-invitation',operator_name,target,selected_provider);
END;
$$;
REVOKE ALL ON FUNCTION issue_recovery_invitation(text,uuid,text,bytea) FROM PUBLIC,fp_identity_runtime;

-- A recovery invitation may bind an account administrator, and only bindings still enabled block it.
CREATE OR REPLACE FUNCTION accept_account_invitation(token bytea, selected_provider text, selected_issuer text,
    workload text, expected_subject uuid, deadline timestamptz)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    invitation account_invitation%ROWTYPE;
BEGIN
    SELECT * INTO invitation FROM account_invitation WHERE token_digest=token;
    IF NOT FOUND OR invitation.provider_id<>selected_provider THEN RETURN NULL; END IF;
    IF invitation.bootstrap THEN PERFORM pg_advisory_xact_lock(27183914); END IF;
    -- Share the lock order used for issuance and the operator's account mutations.
    PERFORM 1 FROM canonical_user WHERE id=invitation.account_id AND enabled FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT * INTO invitation FROM account_invitation WHERE token_digest=token FOR UPDATE;
    IF invitation.revoked_at IS NOT NULL OR invitation.expires_at<=clock_timestamp()
        OR deadline<=clock_timestamp()
        OR (NOT invitation.bootstrap AND NOT invitation.recovery
            AND EXISTS (SELECT 1 FROM account_administrator WHERE account_id=invitation.account_id))
        OR NOT EXISTS (SELECT 1 FROM provider WHERE id=selected_provider AND issuer=selected_issuer
             AND asserting_workload=workload AND enabled AND revision=invitation.provider_revision)
        THEN RETURN NULL; END IF;
    IF invitation.bound_at IS NOT NULL THEN
        IF EXISTS (SELECT 1 FROM identity_binding WHERE user_id=invitation.account_id
            AND provider_id=selected_provider AND issuer=selected_issuer
            AND subject=invitation.subject::text AND enabled)
            THEN RETURN invitation.subject; END IF;
        RETURN NULL;
    END IF;
    IF EXISTS (SELECT 1 FROM identity_binding WHERE user_id=invitation.account_id
        AND (enabled OR NOT invitation.recovery)) THEN RETURN NULL; END IF;
    IF expected_subject IS NULL THEN RETURN invitation.subject; END IF;
    IF expected_subject<>invitation.subject THEN RETURN NULL; END IF;
    IF invitation.bootstrap THEN
        LOCK TABLE account_administrator IN SHARE ROW EXCLUSIVE MODE;
        IF EXISTS (SELECT FROM account_administrator) THEN RETURN NULL; END IF;
    END IF;
    INSERT INTO identity_binding (issuer,subject,provider_id,user_id)
        VALUES (selected_issuer,expected_subject::text,selected_provider,invitation.account_id);
    IF invitation.bootstrap THEN
        PERFORM set_account_administrator(invitation.account_id,true,true);
    END IF;
    UPDATE account_invitation SET bound_at=clock_timestamp() WHERE request_id=invitation.request_id;
    INSERT INTO identity_operator_journal (id,action,actor,user_id,provider_id)
        VALUES (gen_random_uuid(),CASE WHEN invitation.recovery THEN 'accept-recovery-invitation' ELSE 'accept-invitation' END,
                invitation.account_id::text,invitation.account_id,selected_provider);
    RETURN invitation.subject;
END;
$$;

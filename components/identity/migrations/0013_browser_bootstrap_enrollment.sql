ALTER TABLE account_invitation ADD COLUMN bootstrap boolean NOT NULL DEFAULT false;

CREATE FUNCTION issue_bootstrap_invitation(operator_name text, target uuid, selected_provider text, token bytea)
RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    revision bigint;
    request uuid := gen_random_uuid();
BEGIN
    PERFORM pg_advisory_xact_lock(27183914);
    PERFORM FROM canonical_user WHERE id=target AND enabled FOR UPDATE;
    IF NOT FOUND OR EXISTS (SELECT FROM account_administrator)
        OR EXISTS (SELECT FROM identity_binding WHERE user_id=target)
        OR EXISTS (SELECT FROM account_invitation WHERE bootstrap AND bound_at IS NOT NULL)
        OR EXISTS (SELECT FROM account_invitation WHERE bootstrap AND revoked_at IS NULL AND expires_at>clock_timestamp())
        THEN RETURN false; END IF;
    SELECT p.revision INTO revision FROM provider p WHERE id=selected_provider AND enabled FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
    INSERT INTO account_invitation(request_id,token_digest,account_id,provider_id,provider_revision,administrator,bootstrap)
        VALUES(request,token,target,selected_provider,revision,target,true);
    INSERT INTO identity_operator_journal(id,action,actor,user_id,provider_id)
        VALUES(request,'issue-bootstrap-invitation',operator_name,target,selected_provider);
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION issue_bootstrap_invitation(text,uuid,text,bytea) FROM PUBLIC,fp_identity_runtime;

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
        OR (NOT invitation.bootstrap AND EXISTS (SELECT 1 FROM account_administrator WHERE account_id=invitation.account_id))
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
    IF EXISTS (SELECT 1 FROM identity_binding WHERE user_id=invitation.account_id) THEN RETURN NULL; END IF;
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
        VALUES (gen_random_uuid(),'accept-invitation',invitation.account_id::text,invitation.account_id,selected_provider);
    RETURN invitation.subject;
END;
$$;

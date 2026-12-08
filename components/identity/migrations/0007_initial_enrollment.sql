CREATE TABLE account_invitation (
    request_id uuid PRIMARY KEY,
    token_digest bytea NOT NULL UNIQUE CHECK (octet_length(token_digest)=32),
    account_id uuid NOT NULL REFERENCES canonical_user(id),
    provider_id varchar(128) NOT NULL REFERENCES provider(id),
    provider_revision bigint NOT NULL,
    subject uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    administrator uuid NOT NULL REFERENCES canonical_user(id),
    expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '1 hour',
    revoked_at timestamptz,
    bound_at timestamptz
);
CREATE INDEX account_invitation_account ON account_invitation(account_id);
REVOKE ALL ON account_invitation FROM PUBLIC,fp_identity_runtime;

CREATE FUNCTION issue_account_invitation(session_digest bytea, target uuid, selected_provider text,
    token bytea, request uuid, deadline timestamptz)
RETURNS TABLE (outcome text, expiration timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    actor uuid;
    existing account_invitation%ROWTYPE;
    current_provider_revision bigint;
    invitation_expiration timestamptz;
BEGIN
    SELECT s.user_id INTO actor FROM current_platform_session s
        JOIN account_administrator a ON a.account_id=s.user_id WHERE s.digest=session_digest FOR SHARE OF a;
    IF actor IS NULL OR clock_timestamp()>=deadline THEN
        RETURN QUERY SELECT 'denied'::text,NULL::timestamptz;
        RETURN;
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(request::text,0));
    PERFORM 1 FROM canonical_user WHERE id=target AND enabled FOR UPDATE;
    IF NOT FOUND OR clock_timestamp()>=deadline OR NOT EXISTS (
        SELECT 1 FROM current_platform_session s WHERE s.digest=session_digest AND s.user_id=actor)
        OR EXISTS (SELECT 1 FROM account_administrator WHERE account_id=target) THEN
        RETURN QUERY SELECT 'denied'::text,NULL::timestamptz;
        RETURN;
    END IF;
    SELECT revision INTO current_provider_revision FROM provider WHERE id=selected_provider AND enabled;
    SELECT * INTO existing FROM account_invitation WHERE request_id=request;
    IF FOUND THEN
        IF (existing.administrator,existing.account_id,existing.provider_id,existing.token_digest)
            IS NOT DISTINCT FROM (actor,target,selected_provider::varchar,token)
            AND existing.revoked_at IS NULL AND existing.expires_at>clock_timestamp()
            AND current_provider_revision=existing.provider_revision THEN
            RETURN QUERY SELECT 'saved'::text,existing.expires_at;
        ELSE
            RETURN QUERY SELECT 'conflict'::text,NULL::timestamptz;
        END IF;
        RETURN;
    END IF;
    IF current_provider_revision IS NULL OR EXISTS (SELECT 1 FROM identity_binding WHERE user_id=target)
        OR EXISTS (SELECT 1 FROM account_invitation WHERE token_digest=token) THEN
        RETURN QUERY SELECT 'conflict'::text,NULL::timestamptz;
        RETURN;
    END IF;
    UPDATE account_invitation SET revoked_at=clock_timestamp()
        WHERE account_id=target AND revoked_at IS NULL AND bound_at IS NULL;
    INSERT INTO account_invitation (request_id,token_digest,account_id,provider_id,provider_revision,administrator)
        VALUES (request,token,target,selected_provider,current_provider_revision,actor)
        RETURNING expires_at INTO invitation_expiration;
    INSERT INTO identity_operator_journal (id,action,actor,user_id,provider_id)
        VALUES (request,'issue-invitation',actor::text,target,selected_provider);
    RETURN QUERY SELECT 'saved'::text,invitation_expiration;
END;
$$;
REVOKE ALL ON FUNCTION issue_account_invitation(bytea,uuid,text,bytea,uuid,timestamptz) FROM PUBLIC,fp_identity_runtime;
GRANT EXECUTE ON FUNCTION issue_account_invitation(bytea,uuid,text,bytea,uuid,timestamptz) TO fp_identity_runtime;

CREATE FUNCTION accept_account_invitation(token bytea, selected_provider text, selected_issuer text,
    workload text, expected_subject uuid, deadline timestamptz)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    invitation account_invitation%ROWTYPE;
BEGIN
    SELECT * INTO invitation FROM account_invitation WHERE token_digest=token;
    IF NOT FOUND OR invitation.provider_id<>selected_provider THEN RETURN NULL; END IF;
    -- Share the lock order used for issuance and the operator's account mutations.
    PERFORM 1 FROM canonical_user WHERE id=invitation.account_id AND enabled FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT * INTO invitation FROM account_invitation WHERE token_digest=token FOR UPDATE;
    IF invitation.revoked_at IS NOT NULL OR invitation.expires_at<=clock_timestamp()
        OR deadline<=clock_timestamp()
        OR EXISTS (SELECT 1 FROM account_administrator WHERE account_id=invitation.account_id)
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
    INSERT INTO identity_binding (issuer,subject,provider_id,user_id)
        VALUES (selected_issuer,expected_subject::text,selected_provider,invitation.account_id);
    UPDATE account_invitation SET bound_at=clock_timestamp() WHERE request_id=invitation.request_id;
    INSERT INTO identity_operator_journal (id,action,actor,user_id,provider_id)
        VALUES (gen_random_uuid(),'accept-invitation',invitation.account_id::text,invitation.account_id,selected_provider);
    RETURN invitation.subject;
END;
$$;
REVOKE ALL ON FUNCTION accept_account_invitation(bytea,text,text,text,uuid,timestamptz) FROM PUBLIC,fp_identity_runtime;
GRANT EXECUTE ON FUNCTION accept_account_invitation(bytea,text,text,text,uuid,timestamptz) TO fp_identity_runtime;

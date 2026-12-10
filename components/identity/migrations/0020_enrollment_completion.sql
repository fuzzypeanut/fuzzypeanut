-- PRD 0008: organization invitations, administrator-authorized authenticator reset and federation-preserving
-- native enrollment, all completed through the shared invitation ceremony.
--
-- Invitation rules, for the native (selected) provider only:
--   * An ordinary, organization, recovery or reset invitation is blocked only by an enabled binding with the selected
--     provider. Federated bindings never block it and are never changed, so a federated-only account can add native
--     credentials and a reset keeps federated sign-in.
--   * Ordinary and organization invitations never target an account administrator; recovery and reset invitations may.
--   * A bootstrap invitation still requires an account with no binding at all.
ALTER TABLE account_invitation
    ADD COLUMN organization_id varchar(128) CHECK (organization_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
    ADD COLUMN reset boolean NOT NULL DEFAULT false;

-- One administrator reset command. A retry with the same request returns the same retired native subjects, so the
-- native provider can finish retiring their credentials after a partial failure.
CREATE TABLE account_reset_receipt (
    request_id uuid PRIMARY KEY REFERENCES account_invitation(request_id),
    actor uuid NOT NULL REFERENCES canonical_user(id),
    target uuid NOT NULL REFERENCES canonical_user(id),
    retired text[] NOT NULL
);
REVOKE ALL ON account_reset_receipt FROM PUBLIC, fp_identity_runtime;

-- Memberships owed to Authorization by completed organization invitations. The serving process delivers each row
-- with a delegation proof naming the inviter; Authorization re-checks the inviter's permission and admits the account
-- idempotently. The recorded outcome and its Audit event commit together.
CREATE TABLE membership_outbox (
    invitation uuid PRIMARY KEY REFERENCES account_invitation(request_id),
    organization_id varchar(128) NOT NULL,
    account uuid NOT NULL REFERENCES canonical_user(id),
    inviter uuid NOT NULL REFERENCES canonical_user(id),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    delivered_at timestamptz,
    outcome varchar(16) CHECK (outcome IN ('admitted', 'denied')),
    CHECK ((delivered_at IS NULL) = (outcome IS NULL))
);
CREATE INDEX membership_outbox_pending ON membership_outbox(created_at, invitation) WHERE delivered_at IS NULL;
REVOKE ALL ON membership_outbox FROM PUBLIC, fp_identity_runtime;
GRANT SELECT ON membership_outbox TO fp_identity_runtime;
GRANT UPDATE (delivered_at, outcome) ON membership_outbox TO fp_identity_runtime;

DROP FUNCTION issue_account_invitation(bytea,uuid,text,bytea,uuid,timestamptz);
CREATE FUNCTION issue_account_invitation(session_digest bytea, target uuid, selected_provider text,
    token bytea, request uuid, deadline timestamptz, organization text)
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
        IF (existing.administrator,existing.account_id,existing.provider_id,existing.token_digest,existing.organization_id)
            IS NOT DISTINCT FROM (actor,target,selected_provider::varchar,token,organization::varchar)
            AND NOT existing.reset AND NOT existing.recovery AND NOT existing.bootstrap
            AND existing.revoked_at IS NULL AND existing.expires_at>clock_timestamp()
            AND current_provider_revision=existing.provider_revision THEN
            RETURN QUERY SELECT 'saved'::text,existing.expires_at;
        ELSE
            RETURN QUERY SELECT 'conflict'::text,NULL::timestamptz;
        END IF;
        RETURN;
    END IF;
    IF current_provider_revision IS NULL
        OR EXISTS (SELECT 1 FROM identity_binding WHERE user_id=target AND provider_id=selected_provider AND enabled)
        OR EXISTS (SELECT 1 FROM account_invitation WHERE token_digest=token) THEN
        RETURN QUERY SELECT 'conflict'::text,NULL::timestamptz;
        RETURN;
    END IF;
    UPDATE account_invitation SET revoked_at=clock_timestamp()
        WHERE account_id=target AND revoked_at IS NULL AND bound_at IS NULL;
    INSERT INTO account_invitation (request_id,token_digest,account_id,provider_id,provider_revision,administrator,
            organization_id)
        VALUES (request,token,target,selected_provider,current_provider_revision,actor,organization)
        RETURNING expires_at INTO invitation_expiration;
    INSERT INTO identity_operator_journal (id,action,actor,user_id,provider_id)
        VALUES (request,'issue-invitation',actor::text,target,selected_provider);
    RETURN QUERY SELECT 'saved'::text,invitation_expiration;
END;
$$;
REVOKE ALL ON FUNCTION issue_account_invitation(bytea,uuid,text,bytea,uuid,timestamptz,text) FROM PUBLIC,fp_identity_runtime;
GRANT EXECUTE ON FUNCTION issue_account_invitation(bytea,uuid,text,bytea,uuid,timestamptz,text) TO fp_identity_runtime;

-- Administrator-authorized reset. The acting session must be an account administrator's, bound to the native
-- subject that the provider has just verified with password and authenticator code. The anchor administrator and the
-- actor's own account are never targets. In one transaction the target's native bindings are disabled, every platform
-- session and device credential is revoked, the session generation advances, open invitations are withdrawn and a
-- one-hour reset invitation is issued. Returns the retired native subjects for the provider to retire.
CREATE FUNCTION reset_account_authenticator(session_digest bytea, target uuid, selected_provider text, token bytea,
    request uuid, verified_subject text, verified_provider text, verified_issuer text, asserting_workload text,
    deadline timestamptz)
RETURNS TABLE (outcome text, actor uuid, expiration timestamptz, retired text[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    administrator uuid;
    receipt account_reset_receipt%ROWTYPE;
    provider_revision bigint;
    subjects text[];
    invitation_expiration timestamptz;
BEGIN
    SELECT c.user_id INTO administrator FROM current_platform_session c
        JOIN platform_session s USING (digest)
        JOIN provider p ON p.id=s.provider_id
        JOIN account_administrator a ON a.account_id=c.user_id
        WHERE c.digest=session_digest AND s.subject=verified_subject AND s.provider_id=verified_provider
            AND s.issuer=verified_issuer AND p.asserting_workload=$9
        FOR SHARE OF a;
    IF administrator IS NULL OR administrator=target OR clock_timestamp()>=deadline THEN
        RETURN QUERY SELECT 'denied'::text,NULL::uuid,NULL::timestamptz,NULL::text[]; RETURN;
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(request::text,0));
    SELECT * INTO receipt FROM account_reset_receipt WHERE request_id=request;
    IF FOUND THEN
        IF (receipt.actor,receipt.target) IS NOT DISTINCT FROM (administrator,target) AND EXISTS (
            SELECT FROM account_invitation WHERE request_id=request AND token_digest=token) THEN
            RETURN QUERY SELECT 'saved'::text,administrator,i.expires_at,receipt.retired
                FROM account_invitation i WHERE i.request_id=request;
        ELSE
            RETURN QUERY SELECT 'conflict'::text,NULL::uuid,NULL::timestamptz,NULL::text[];
        END IF;
        RETURN;
    END IF;
    IF EXISTS (SELECT FROM account_invitation WHERE request_id=request) THEN
        RETURN QUERY SELECT 'conflict'::text,NULL::uuid,NULL::timestamptz,NULL::text[]; RETURN;
    END IF;
    PERFORM FROM canonical_user WHERE id=target AND enabled FOR UPDATE;
    IF NOT FOUND OR clock_timestamp()>=deadline
        OR NOT EXISTS (SELECT FROM current_platform_session c WHERE c.digest=session_digest AND c.user_id=administrator)
        OR EXISTS (SELECT FROM account_administrator WHERE account_id=target AND operator_managed) THEN
        RETURN QUERY SELECT 'denied'::text,NULL::uuid,NULL::timestamptz,NULL::text[]; RETURN;
    END IF;
    SELECT p.revision INTO provider_revision FROM provider p WHERE p.id=selected_provider AND p.enabled FOR SHARE;
    -- An account that never enrolled natively gets an ordinary invitation instead. One whose native binding is already
    -- disabled (an earlier reset or recovery whose invitation lapsed) can be reset again; nothing is left to retire.
    IF provider_revision IS NULL
        OR NOT EXISTS (SELECT FROM identity_binding WHERE user_id=target AND provider_id=selected_provider)
        OR EXISTS (SELECT FROM account_invitation WHERE token_digest=token) THEN
        RETURN QUERY SELECT 'conflict'::text,NULL::uuid,NULL::timestamptz,NULL::text[]; RETURN;
    END IF;
    WITH disabled AS (
        UPDATE identity_binding SET enabled=false
            WHERE user_id=target AND provider_id=selected_provider AND enabled RETURNING subject::text
    ) SELECT coalesce(array_agg(subject ORDER BY subject),'{}') INTO subjects FROM disabled;
    UPDATE platform_session SET revoked_at=clock_timestamp() WHERE user_id=target AND revoked_at IS NULL;
    UPDATE canonical_user SET session_generation=session_generation+1 WHERE id=target;
    UPDATE device_credential SET revoked_at=clock_timestamp() WHERE account=target AND revoked_at IS NULL;
    UPDATE account_invitation SET revoked_at=clock_timestamp()
        WHERE account_id=target AND revoked_at IS NULL AND bound_at IS NULL;
    INSERT INTO account_invitation(request_id,token_digest,account_id,provider_id,provider_revision,administrator,reset)
        VALUES(request,token,target,selected_provider,provider_revision,administrator,true)
        RETURNING expires_at INTO invitation_expiration;
    INSERT INTO account_reset_receipt(request_id,actor,target,retired) VALUES (request,administrator,target,subjects);
    INSERT INTO identity_operator_journal(id,action,actor,user_id,provider_id)
        VALUES(request,'issue-reset-invitation',administrator::text,target,selected_provider);
    RETURN QUERY SELECT 'saved'::text,administrator,invitation_expiration,subjects;
END;
$$;
REVOKE ALL ON FUNCTION reset_account_authenticator(bytea,uuid,text,bytea,uuid,text,text,text,text,timestamptz)
    FROM PUBLIC,fp_identity_runtime;
GRANT EXECUTE ON FUNCTION reset_account_authenticator(bytea,uuid,text,bytea,uuid,text,text,text,text,timestamptz)
    TO fp_identity_runtime;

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
        OR (NOT invitation.bootstrap AND NOT invitation.recovery AND NOT invitation.reset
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
    IF (invitation.bootstrap AND EXISTS (SELECT 1 FROM identity_binding WHERE user_id=invitation.account_id))
        OR EXISTS (SELECT 1 FROM identity_binding WHERE user_id=invitation.account_id
            AND provider_id=selected_provider AND enabled) THEN RETURN NULL; END IF;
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
    IF invitation.organization_id IS NOT NULL THEN
        INSERT INTO membership_outbox (invitation,organization_id,account,inviter)
            VALUES (invitation.request_id,invitation.organization_id,invitation.account_id,invitation.administrator);
    END IF;
    INSERT INTO identity_operator_journal (id,action,actor,user_id,provider_id)
        VALUES (gen_random_uuid(),CASE WHEN invitation.recovery THEN 'accept-recovery-invitation'
                    WHEN invitation.reset THEN 'accept-reset-invitation' ELSE 'accept-invitation' END,
                invitation.account_id::text,invitation.account_id,selected_provider);
    RETURN invitation.subject;
END;
$$;

CREATE OR REPLACE FUNCTION identity_audit_from_journal() RETURNS trigger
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
    ELSIF NEW.action = 'issue-reset-invitation' THEN
        -- One administrator command: the reset request, the containment and both revocations.
        INSERT INTO identity_audit_outbox(id,action,actor,target,occurred_at) VALUES
            (gen_random_uuid(),'fp.identity.account.reset.request',actor,NEW.user_id,NEW.created_at),
            (gen_random_uuid(),'fp.identity.account.reset.contain',actor,NEW.user_id,NEW.created_at),
            (gen_random_uuid(),'fp.identity.account.sessions.revoke',actor,NEW.user_id,NEW.created_at),
            (gen_random_uuid(),'fp.identity.account.devices.revoke',actor,NEW.user_id,NEW.created_at);
    ELSIF NEW.action = 'accept-reset-invitation' THEN
        INSERT INTO identity_audit_outbox(id,action,actor,target,occurred_at)
            VALUES (gen_random_uuid(),'fp.identity.account.reset.complete',NEW.user_id::text,NEW.user_id,NEW.created_at);
    ELSIF NEW.action = 'issue-invitation' THEN
        INSERT INTO identity_audit_outbox(id,action,actor,target,occurred_at)
            VALUES (gen_random_uuid(),'fp.identity.account.invitation.issue',actor,NEW.user_id,NEW.created_at);
    END IF;
    RETURN NEW;
END;
$$;

-- Records a delivered membership outcome and its Audit event once, whichever replica delivered it.
CREATE FUNCTION record_membership_outcome(selected uuid, result text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    pending membership_outbox%ROWTYPE;
BEGIN
    IF result NOT IN ('admitted','denied') THEN RETURN false; END IF;
    UPDATE membership_outbox SET delivered_at=clock_timestamp(), outcome=result
        WHERE invitation=selected AND delivered_at IS NULL RETURNING * INTO pending;
    IF NOT FOUND THEN RETURN false; END IF;
    INSERT INTO identity_audit_outbox(id,action,actor,target)
        VALUES (gen_random_uuid(),'fp.identity.organization.membership.'||result,pending.inviter::text,pending.account);
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION record_membership_outcome(uuid,text) FROM PUBLIC,fp_identity_runtime;
GRANT EXECUTE ON FUNCTION record_membership_outcome(uuid,text) TO fp_identity_runtime;

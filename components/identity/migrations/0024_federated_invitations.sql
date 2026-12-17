-- PRD 0041: federated invitation acceptance. With an external identity provider selected for enrollment, an
-- invitation (bootstrap, ordinary, organization or recovery) is accepted by signing in at that provider: the OIDC
-- adapter delivers the verified issuer and subject, and this function binds them to the invited account in one
-- transaction and consumes the invitation. It never links by email, username or display name.
--
-- Rules, beyond those of accept_account_invitation:
--   * The invitation must be unused (bound_at IS NULL); reusing a consumed link is refused and changes nothing.
--   * The verified issuer and subject must not be bound to any other account. A recovery invitation may re-enable the
--     account's own binding to the same identity, which recovery disabled.
--   * Reset invitations belong to the native provider (fp_auth) and are refused here.
CREATE FUNCTION accept_federated_invitation(token bytea, selected_provider text, selected_issuer text,
    workload text, verified_subject text, deadline timestamptz)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    invitation account_invitation%ROWTYPE;
    existing identity_binding%ROWTYPE;
    rebind boolean;
BEGIN
    IF verified_subject IS NULL OR length(verified_subject) NOT BETWEEN 1 AND 255 THEN RETURN NULL; END IF;
    SELECT * INTO invitation FROM account_invitation WHERE token_digest=token;
    IF NOT FOUND OR invitation.provider_id<>selected_provider OR invitation.reset THEN RETURN NULL; END IF;
    IF invitation.bootstrap THEN PERFORM pg_advisory_xact_lock(27183914); END IF;
    -- Share the lock order used for issuance and the operator's account mutations.
    PERFORM 1 FROM canonical_user WHERE id=invitation.account_id AND enabled FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT * INTO invitation FROM account_invitation WHERE token_digest=token FOR UPDATE;
    IF invitation.revoked_at IS NOT NULL OR invitation.bound_at IS NOT NULL
        OR invitation.expires_at<=clock_timestamp() OR deadline<=clock_timestamp()
        OR (NOT invitation.bootstrap AND NOT invitation.recovery
            AND EXISTS (SELECT 1 FROM account_administrator WHERE account_id=invitation.account_id))
        OR NOT EXISTS (SELECT 1 FROM provider WHERE id=selected_provider AND issuer=selected_issuer
             AND asserting_workload=workload AND enabled AND revision=invitation.provider_revision)
        THEN RETURN NULL; END IF;
    IF (invitation.bootstrap AND EXISTS (SELECT 1 FROM identity_binding WHERE user_id=invitation.account_id))
        OR EXISTS (SELECT 1 FROM identity_binding WHERE user_id=invitation.account_id
            AND provider_id=selected_provider AND enabled) THEN RETURN NULL; END IF;
    SELECT * INTO existing FROM identity_binding WHERE issuer=selected_issuer AND subject=verified_subject FOR UPDATE;
    rebind := FOUND;
    IF rebind AND (existing.user_id<>invitation.account_id OR existing.provider_id<>selected_provider
        OR NOT invitation.recovery) THEN RETURN NULL; END IF;
    IF invitation.bootstrap THEN
        LOCK TABLE account_administrator IN SHARE ROW EXCLUSIVE MODE;
        IF EXISTS (SELECT FROM account_administrator) THEN RETURN NULL; END IF;
    END IF;
    IF rebind THEN
        UPDATE identity_binding SET enabled=true WHERE issuer=selected_issuer AND subject=verified_subject;
    ELSE
        INSERT INTO identity_binding (issuer,subject,provider_id,user_id)
            VALUES (selected_issuer,verified_subject,selected_provider,invitation.account_id);
    END IF;
    IF invitation.bootstrap THEN
        PERFORM set_account_administrator(invitation.account_id,true,true);
    END IF;
    UPDATE account_invitation SET bound_at=clock_timestamp() WHERE request_id=invitation.request_id;
    IF invitation.organization_id IS NOT NULL THEN
        INSERT INTO membership_outbox (invitation,organization_id,account,inviter)
            VALUES (invitation.request_id,invitation.organization_id,invitation.account_id,invitation.administrator);
    END IF;
    INSERT INTO identity_operator_journal (id,action,actor,user_id,provider_id)
        VALUES (gen_random_uuid(),CASE WHEN invitation.recovery THEN 'accept-recovery-invitation' ELSE 'accept-invitation' END,
                invitation.account_id::text,invitation.account_id,selected_provider);
    RETURN invitation.account_id;
END;
$$;
REVOKE ALL ON FUNCTION accept_federated_invitation(bytea,text,text,text,text,timestamptz) FROM PUBLIC,fp_identity_runtime;
GRANT EXECUTE ON FUNCTION accept_federated_invitation(bytea,text,text,text,text,timestamptz) TO fp_identity_runtime;

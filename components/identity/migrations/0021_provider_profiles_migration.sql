-- PRD 0019: the staged OIDC profile and its approved references are part of the provider registration, so an
-- activation proves the tested profile is the one an administrator reviewed. Browser binding migration moves an
-- account's sign-in from its current provider to a newly proven identity in one transaction.
ALTER TABLE provider ADD COLUMN profile uuid,
    ADD COLUMN endpoint_reference varchar(128), ADD COLUMN credential_reference varchar(128);
ALTER TABLE oidc_provider_admin_receipt ADD COLUMN endpoint_reference varchar(128),
    ADD COLUMN credential_reference varchar(128);

DROP FUNCTION administer_oidc_provider(bytea,text,text,text,text,uuid,text,uuid,bigint,timestamptz);

CREATE FUNCTION administer_oidc_provider(handle bytea, org text, provider_key text, provider_issuer text, asserting_key text,
    profile_id uuid, endpoint_ref text, credential_ref text, operation text, request uuid, expected bigint,
    deadline timestamptz) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    actor uuid;
    candidate provider%ROWTYPE;
    prior identity_operator_journal%ROWTYPE;
    outcome bigint;
BEGIN
    SELECT s.user_id INTO actor FROM current_platform_session s
        JOIN account_administrator a ON a.account_id=s.user_id WHERE s.digest=handle FOR SHARE OF a;
    IF actor IS NULL OR deadline<=clock_timestamp() THEN RETURN 'denied'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(request::text,0));
    PERFORM pg_advisory_xact_lock(hashtextextended(provider_key,2));
    IF deadline<=clock_timestamp() OR NOT EXISTS (SELECT FROM current_platform_session s
        WHERE s.digest=handle AND s.user_id=actor) THEN RETURN 'denied'; END IF;
    SELECT * INTO prior FROM identity_operator_journal WHERE id=request;
    IF FOUND THEN
        IF (prior.actor,prior.provider_id,prior.action,prior.request_revision)
            IS NOT DISTINCT FROM (actor::text,provider_key,operation,expected)
            AND EXISTS (SELECT FROM oidc_provider_admin_receipt r WHERE r.request_id=request
                AND (r.organization,r.issuer,r.workload,r.profile)=(org,provider_issuer,asserting_key,profile_id)
                AND (r.endpoint_reference,r.credential_reference) IS NOT DISTINCT FROM (endpoint_ref,credential_ref))
            THEN RETURN 'saved'; END IF;
        RETURN 'conflict';
    END IF;
    SELECT * INTO candidate FROM provider WHERE id=provider_key FOR UPDATE;
    IF operation='stage-oidc-provider' THEN
        IF NOT FOUND THEN
            IF expected<>0 THEN RETURN 'conflict'; END IF;
            INSERT INTO provider(id,issuer,asserting_workload,profile,endpoint_reference,credential_reference)
                VALUES(provider_key,provider_issuer,asserting_key,profile_id,endpoint_ref,credential_ref);
            outcome := 0;
        ELSE
            -- A disabled registration whose deployment profile changed is staged again under a new revision,
            -- which invalidates every earlier sign-in test.
            IF candidate.enabled OR candidate.revision<>expected
                OR (candidate.issuer,candidate.asserting_workload) IS DISTINCT FROM (provider_issuer,asserting_key)
                OR candidate.profile IS NOT DISTINCT FROM profile_id THEN RETURN 'conflict'; END IF;
            UPDATE provider SET profile=profile_id,endpoint_reference=endpoint_ref,credential_reference=credential_ref,
                revision=revision+1 WHERE id=provider_key RETURNING revision INTO outcome;
            DELETE FROM oidc_provider_test WHERE provider_id=provider_key;
        END IF;
    ELSIF operation='activate-oidc-provider' THEN
        IF NOT FOUND OR candidate.enabled OR candidate.revision<>expected
            OR (candidate.issuer,candidate.asserting_workload) IS DISTINCT FROM (provider_issuer,asserting_key)
            OR candidate.profile IS DISTINCT FROM profile_id
            OR NOT EXISTS (SELECT FROM oidc_provider_test t WHERE t.session_digest=handle AND t.provider_id=provider_key
                AND t.provider_revision=expected AND t.profile=profile_id AND t.expires_at>clock_timestamp()) THEN
            RETURN 'conflict';
        END IF;
        outcome := set_provider_enabled(provider_key,true);
        DELETE FROM oidc_provider_test WHERE provider_id=provider_key;
    ELSE RETURN 'denied';
    END IF;
    INSERT INTO identity_operator_journal(id,action,actor,provider_id,request_revision,result_revision)
        VALUES(request,operation,actor::text,provider_key,expected,outcome);
    INSERT INTO oidc_provider_admin_receipt(request_id,organization,issuer,workload,profile,endpoint_reference,credential_reference)
        VALUES(request,org,provider_issuer,asserting_key,profile_id,endpoint_ref,credential_ref);
    RETURN 'saved';
END;
$$;
REVOKE ALL ON FUNCTION administer_oidc_provider(bytea,text,text,text,text,uuid,text,text,text,uuid,bigint,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION administer_oidc_provider(bytea,text,text,text,text,uuid,text,text,text,uuid,bigint,timestamptz) TO fp_identity_runtime;

-- The session must be current on another provider; its binding is retired (revoking its sessions) only when the
-- proven destination identity is unclaimed. Actor, grants and journal history are untouched.
CREATE FUNCTION migrate_federated_identity(session_hash bytea, provider_key text, external_issuer text,
    external_subject text, workload_key text, proof_id text, deadline timestamptz)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    actor uuid;
    origin platform_session%ROWTYPE;
BEGIN
    SELECT user_id INTO actor FROM current_platform_session WHERE digest=session_hash AND provider_id<>provider_key;
    IF NOT FOUND THEN RETURN 'denied'; END IF;
    PERFORM FROM canonical_user WHERE id=actor AND enabled FOR UPDATE;
    IF NOT FOUND THEN RETURN 'denied'; END IF;
    SELECT * INTO origin FROM platform_session WHERE digest=session_hash FOR UPDATE;
    PERFORM FROM provider WHERE id=provider_key AND asserting_workload=workload_key
        AND issuer=external_issuer AND enabled FOR SHARE;
    IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM current_platform_session
        WHERE digest=session_hash AND user_id=actor AND provider_id<>provider_key)
        OR clock_timestamp()>=deadline THEN RETURN 'denied'; END IF;
    INSERT INTO consumed_proof (workload,jti,expires_at)
        VALUES (workload_key,proof_id,deadline) ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN RETURN 'denied'; END IF;
    IF NOT create_identity_binding(actor,provider_key,external_subject) THEN RETURN 'conflict'; END IF;
    IF NOT retire_identity_binding(actor,origin.provider_id,origin.subject) THEN
        RAISE EXCEPTION 'origin binding changed during migration';
    END IF;
    INSERT INTO identity_operator_journal(id,action,actor,user_id,provider_id) VALUES
        (gen_random_uuid(),'migrate-federated-identity',actor::text,actor,provider_key),
        (gen_random_uuid(),'retire-migrated-binding',actor::text,actor,origin.provider_id);
    RETURN 'migrated';
END;
$$;
REVOKE ALL ON FUNCTION migrate_federated_identity(bytea,text,text,text,text,text,timestamptz) FROM PUBLIC,fp_identity_runtime;
GRANT EXECUTE ON FUNCTION migrate_federated_identity(bytea,text,text,text,text,text,timestamptz) TO fp_identity_runtime;


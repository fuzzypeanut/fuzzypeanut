CREATE TABLE oidc_provider_test (
    session_digest bytea NOT NULL,
    provider_id text NOT NULL,
    provider_revision bigint NOT NULL,
    profile uuid NOT NULL,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY(session_digest, provider_id)
);
REVOKE ALL ON oidc_provider_test FROM PUBLIC,fp_identity_runtime;


CREATE TABLE oidc_provider_admin_receipt (
    request_id uuid PRIMARY KEY REFERENCES identity_operator_journal(id),
    organization text NOT NULL,
    issuer text NOT NULL,
    workload text NOT NULL,
    profile uuid NOT NULL
);
REVOKE ALL ON oidc_provider_admin_receipt FROM PUBLIC,fp_identity_runtime;

CREATE FUNCTION set_provider_enabled(provider_key text, active boolean) RETURNS bigint
LANGUAGE sql SET search_path=pg_catalog,public,pg_temp AS $$
    UPDATE provider SET enabled=active,revision=revision+CASE WHEN enabled=active THEN 0 ELSE 1 END
    WHERE id=provider_key RETURNING revision;
$$;
REVOKE ALL ON FUNCTION set_provider_enabled(text,boolean) FROM PUBLIC,fp_identity_runtime;

CREATE FUNCTION record_oidc_provider_test(handle bytea, provider_key text, provider_issuer text, asserting_key text,
    profile_id uuid, proof_id text, deadline timestamptz) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    expected bigint;
BEGIN
    IF deadline<=clock_timestamp() OR NOT EXISTS (SELECT FROM current_platform_session s
        JOIN account_administrator a ON a.account_id=s.user_id WHERE s.digest=handle) THEN RETURN false; END IF;
    SELECT revision INTO expected FROM provider p WHERE p.id=provider_key AND p.issuer=provider_issuer
        AND p.asserting_workload=asserting_key AND NOT p.enabled FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
    INSERT INTO consumed_proof(workload,jti,expires_at) VALUES(asserting_key,proof_id,deadline) ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN RETURN false; END IF;
    DELETE FROM oidc_provider_test WHERE expires_at<=clock_timestamp();
    INSERT INTO oidc_provider_test VALUES(handle,provider_key,expected,profile_id,clock_timestamp()+interval '10 minutes')
        ON CONFLICT (session_digest,provider_id) DO UPDATE SET provider_revision=excluded.provider_revision,
            profile=excluded.profile, expires_at=excluded.expires_at;
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION record_oidc_provider_test(bytea,text,text,text,uuid,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION record_oidc_provider_test(bytea,text,text,text,uuid,text,timestamptz) TO fp_identity_runtime;

CREATE FUNCTION administer_oidc_provider(handle bytea, org text, provider_key text, provider_issuer text, asserting_key text,
    profile_id uuid, operation text, request uuid, expected bigint, deadline timestamptz) RETURNS text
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
                AND (r.organization,r.issuer,r.workload,r.profile)=(org,provider_issuer,asserting_key,profile_id)) THEN RETURN 'saved'; END IF;
        RETURN 'conflict';
    END IF;
    SELECT * INTO candidate FROM provider WHERE id=provider_key FOR UPDATE;
    IF operation='stage-oidc-provider' THEN
        IF FOUND OR expected<>0 THEN RETURN 'conflict'; END IF;
        INSERT INTO provider(id,issuer,asserting_workload) VALUES(provider_key,provider_issuer,asserting_key);
        outcome := 0;
    ELSIF operation='activate-oidc-provider' THEN
        IF NOT FOUND OR candidate.enabled OR candidate.revision<>expected
            OR (candidate.issuer,candidate.asserting_workload) IS DISTINCT FROM (provider_issuer,asserting_key)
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
    INSERT INTO oidc_provider_admin_receipt VALUES(request,org,provider_issuer,asserting_key,profile_id);
    RETURN 'saved';
END;
$$;
REVOKE ALL ON FUNCTION administer_oidc_provider(bytea,text,text,text,text,uuid,text,uuid,bigint,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION administer_oidc_provider(bytea,text,text,text,text,uuid,text,uuid,bigint,timestamptz) TO fp_identity_runtime;

ALTER TABLE account_administrator ADD COLUMN operator_managed boolean NOT NULL DEFAULT true;
ALTER TABLE canonical_user ADD COLUMN administrator_revision bigint NOT NULL DEFAULT 1;

CREATE FUNCTION set_account_administrator(target uuid, assigned boolean, anchor boolean) RETURNS bigint
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    changed integer;
    revision bigint;
BEGIN
    IF assigned THEN
        INSERT INTO account_administrator(account_id,operator_managed) VALUES (target,anchor)
            ON CONFLICT (account_id) DO UPDATE SET operator_managed=true
            WHERE anchor AND NOT account_administrator.operator_managed;
    ELSE
        DELETE FROM account_administrator WHERE account_id=target AND (anchor OR NOT operator_managed);
    END IF;
    GET DIAGNOSTICS changed=ROW_COUNT;
    IF changed=1 THEN
        UPDATE canonical_user SET administrator_revision=administrator_revision+1 WHERE id=target
            RETURNING administrator_revision INTO revision;
    END IF;
    RETURN revision;
END;
$$;
REVOKE ALL ON FUNCTION set_account_administrator(uuid,boolean,boolean) FROM PUBLIC,fp_identity_runtime;

CREATE FUNCTION manage_account_administrator(session_digest bytea, target uuid, assigned boolean,
    request uuid, expected bigint, verified_subject text, verified_provider text, verified_issuer text,
    asserting_workload text, deadline timestamptz)
RETURNS TABLE (outcome text, revision bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    actor uuid;
    current_revision bigint;
    saved identity_operator_journal%ROWTYPE;
    command text := CASE WHEN assigned THEN 'grant-account-administrator' ELSE 'revoke-account-administrator' END;
BEGIN
    SELECT c.user_id INTO actor FROM current_platform_session c
        JOIN platform_session s USING (digest)
        JOIN provider p ON p.id=s.provider_id
        JOIN account_administrator a ON a.account_id=c.user_id
        WHERE c.digest=session_digest AND a.operator_managed AND s.subject=verified_subject
            AND s.provider_id=verified_provider AND s.issuer=verified_issuer AND p.asserting_workload=$9
        FOR SHARE OF a;
    IF actor IS NULL OR actor=target OR clock_timestamp()>=deadline
        OR EXISTS (SELECT 1 FROM account_administrator WHERE account_id=target AND operator_managed)
    THEN RETURN QUERY SELECT 'denied'::text,NULL::bigint; RETURN; END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended(request::text,0));
    SELECT administrator_revision INTO current_revision FROM canonical_user WHERE id=target FOR UPDATE;
    IF clock_timestamp()>=deadline OR NOT EXISTS (
        SELECT 1 FROM current_platform_session c WHERE c.digest=session_digest AND c.user_id=actor)
        OR EXISTS (SELECT 1 FROM account_administrator WHERE account_id=target AND operator_managed)
    THEN RETURN QUERY SELECT 'denied'::text,NULL::bigint; RETURN; END IF;
    SELECT * INTO saved FROM identity_operator_journal WHERE id=request;
    IF FOUND THEN
        IF (saved.actor,saved.user_id,saved.action,saved.request_revision)
            IS NOT DISTINCT FROM (actor::text,target,command,expected)
        THEN RETURN QUERY SELECT 'saved'::text,saved.result_revision;
        ELSE RETURN QUERY SELECT 'conflict'::text,NULL::bigint; END IF;
        RETURN;
    END IF;
    IF current_revision IS DISTINCT FROM expected OR (assigned AND NOT EXISTS (
        SELECT 1 FROM canonical_user u JOIN identity_binding b ON b.user_id=u.id
            JOIN provider p ON p.id=b.provider_id WHERE u.id=target AND u.enabled AND b.enabled AND p.enabled))
    THEN RETURN QUERY SELECT 'conflict'::text,NULL::bigint; RETURN; END IF;
    current_revision := set_account_administrator(target,assigned,false);
    IF current_revision IS NULL THEN RETURN QUERY SELECT 'conflict'::text,NULL::bigint; RETURN; END IF;
    INSERT INTO identity_operator_journal(id,action,actor,user_id,request_revision,result_revision)
        VALUES(request,command,actor::text,target,expected,current_revision);
    RETURN QUERY SELECT 'saved'::text,current_revision;
END;
$$;
REVOKE ALL ON FUNCTION manage_account_administrator(bytea,uuid,boolean,uuid,bigint,text,text,text,text,timestamptz)
    FROM PUBLIC,fp_identity_runtime;
GRANT EXECUTE ON FUNCTION manage_account_administrator(bytea,uuid,boolean,uuid,bigint,text,text,text,text,timestamptz)
    TO fp_identity_runtime;

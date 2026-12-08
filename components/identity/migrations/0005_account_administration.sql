CREATE TABLE account_administrator (
    account_id uuid PRIMARY KEY REFERENCES canonical_user(id)
);
REVOKE ALL ON account_administrator FROM PUBLIC, fp_identity_runtime;
GRANT SELECT ON account_administrator TO fp_identity_runtime;

ALTER TABLE identity_operator_journal ADD COLUMN request_revision bigint;
ALTER TABLE identity_operator_journal ADD COLUMN result_revision bigint;

CREATE VIEW current_platform_session WITH (security_invoker = true) AS
    SELECT s.digest,s.user_id,s.expires_at,s.provider_id,u.display_name
    FROM platform_session s
    JOIN identity_binding b USING (issuer,subject,user_id,provider_id)
    JOIN provider p ON p.id=s.provider_id
    JOIN canonical_user u ON u.id=s.user_id
    WHERE s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
      AND u.enabled AND b.enabled AND p.enabled AND p.revision=s.provider_revision
      AND u.session_generation=s.account_generation;
REVOKE ALL ON current_platform_session FROM PUBLIC,fp_identity_runtime;
GRANT SELECT ON current_platform_session TO fp_identity_runtime;

CREATE FUNCTION apply_account_status(target uuid, active boolean) RETURNS boolean
LANGUAGE sql SET search_path = pg_catalog, public, pg_temp AS $$
    WITH changed AS (
        UPDATE canonical_user u SET enabled=active,
            session_generation=session_generation+CASE WHEN enabled AND NOT active THEN 1 ELSE 0 END
        WHERE u.id=target AND (NOT active OR EXISTS (
            SELECT 1 FROM identity_binding b JOIN provider p ON p.id=b.provider_id
            WHERE b.user_id=u.id AND b.enabled AND p.enabled))
        RETURNING 1
    )
    SELECT EXISTS (SELECT 1 FROM changed);
$$;
REVOKE ALL ON FUNCTION apply_account_status(uuid, boolean) FROM PUBLIC, fp_identity_runtime;

CREATE FUNCTION administer_account(session_digest bytea, target uuid, active boolean,
    expected bigint, request uuid, expires timestamptz)
RETURNS TABLE (outcome text, revision bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    administrator uuid;
    saved identity_operator_journal%ROWTYPE;
    target_revision bigint;
    change_action text := CASE WHEN active THEN 'enable-user' ELSE 'disable-user' END;
BEGIN
    SELECT s.user_id INTO administrator FROM current_platform_session s
        JOIN account_administrator a ON a.account_id=s.user_id WHERE s.digest=session_digest FOR SHARE OF a;
    IF administrator IS NULL OR clock_timestamp() >= expires THEN
        RETURN QUERY SELECT 'denied'::text, NULL::bigint;
        RETURN;
    END IF;
    IF administrator=target OR EXISTS (SELECT 1 FROM account_administrator WHERE account_id=target) THEN
        RETURN QUERY SELECT 'protected'::text, NULL::bigint;
        RETURN;
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(request::text, 0));
    SELECT u.session_generation*2 + u.enabled::integer INTO target_revision
        FROM canonical_user u WHERE u.id=target FOR UPDATE;
    IF clock_timestamp() >= expires OR NOT EXISTS (
        SELECT 1 FROM current_platform_session s WHERE s.digest=session_digest AND s.user_id=administrator)
        OR EXISTS (SELECT 1 FROM account_administrator WHERE account_id=target) THEN
        RETURN QUERY SELECT 'denied'::text, NULL::bigint;
        RETURN;
    END IF;
    SELECT * INTO saved FROM identity_operator_journal WHERE id=request;
    IF FOUND THEN
        IF (saved.actor,saved.user_id,saved.action,saved.request_revision)
            IS NOT DISTINCT FROM (administrator::text,target,change_action,expected) THEN
            RETURN QUERY SELECT 'saved'::text, saved.result_revision;
        ELSE
            RETURN QUERY SELECT 'conflict'::text, NULL::bigint;
        END IF;
        RETURN;
    END IF;
    IF target_revision IS DISTINCT FROM expected OR (expected % 2 = 1) = active
        OR NOT apply_account_status(target,active) THEN
        RETURN QUERY SELECT 'conflict'::text, NULL::bigint;
        RETURN;
    END IF;
    SELECT u.session_generation*2 + u.enabled::integer INTO target_revision
        FROM canonical_user u WHERE u.id=target;
    INSERT INTO identity_operator_journal (id,action,actor,user_id,request_revision,result_revision)
        VALUES(request,change_action,administrator::text,target,expected,target_revision);
    RETURN QUERY SELECT 'saved'::text, target_revision;
END;
$$;
REVOKE ALL ON FUNCTION administer_account(bytea,uuid,boolean,bigint,uuid,timestamptz) FROM PUBLIC,fp_identity_runtime;
GRANT EXECUTE ON FUNCTION administer_account(bytea,uuid,boolean,bigint,uuid,timestamptz) TO fp_identity_runtime;

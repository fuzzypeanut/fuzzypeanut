CREATE TABLE account_creation_receipt (
    request_id uuid PRIMARY KEY REFERENCES identity_operator_journal(id),
    display_name_digest bytea NOT NULL
);
REVOKE ALL ON account_creation_receipt FROM PUBLIC,fp_identity_runtime;

CREATE FUNCTION create_canonical_account(account uuid, label text) RETURNS void
LANGUAGE sql SET search_path = pg_catalog, public, pg_temp AS $$
    INSERT INTO canonical_user (id,display_name) VALUES (account,label);
$$;
REVOKE ALL ON FUNCTION create_canonical_account(uuid,text) FROM PUBLIC,fp_identity_runtime;

CREATE FUNCTION provision_canonical_account(session_digest bytea, label text, request uuid, expires timestamptz)
RETURNS TABLE (outcome text, account_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    administrator uuid;
    saved identity_operator_journal%ROWTYPE;
    digest bytea := sha256(convert_to(label,'UTF8'));
    created uuid;
BEGIN
    SELECT s.user_id INTO administrator FROM current_platform_session s
        JOIN account_administrator a ON a.account_id=s.user_id WHERE s.digest=session_digest FOR SHARE OF a;
    IF administrator IS NULL OR clock_timestamp() >= expires THEN
        RETURN QUERY SELECT 'denied'::text,NULL::uuid;
        RETURN;
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(request::text,0));
    IF clock_timestamp() >= expires OR NOT EXISTS (
        SELECT 1 FROM current_platform_session s WHERE s.digest=session_digest AND s.user_id=administrator) THEN
        RETURN QUERY SELECT 'denied'::text,NULL::uuid;
        RETURN;
    END IF;
    SELECT * INTO saved FROM identity_operator_journal WHERE id=request;
    IF FOUND THEN
        IF saved.actor=administrator::text AND saved.action='create-user'
            AND EXISTS (SELECT 1 FROM account_creation_receipt WHERE request_id=request AND display_name_digest=digest) THEN
            RETURN QUERY SELECT 'saved'::text,saved.user_id;
        ELSE
            RETURN QUERY SELECT 'conflict'::text,NULL::uuid;
        END IF;
        RETURN;
    END IF;
    created := gen_random_uuid();
    PERFORM create_canonical_account(created,label);
    INSERT INTO identity_operator_journal (id,action,actor,user_id)
        VALUES (request,'create-user',administrator::text,created);
    INSERT INTO account_creation_receipt VALUES (request,digest);
    RETURN QUERY SELECT 'saved'::text,created;
END;
$$;
REVOKE ALL ON FUNCTION provision_canonical_account(bytea,text,uuid,timestamptz) FROM PUBLIC,fp_identity_runtime;
GRANT EXECUTE ON FUNCTION provision_canonical_account(bytea,text,uuid,timestamptz) TO fp_identity_runtime;

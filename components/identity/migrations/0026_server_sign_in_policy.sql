-- A server sign-in restriction can only narrow the enabled providers.
-- Empty means unset. Neither provider activation nor MFA is a setting here.
CREATE TABLE server_auth_policy (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    revision bigint NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991),
    providers text[] NOT NULL DEFAULT '{}' CHECK (cardinality(providers)<=128 AND array_position(providers,NULL) IS NULL),
    challenge uuid NOT NULL DEFAULT gen_random_uuid()
);
INSERT INTO server_auth_policy DEFAULT VALUES;
CREATE TABLE server_auth_receipt (
    request_id uuid PRIMARY KEY REFERENCES identity_operator_journal(id),
    authority text NOT NULL,
    providers text[] NOT NULL,
    confirmation text
);
REVOKE ALL ON server_auth_policy,server_auth_receipt FROM PUBLIC,fp_identity_runtime;
GRANT SELECT(singleton,revision,providers) ON server_auth_policy TO fp_identity_runtime;

-- All consumers, including session establishment, current admin sessions and
-- connected devices, use the same restriction. A missing policy fails closed.
CREATE VIEW sign_in_provider WITH (security_invoker=true) AS
    SELECT p.id,p.issuer,p.asserting_workload,p.revision
    FROM provider p CROSS JOIN server_auth_policy s
    WHERE p.enabled AND s.singleton AND (cardinality(s.providers)=0 OR p.id=ANY(s.providers));
REVOKE ALL ON sign_in_provider FROM PUBLIC,fp_identity_runtime;
GRANT SELECT ON sign_in_provider TO fp_identity_runtime;

CREATE OR REPLACE VIEW current_platform_session WITH (security_invoker=true) AS
    SELECT s.digest,s.user_id,s.expires_at,s.provider_id,u.display_name
    FROM platform_session s
    JOIN identity_binding b USING (issuer,subject,user_id,provider_id)
    JOIN sign_in_provider p ON p.id=s.provider_id
    JOIN canonical_user u ON u.id=s.user_id
    WHERE s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
      AND u.enabled AND b.enabled AND p.revision=s.provider_revision
      AND u.session_generation=s.account_generation;

-- Keep the existing organization CAS, current-provider check and replay journal.
-- Serialize lower-level edits with review and confirmation of server changes.
ALTER FUNCTION update_organization_auth_policy(bytea,text,boolean,text[],uuid,bigint,timestamptz)
    RENAME TO store_organization_auth_policy;
REVOKE ALL ON FUNCTION store_organization_auth_policy(bytea,text,boolean,text[],uuid,bigint,timestamptz)
    FROM PUBLIC,fp_identity_runtime;
CREATE FUNCTION update_organization_auth_policy(session_digest bytea, org text, restrict_to_list boolean,
    providers text[], request uuid, expected bigint, deadline timestamptz)
RETURNS TABLE (outcome text, revision bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    ceiling text[];
BEGIN
    SELECT s.providers INTO STRICT ceiling FROM server_auth_policy s WHERE s.singleton FOR SHARE;
    IF restrict_to_list AND cardinality(ceiling)>0 AND NOT providers <@ ceiling
        AND NOT EXISTS (SELECT FROM identity_operator_journal WHERE id=request) THEN
        IF deadline<=clock_timestamp() OR NOT EXISTS (SELECT FROM current_platform_session c
            JOIN account_administrator a ON a.account_id=c.user_id WHERE c.digest=session_digest) THEN
            RETURN QUERY SELECT 'denied'::text,NULL::bigint;
        ELSE
            RETURN QUERY SELECT 'limit'::text,NULL::bigint;
        END IF;
        RETURN;
    END IF;
    RETURN QUERY SELECT * FROM store_organization_auth_policy(session_digest,org,restrict_to_list,
        providers,request,expected,deadline);
END;
$$;
REVOKE ALL ON FUNCTION update_organization_auth_policy(bytea,text,boolean,text[],uuid,bigint,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION update_organization_auth_policy(bytea,text,boolean,text[],uuid,bigint,timestamptz)
    TO fp_identity_runtime;

CREATE FUNCTION update_server_auth_policy(session_digest bytea, authority text, selected text[], request uuid,
    expected bigint, confirmation text, deadline timestamptz) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    actor uuid;
    active_provider text;
    current_policy server_auth_policy%ROWTYPE;
    saved identity_operator_journal%ROWTYPE;
    impacted jsonb;
    blocked boolean;
    challenge text;
    denied constant jsonb := '{"code":"ACCESS_DENIED"}';
    conflict constant jsonb := '{"code":"AUTHENTICATION_POLICY_CONFLICT"}';
BEGIN
    SELECT * INTO STRICT current_policy FROM server_auth_policy WHERE singleton FOR UPDATE;
    PERFORM pg_advisory_xact_lock(hashtextextended(request::text,0));
    SELECT s.user_id,s.provider_id INTO actor,active_provider FROM current_platform_session s
        JOIN account_administrator a ON a.account_id=s.user_id
        WHERE s.digest=session_digest AND (NOT EXISTS (SELECT FROM organization_auth_policy
            WHERE organization_id=authority AND restricted)
            OR EXISTS (SELECT FROM organization_provider
                WHERE organization_id=authority AND provider_id=s.provider_id)) FOR SHARE OF a;
    IF actor IS NULL OR deadline IS NULL OR deadline<=clock_timestamp() THEN RETURN denied; END IF;
    SELECT * INTO saved FROM identity_operator_journal WHERE id=request;
    IF FOUND THEN
        IF (saved.actor,saved.action,saved.request_revision) IS NOT DISTINCT FROM
                (actor::text,'update-server-auth-policy'::text,expected)
            AND EXISTS (SELECT FROM server_auth_receipt r WHERE r.request_id=request
                AND (r.authority,r.providers,r.confirmation) IS NOT DISTINCT FROM ($2,$3,$6)) THEN
            RETURN jsonb_build_object('revision',saved.result_revision);
        END IF;
        RETURN conflict;
    END IF;
    IF current_policy.revision IS DISTINCT FROM expected OR selected IS NULL OR cardinality(selected)>128
        OR (cardinality(selected)>0 AND NOT (active_provider=ANY(selected))) THEN RETURN conflict; END IF;
    IF cardinality(selected)>0 THEN
        -- Refuse unknown, disabled or duplicate providers. Do not mutate the operator's list.
        PERFORM 1 FROM provider WHERE enabled ORDER BY id FOR SHARE;
        IF (SELECT count(*) FROM provider WHERE enabled AND id=ANY(selected))<>cardinality(selected)
            THEN RETURN conflict; END IF;
        -- Warn about newly overridden choices. Refuse a change that would leave
        -- a working restricted organization without a single usable provider.
        SELECT coalesce(jsonb_object_agg(org,rev),'{}'),bool_or(NOT remains)
        INTO impacted,blocked
        FROM (
            SELECT o.organization_id AS org,o.revision AS rev,bool_or(p.id=ANY(selected)) AS remains
            FROM organization_auth_policy o JOIN organization_provider a USING(organization_id)
            JOIN provider p ON p.id=a.provider_id AND p.enabled
            WHERE o.restricted GROUP BY o.organization_id,o.revision
            HAVING bool_or((cardinality(current_policy.providers)=0 OR p.id=ANY(current_policy.providers))
                AND NOT p.id=ANY(selected))
        ) affected;
        IF blocked THEN RETURN jsonb_build_object('code','SIGN_IN_LOCKOUT'); END IF;
        IF impacted<>'{}' THEN
            challenge := encode(sha256(convert_to(jsonb_build_array(current_policy.challenge,actor,authority,
                expected,selected,request,impacted)::text,'UTF8')),'hex');
            IF confirmation IS DISTINCT FROM challenge THEN
                RETURN jsonb_build_object('code','LIMIT_CONFIRMATION_REQUIRED','confirmation',challenge,
                    'organizations',(SELECT jsonb_agg(org ORDER BY org) FROM jsonb_object_keys(impacted) org));
            END IF;
        END IF;
    END IF;
    IF confirmation IS DISTINCT FROM challenge THEN RETURN conflict; END IF;
    IF deadline<=clock_timestamp() OR NOT EXISTS (SELECT FROM current_platform_session s
        WHERE s.digest=session_digest AND s.user_id=actor) THEN RETURN denied; END IF;
    UPDATE server_auth_policy SET providers=selected,revision=revision+1,challenge=gen_random_uuid() WHERE singleton;
    INSERT INTO identity_operator_journal(id,action,actor,request_revision,result_revision)
        VALUES(request,'update-server-auth-policy',actor::text,expected,expected+1);
    INSERT INTO server_auth_receipt VALUES(request,authority,selected,confirmation);
    RETURN jsonb_build_object('revision',expected+1);
END;
$$;
REVOKE ALL ON FUNCTION update_server_auth_policy(bytea,text,text[],uuid,bigint,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION update_server_auth_policy(bytea,text,text[],uuid,bigint,text,timestamptz)
    TO fp_identity_runtime;

ALTER TABLE organization_auth_policy ADD COLUMN restricted boolean NOT NULL DEFAULT true;
ALTER TABLE organization_auth_policy ADD COLUMN revision bigint NOT NULL DEFAULT 1;

CREATE TABLE organization_auth_policy_receipt (
    request_id uuid PRIMARY KEY REFERENCES identity_operator_journal(id),
    restricted boolean NOT NULL,
    providers text[] NOT NULL
);
REVOKE ALL ON organization_auth_policy_receipt FROM PUBLIC,fp_identity_runtime;

CREATE FUNCTION update_organization_auth_policy(session_digest bytea, org text, restrict_to_list boolean,
    providers text[], request uuid, expected bigint, deadline timestamptz)
RETURNS TABLE (outcome text, revision bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    actor uuid;
    active_provider text;
    current_revision bigint;
    saved identity_operator_journal%ROWTYPE;
BEGIN
    SELECT s.user_id,s.provider_id INTO actor,active_provider FROM current_platform_session s
        JOIN account_administrator a ON a.account_id=s.user_id
        WHERE s.digest=session_digest FOR SHARE OF a;
    IF actor IS NULL OR deadline<=clock_timestamp() THEN
        RETURN QUERY SELECT 'denied'::text,NULL::bigint;
        RETURN;
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(request::text,0));
    PERFORM pg_advisory_xact_lock(hashtextextended(org,1));
    IF deadline<=clock_timestamp() OR NOT EXISTS (
        SELECT 1 FROM current_platform_session s WHERE s.digest=session_digest AND s.user_id=actor) THEN
        RETURN QUERY SELECT 'denied'::text,NULL::bigint;
        RETURN;
    END IF;
    SELECT * INTO saved FROM identity_operator_journal WHERE id=request;
    IF FOUND THEN
        IF (saved.actor,saved.organization_id,saved.action,saved.request_revision)
            IS NOT DISTINCT FROM (actor::text,org,'update-organization-auth-policy'::text,expected)
            AND EXISTS (SELECT 1 FROM organization_auth_policy_receipt r
                WHERE r.request_id=request AND r.restricted=restrict_to_list AND r.providers=$4) THEN
            RETURN QUERY SELECT 'saved'::text,saved.result_revision;
        ELSE
            RETURN QUERY SELECT 'conflict'::text,NULL::bigint;
        END IF;
        RETURN;
    END IF;
    SELECT p.revision INTO current_revision FROM organization_auth_policy p WHERE organization_id=org FOR UPDATE;
    IF coalesce(current_revision,0)<>expected OR
        (restrict_to_list AND NOT (active_provider=ANY(providers))) OR
        EXISTS (SELECT 1 FROM unnest(providers) AS selected(id)
                WHERE NOT EXISTS (SELECT 1 FROM provider p WHERE p.id=selected.id AND p.enabled)) THEN
        RETURN QUERY SELECT 'conflict'::text,NULL::bigint;
        RETURN;
    END IF;
    INSERT INTO organization_auth_policy(organization_id,restricted) VALUES(org,restrict_to_list)
        ON CONFLICT (organization_id) DO UPDATE SET restricted=excluded.restricted,
            revision=organization_auth_policy.revision+1
        RETURNING organization_auth_policy.revision INTO current_revision;
    DELETE FROM organization_provider WHERE organization_id=org AND NOT (provider_id=ANY(providers));
    INSERT INTO organization_provider(organization_id,provider_id)
        SELECT org,unnest(providers) ON CONFLICT DO NOTHING;
    INSERT INTO identity_operator_journal(id,action,actor,organization_id,request_revision,result_revision)
        VALUES(request,'update-organization-auth-policy',actor::text,org,expected,current_revision);
    INSERT INTO organization_auth_policy_receipt VALUES(request,restrict_to_list,providers);
    RETURN QUERY SELECT 'saved'::text,current_revision;
END;
$$;
REVOKE ALL ON FUNCTION update_organization_auth_policy(bytea,text,boolean,text[],uuid,bigint,timestamptz)
    FROM PUBLIC,fp_identity_runtime;
GRANT EXECUTE ON FUNCTION update_organization_auth_policy(bytea,text,boolean,text[],uuid,bigint,timestamptz)
    TO fp_identity_runtime;

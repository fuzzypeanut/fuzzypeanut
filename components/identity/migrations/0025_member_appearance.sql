-- Scope new preferences to the account and organization. The empty organization
-- is a read-only upgrade snapshot. Older clients keep their separate account row.
CREATE TABLE member_appearance (
    account uuid NOT NULL REFERENCES canonical_user(id) ON DELETE CASCADE,
    organization_id varchar(128) NOT NULL,
    revision bigint NOT NULL CHECK (revision BETWEEN 0 AND 9007199254740991),
    preferences jsonb NOT NULL CHECK (jsonb_typeof(preferences) = 'object'),
    PRIMARY KEY (account, organization_id),
    CHECK ((revision = 0) = (organization_id = ''))
);
INSERT INTO member_appearance (account, organization_id, revision, preferences)
    SELECT account, '', 0, preferences FROM account_appearance;

CREATE TABLE member_appearance_receipt (
    account uuid NOT NULL REFERENCES canonical_user(id) ON DELETE CASCADE,
    organization_id varchar(128) NOT NULL CHECK (organization_id <> ''),
    request_id uuid NOT NULL,
    revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
    preferences_digest bytea NOT NULL CHECK (octet_length(preferences_digest) = 32),
    PRIMARY KEY (account, organization_id, request_id)
);
REVOKE ALL ON member_appearance, member_appearance_receipt FROM PUBLIC, fp_identity_runtime;
GRANT SELECT ON member_appearance TO fp_identity_runtime;

-- Returns the committed revision, zero on conflict, or NULL if access was denied.
CREATE FUNCTION write_member_appearance(handle_hash bytea, actor uuid, tenant text, expected bigint,
    request uuid, proposed jsonb, allow_overrides boolean, deadline bigint)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    prior member_appearance_receipt%ROWTYPE;
    current_revision bigint;
    saved jsonb;
    fingerprint bytea := sha256(convert_to(proposed::text, 'UTF8'));
BEGIN
    IF tenant IS NULL OR tenant !~ '^[a-zA-Z0-9._:-]{1,128}$' OR expected IS NULL
        OR expected NOT BETWEEN 0 AND 9007199254740990 OR request IS NULL OR deadline IS NULL THEN
        RETURN NULL;
    END IF;
    -- Serialize the first write as well as later revisions. Recheck the session
    -- and its organization sign-in policy after waiting for any competing writer.
    PERFORM pg_advisory_xact_lock(hashtextextended(actor::text || '/' || tenant, 0));
    IF clock_timestamp() >= to_timestamp(deadline) OR NOT EXISTS (
        SELECT 1 FROM current_platform_session s WHERE s.digest=handle_hash AND s.user_id=actor
        AND (NOT EXISTS (SELECT 1 FROM organization_auth_policy WHERE organization_id=tenant AND restricted)
            OR EXISTS (SELECT 1 FROM organization_provider WHERE organization_id=tenant AND provider_id=s.provider_id))
    ) THEN RETURN NULL; END IF;
    SELECT * INTO prior FROM member_appearance_receipt
        WHERE account=actor AND organization_id=tenant AND request_id=request;
    IF FOUND THEN
        IF prior.revision=expected+1 AND prior.preferences_digest=fingerprint THEN RETURN prior.revision; END IF;
        RETURN 0;
    END IF;
    SELECT revision,preferences INTO current_revision,saved FROM member_appearance
        WHERE account=actor AND organization_id IN (tenant,'') ORDER BY revision DESC LIMIT 1;
    IF coalesce(current_revision,0) <> expected THEN RETURN 0; END IF;
    IF allow_overrides IS NOT TRUE AND (
        proposed->>'selected' IS DISTINCT FROM coalesce(saved->>'selected','default')
        OR proposed->>'font' IS DISTINCT FROM coalesce(saved->>'font','system')
        OR proposed->'custom' IS DISTINCT FROM coalesce(saved->'custom','null'::jsonb)
    ) THEN RETURN NULL; END IF;
    INSERT INTO member_appearance(account,organization_id,revision,preferences)
        VALUES(actor,tenant,expected+1,proposed)
        ON CONFLICT(account,organization_id) DO UPDATE
        SET revision=excluded.revision,preferences=excluded.preferences;
    INSERT INTO member_appearance_receipt(account,organization_id,request_id,revision,preferences_digest)
        VALUES(actor,tenant,request,expected+1,fingerprint);
    RETURN expected+1;
END;
$$;
REVOKE ALL ON FUNCTION write_member_appearance(bytea,uuid,text,bigint,uuid,jsonb,boolean,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION write_member_appearance(bytea,uuid,text,bigint,uuid,jsonb,boolean,bigint) TO fp_identity_runtime;

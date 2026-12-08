ALTER TABLE organization_policy ADD COLUMN appearance jsonb;

CREATE TABLE organization_appearance_receipt (
    organization_id varchar(128) NOT NULL,
    actor uuid NOT NULL,
    request_id uuid NOT NULL,
    appearance jsonb NOT NULL,
    expected_revision bigint NOT NULL,
    revision bigint NOT NULL,
    PRIMARY KEY (organization_id, actor, request_id)
);

CREATE FUNCTION update_organization_appearance(org text, who uuid, request uuid, branding jsonb,
    expected bigint, deadline bigint, checked bigint)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    current_revision bigint;
    recorded organization_appearance_receipt%ROWTYPE;
BEGIN
    IF jsonb_typeof(branding) IS DISTINCT FROM 'object'
       OR clock_timestamp() >= to_timestamp(deadline) THEN RETURN NULL; END IF;
    SELECT revision INTO current_revision FROM organization_policy WHERE organization_id = org FOR UPDATE;
    IF NOT FOUND OR current_revision <> checked OR clock_timestamp() >= to_timestamp(deadline)
        THEN RETURN NULL; END IF;
    SELECT * INTO recorded FROM organization_appearance_receipt
        WHERE organization_id = org AND actor = who AND request_id = request;
    IF FOUND THEN
        IF recorded.appearance = branding AND recorded.expected_revision = expected THEN
            RETURN recorded.revision;
        END IF;
        RETURN NULL;
    END IF;
    IF current_revision <> expected THEN RETURN NULL; END IF;
    UPDATE organization_policy SET appearance = branding, revision = revision + 1
        WHERE organization_id = org RETURNING revision INTO current_revision;
    INSERT INTO policy_operator_journal(organization_id, revision, actor)
        VALUES (org, current_revision, who::text);
    INSERT INTO organization_appearance_receipt VALUES (org, who, request, branding, expected, current_revision);
    RETURN current_revision;
END;
$$;
REVOKE ALL ON organization_appearance_receipt FROM PUBLIC, fp_authorization_runtime;
REVOKE ALL ON FUNCTION update_organization_appearance(text,uuid,uuid,jsonb,bigint,bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION update_organization_appearance(text,uuid,uuid,jsonb,bigint,bigint,bigint) TO fp_authorization_runtime;

ALTER TABLE organization_policy ADD COLUMN display_name varchar(120);

CREATE TABLE organization_profile_receipt (
    organization_id varchar(128) NOT NULL,
    actor uuid NOT NULL,
    request_id uuid NOT NULL,
    display_name varchar(120) NOT NULL,
    expected_revision bigint NOT NULL,
    revision bigint NOT NULL,
    PRIMARY KEY (organization_id, actor, request_id)
);

CREATE FUNCTION update_organization_profile(org text, who uuid, request uuid, label text,
    expected bigint, deadline bigint, checked bigint)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    current_revision bigint;
    recorded organization_profile_receipt%ROWTYPE;
BEGIN
    IF length(label) NOT BETWEEN 1 AND 120 OR label <> btrim(label) OR label ~ '[[:cntrl:]]'
       OR clock_timestamp() >= to_timestamp(deadline) THEN RETURN NULL; END IF;
    SELECT revision INTO current_revision FROM organization_policy WHERE organization_id = org FOR UPDATE;
    IF NOT FOUND OR current_revision <> checked OR clock_timestamp() >= to_timestamp(deadline)
        THEN RETURN NULL; END IF;
    SELECT * INTO recorded FROM organization_profile_receipt
        WHERE organization_id = org AND actor = who AND request_id = request;
    IF FOUND THEN
        IF recorded.display_name = label AND recorded.expected_revision = expected THEN
            RETURN recorded.revision;
        END IF;
        RETURN NULL;
    END IF;
    IF current_revision <> expected THEN RETURN NULL; END IF;
    UPDATE organization_policy SET display_name = label, revision = revision + 1
        WHERE organization_id = org RETURNING revision INTO current_revision;
    INSERT INTO policy_operator_journal(organization_id, revision, actor)
        VALUES (org, current_revision, who::text);
    INSERT INTO organization_profile_receipt VALUES (org, who, request, label, expected, current_revision);
    RETURN current_revision;
END;
$$;
REVOKE ALL ON organization_profile_receipt FROM PUBLIC, fp_authorization_runtime;
REVOKE ALL ON FUNCTION update_organization_profile(text,uuid,uuid,text,bigint,bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION update_organization_profile(text,uuid,uuid,text,bigint,bigint,bigint) TO fp_authorization_runtime;

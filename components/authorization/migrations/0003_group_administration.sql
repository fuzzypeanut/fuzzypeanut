CREATE TABLE group_create_receipt (
    organization_id varchar(128) NOT NULL,
    actor uuid NOT NULL,
    request_id uuid NOT NULL,
    group_id varchar(64) NOT NULL,
    expected_revision bigint NOT NULL,
    revision bigint NOT NULL,
    PRIMARY KEY (organization_id, actor, request_id)
);

CREATE FUNCTION create_empty_group(org text, who uuid, request uuid, group_name text,
                                  expected bigint, deadline bigint, checked bigint)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    current_revision bigint;
    recorded group_create_receipt%ROWTYPE;
BEGIN
    IF group_name !~ '^[a-z0-9][a-z0-9-]{0,63}$' OR
       clock_timestamp() >= to_timestamp(deadline) THEN RETURN NULL; END IF;
    SELECT revision INTO current_revision FROM organization_policy WHERE organization_id = org FOR UPDATE;
    IF NOT FOUND OR current_revision <> checked OR clock_timestamp() >= to_timestamp(deadline) THEN RETURN NULL; END IF;
    SELECT * INTO recorded FROM group_create_receipt
        WHERE organization_id = org AND actor = who AND request_id = request;
    IF FOUND THEN
        IF recorded.group_id = group_name AND recorded.expected_revision = expected THEN
            RETURN recorded.revision;
        END IF;
        RETURN NULL;
    END IF;
    IF current_revision <> expected THEN RETURN NULL; END IF;
    UPDATE organization_policy
    SET revision = revision + 1,
        snapshot = jsonb_set(snapshot, ARRAY['groups', group_name], '{"allow":[],"deny":[]}')
    WHERE organization_id = org
      AND jsonb_typeof(snapshot->'groups') = 'object'
      AND NOT (snapshot->'groups' ? group_name)
      AND (SELECT count(*) FROM jsonb_object_keys(snapshot->'groups')) < 500
    RETURNING revision INTO current_revision;
    IF NOT FOUND THEN RETURN NULL; END IF;
    INSERT INTO policy_operator_journal(organization_id, revision, actor)
        VALUES (org, current_revision, who::text);
    INSERT INTO group_create_receipt VALUES (org, who, request, group_name, expected, current_revision);
    RETURN current_revision;
END;
$$;
REVOKE ALL ON group_create_receipt FROM PUBLIC, fp_authorization_runtime;
REVOKE ALL ON FUNCTION create_empty_group(text,uuid,uuid,text,bigint,bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION create_empty_group(text,uuid,uuid,text,bigint,bigint,bigint) TO fp_authorization_runtime;

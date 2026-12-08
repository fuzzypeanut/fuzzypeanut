CREATE TABLE member_addition_receipt (LIKE member_removal_receipt INCLUDING ALL);

CREATE FUNCTION add_neutral_member(org text, who uuid, request uuid, target uuid,
    expected bigint, deadline bigint, checked bigint)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    current_revision bigint;
    policy jsonb;
    recorded member_addition_receipt%ROWTYPE;
BEGIN
    IF who = target OR clock_timestamp() >= to_timestamp(deadline) THEN RETURN NULL; END IF;
    SELECT revision, snapshot INTO current_revision, policy
        FROM organization_policy WHERE organization_id = org FOR UPDATE;
    IF NOT FOUND OR current_revision <> checked OR clock_timestamp() >= to_timestamp(deadline)
        THEN RETURN NULL; END IF;
    SELECT * INTO recorded FROM member_addition_receipt
        WHERE organization_id = org AND actor = who AND request_id = request;
    IF FOUND THEN
        IF recorded.member = target AND recorded.expected_revision = expected
            THEN RETURN recorded.revision; END IF;
        RETURN NULL;
    END IF;
    IF current_revision <> expected OR (policy->'members') ? target::text OR
        (SELECT count(*) FROM jsonb_object_keys(policy->'members')) >= 5000
        THEN RETURN NULL; END IF;
    UPDATE organization_policy
        SET snapshot = jsonb_set(policy, ARRAY['members',target::text], '{"scopes":{},"groupIds":[]}'),
            revision = revision + 1
        WHERE organization_id = org RETURNING revision INTO current_revision;
    INSERT INTO policy_operator_journal(organization_id, revision, actor)
        VALUES (org, current_revision, who::text);
    INSERT INTO member_addition_receipt VALUES (org, who, request, target, expected, current_revision);
    RETURN current_revision;
END;
$$;
REVOKE ALL ON member_addition_receipt FROM PUBLIC, fp_authorization_runtime;
REVOKE ALL ON FUNCTION add_neutral_member(text,uuid,uuid,uuid,bigint,bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION add_neutral_member(text,uuid,uuid,uuid,bigint,bigint,bigint) TO fp_authorization_runtime;

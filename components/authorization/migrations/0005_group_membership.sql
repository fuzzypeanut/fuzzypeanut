CREATE TABLE group_membership_receipt (
    organization_id varchar(128) NOT NULL,
    actor uuid NOT NULL,
    request_id uuid NOT NULL,
    group_id varchar(64) NOT NULL,
    member uuid NOT NULL,
    assigned boolean NOT NULL,
    expected_revision bigint NOT NULL,
    revision bigint NOT NULL,
    PRIMARY KEY (organization_id, actor, request_id)
);

CREATE FUNCTION set_neutral_group_membership(org text, who uuid, request uuid, group_name text,
    target uuid, assign boolean, expected bigint, deadline bigint, checked bigint)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    current_revision bigint;
    policy jsonb;
    membership jsonb;
    scope jsonb;
    member_path text[] := ARRAY['members', target::text];
    recorded group_membership_receipt%ROWTYPE;
BEGIN
    IF group_name !~ '^[a-z0-9][a-z0-9-]{0,63}$' OR
       clock_timestamp() >= to_timestamp(deadline) THEN RETURN NULL; END IF;
    SELECT revision, snapshot INTO current_revision, policy
        FROM organization_policy WHERE organization_id = org FOR UPDATE;
    IF NOT FOUND OR current_revision <> checked OR clock_timestamp() >= to_timestamp(deadline)
        THEN RETURN NULL; END IF;
    SELECT * INTO recorded FROM group_membership_receipt
        WHERE organization_id = org AND actor = who AND request_id = request;
    IF FOUND THEN
        IF recorded.group_id = group_name AND recorded.member = target AND recorded.assigned = assign
            AND recorded.expected_revision = expected THEN RETURN recorded.revision; END IF;
        RETURN NULL;
    END IF;
    IF current_revision <> expected OR NOT ((policy->'members') ? target::text) THEN RETURN NULL; END IF;
    scope := policy #> ARRAY['groups', group_name];
    IF scope IS NULL OR coalesce(scope->'allow', '[]') <> '[]' OR coalesce(scope->'deny', '[]') <> '[]'
        THEN RETURN NULL; END IF;
    membership := coalesce(policy #> (member_path || ARRAY['groupIds']), '[]');
    IF (membership ? group_name) = assign THEN RETURN NULL; END IF;
    IF assign THEN
        IF jsonb_array_length(membership) >= 128 THEN RETURN NULL; END IF;
        membership := membership || jsonb_build_array(group_name);
    ELSE
        membership := membership - group_name;
    END IF;
    UPDATE organization_policy
    SET revision = revision + 1, snapshot = jsonb_set(policy, member_path || ARRAY['groupIds'], membership)
    WHERE organization_id = org RETURNING revision INTO current_revision;
    INSERT INTO policy_operator_journal(organization_id, revision, actor)
        VALUES (org, current_revision, who::text);
    INSERT INTO group_membership_receipt VALUES
        (org, who, request, group_name, target, assign, expected, current_revision);
    RETURN current_revision;
END;
$$;
REVOKE ALL ON group_membership_receipt FROM PUBLIC, fp_authorization_runtime;
REVOKE ALL ON FUNCTION set_neutral_group_membership(text,uuid,uuid,text,uuid,boolean,bigint,bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION set_neutral_group_membership(text,uuid,uuid,text,uuid,boolean,bigint,bigint,bigint) TO fp_authorization_runtime;

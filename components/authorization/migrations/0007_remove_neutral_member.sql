CREATE TABLE member_removal_receipt (
    organization_id varchar(128) NOT NULL,
    actor uuid NOT NULL,
    request_id uuid NOT NULL,
    member uuid NOT NULL,
    expected_revision bigint NOT NULL,
    revision bigint NOT NULL,
    PRIMARY KEY (organization_id, actor, request_id)
);

CREATE FUNCTION remove_neutral_member(org text, who uuid, request uuid, target uuid,
    expected bigint, deadline bigint, checked bigint)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    current_revision bigint;
    policy jsonb;
    entry jsonb;
    recorded member_removal_receipt%ROWTYPE;
BEGIN
    IF who = target OR clock_timestamp() >= to_timestamp(deadline) THEN RETURN NULL; END IF;
    SELECT revision, snapshot INTO current_revision, policy
        FROM organization_policy WHERE organization_id = org FOR UPDATE;
    IF NOT FOUND OR current_revision <> checked OR clock_timestamp() >= to_timestamp(deadline)
        THEN RETURN NULL; END IF;
    SELECT * INTO recorded FROM member_removal_receipt
        WHERE organization_id = org AND actor = who AND request_id = request;
    IF FOUND THEN
        IF recorded.member = target AND recorded.expected_revision = expected
            THEN RETURN recorded.revision; END IF;
        RETURN NULL;
    END IF;
    IF current_revision <> expected THEN RETURN NULL; END IF;
    entry := policy #> ARRAY['members', target::text];
    IF entry IS NULL OR coalesce(entry->'groupIds', '[]') <> '[]'
       OR coalesce(entry->'scopes'->'allow', '[]') <> '[]'
       OR coalesce(entry->'scopes'->'deny', '[]') <> '[]'
       OR EXISTS (SELECT FROM jsonb_array_elements(policy->'entitlements') AS item
                  WHERE item->>'actorId' = target::text)
        THEN RETURN NULL; END IF;
    UPDATE organization_policy
        SET snapshot = policy #- ARRAY['members', target::text], revision = revision + 1
        WHERE organization_id = org RETURNING revision INTO current_revision;
    INSERT INTO policy_operator_journal(organization_id, revision, actor)
        VALUES (org, current_revision, who::text);
    INSERT INTO member_removal_receipt VALUES (org, who, request, target, expected, current_revision);
    RETURN current_revision;
END;
$$;
REVOKE ALL ON member_removal_receipt FROM PUBLIC, fp_authorization_runtime;
REVOKE ALL ON FUNCTION remove_neutral_member(text,uuid,uuid,uuid,bigint,bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION remove_neutral_member(text,uuid,uuid,uuid,bigint,bigint,bigint) TO fp_authorization_runtime;

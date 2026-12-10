-- Group-bound entitlements name a group; removing that group would leave the policy invalid.
CREATE OR REPLACE FUNCTION remove_empty_group(org text, who uuid, request uuid, group_name text,
                                  expected bigint, deadline bigint, checked bigint)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    current_revision bigint;
    recorded group_remove_receipt%ROWTYPE;
BEGIN
    IF group_name !~ '^[a-z0-9][a-z0-9-]{0,63}$' OR
       clock_timestamp() >= to_timestamp(deadline) THEN RETURN NULL; END IF;
    SELECT revision INTO current_revision FROM organization_policy WHERE organization_id = org FOR UPDATE;
    IF NOT FOUND OR current_revision <> checked OR clock_timestamp() >= to_timestamp(deadline)
        THEN RETURN NULL; END IF;
    SELECT * INTO recorded FROM group_remove_receipt
        WHERE organization_id = org AND actor = who AND request_id = request;
    IF FOUND THEN
        IF recorded.group_id = group_name AND recorded.expected_revision = expected THEN
            RETURN recorded.revision;
        END IF;
        RETURN NULL;
    END IF;
    IF current_revision <> expected THEN RETURN NULL; END IF;
    UPDATE organization_policy
    SET revision = revision + 1, snapshot = snapshot #- ARRAY['groups', group_name]
    WHERE organization_id = org
      AND jsonb_typeof(snapshot #> ARRAY['groups', group_name]) = 'object'
      AND coalesce(snapshot #> ARRAY['groups', group_name, 'allow'], '[]') = '[]'
      AND coalesce(snapshot #> ARRAY['groups', group_name, 'deny'], '[]') = '[]'
      AND NOT EXISTS (
          SELECT FROM jsonb_each(snapshot->'members') AS member
          WHERE member.value->'groupIds' ? group_name
      )
      AND NOT EXISTS (
          SELECT FROM jsonb_array_elements(snapshot->'entitlements') AS rule
          WHERE rule->>'groupId' = group_name
      )
    RETURNING revision INTO current_revision;
    IF NOT FOUND THEN RETURN NULL; END IF;
    INSERT INTO policy_operator_journal(organization_id, revision, actor)
        VALUES (org, current_revision, who::text);
    INSERT INTO group_remove_receipt VALUES (org, who, request, group_name, expected, current_revision);
    RETURN current_revision;
END;
$$;
REVOKE ALL ON FUNCTION remove_empty_group(text,uuid,uuid,text,bigint,bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION remove_empty_group(text,uuid,uuid,text,bigint,bigint,bigint) TO fp_authorization_runtime;

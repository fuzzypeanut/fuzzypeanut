-- PRD 0018: rules of an assigned application role can be edited in place.
CREATE OR REPLACE FUNCTION change_application_access(org text, who uuid, request uuid, command jsonb,
    expected bigint, deadline bigint, checked bigint)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    current_revision bigint;
    current_policy jsonb;
    recorded access_change_receipt%ROWTYPE;
    member text := command->>'memberId';
    role_id text := command->>'groupId';
    assigned boolean := (command->>'assigned')::boolean;
    current_rules jsonb;
    rule jsonb;
    effect text := command->>'effect';
    permission text := command->>'action';
BEGIN
    SELECT revision,snapshot INTO current_revision,current_policy FROM organization_policy
        WHERE organization_id=org FOR UPDATE;
    IF NOT FOUND OR current_revision<>checked OR clock_timestamp()>=to_timestamp(deadline) THEN RETURN NULL; END IF;
    SELECT * INTO recorded FROM access_change_receipt
        WHERE organization_id=org AND actor=who AND request_id=request;
    IF FOUND THEN
        IF recorded.command=command AND recorded.expected_revision=expected THEN RETURN recorded.revision; END IF;
        RETURN NULL;
    END IF;
    IF current_revision<>expected OR assigned IS NULL THEN RETURN NULL; END IF;
    IF command->>'kind'<>'rule' AND (member IS NULL OR member=who::text OR NOT (current_policy->'members' ? member))
        THEN RETURN NULL; END IF;

    IF command->>'kind' IN ('role','rule') THEN
        IF NOT (current_policy->'groups' ? role_id) THEN RETURN NULL; END IF;
        IF EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(
                coalesce(current_policy#>ARRAY['groups',role_id,'allow'],'[]'::jsonb) ||
                coalesce(current_policy#>ARRAY['groups',role_id,'deny'],'[]'::jsonb)
            ) AS rules(action) WHERE action LIKE 'platform.%'
        ) THEN RETURN NULL; END IF;
    END IF;

    IF command->>'kind'='rule' THEN
        -- Assigned roles are editable. The authority checks the actor's own grants and entitlement exposure
        -- before calling; the function keeps the structural rule that nobody edits a role they hold.
        IF effect NOT IN ('allow','deny') OR effect IS NULL OR permission IS NULL OR permission LIKE 'platform.%'
            OR coalesce(current_policy#>ARRAY['members',who::text,'groupIds'],'[]'::jsonb) ? role_id
            THEN RETURN NULL; END IF;
        current_rules := coalesce(current_policy#>ARRAY['groups',role_id,effect],'[]'::jsonb);
        IF (current_rules ? permission)=assigned THEN RETURN NULL; END IF;
        IF assigned THEN current_rules := current_rules || to_jsonb(permission);
        ELSE current_rules := current_rules - permission; END IF;
        current_policy := jsonb_set(current_policy,ARRAY['groups',role_id,effect],current_rules);
    ELSIF command->>'kind'='role' THEN
        current_rules := coalesce(current_policy#>ARRAY['members',member,'groupIds'],'[]'::jsonb);
        IF (current_rules ? role_id)=assigned THEN RETURN NULL; END IF;
        IF assigned THEN current_rules := current_rules || to_jsonb(role_id);
        ELSE current_rules := current_rules - role_id; END IF;
        current_policy := jsonb_set(current_policy,ARRAY['members',member,'groupIds'],current_rules);
    ELSIF command->>'kind'='grant' THEN
        IF command->>'action' LIKE 'platform.%' OR command#>>'{resource,organizationId}'<>org
            THEN RETURN NULL; END IF;
        rule := jsonb_build_object('actorId',member,'effect','allow','action',command->>'action',
                                  'resource',command->'resource');
        current_rules := current_policy->'entitlements';
        IF (current_rules @> jsonb_build_array(rule))=assigned THEN RETURN NULL; END IF;
        IF assigned THEN current_rules := current_rules || jsonb_build_array(rule);
        ELSE
            SELECT coalesce(jsonb_agg(item ORDER BY position),'[]'::jsonb) INTO current_rules
                FROM jsonb_array_elements(current_rules) WITH ORDINALITY AS items(item,position) WHERE item<>rule;
        END IF;
        current_policy := jsonb_set(current_policy,ARRAY['entitlements'],current_rules);
    ELSE RETURN NULL;
    END IF;
    UPDATE organization_policy SET snapshot=current_policy,revision=revision+1
        WHERE organization_id=org RETURNING revision INTO current_revision;
    INSERT INTO policy_operator_journal(organization_id,revision,actor) VALUES(org,current_revision,who::text);
    INSERT INTO access_change_receipt VALUES(org,who,request,command,expected,current_revision);
    RETURN current_revision;
END;
$$;
REVOKE ALL ON FUNCTION change_application_access(text,uuid,uuid,jsonb,bigint,bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION change_application_access(text,uuid,uuid,jsonb,bigint,bigint,bigint) TO fp_authorization_runtime;

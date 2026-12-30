-- PRD 0102 PP-01 and PP-02: give one permission of a plugin to a member or a group, or take it away. The service has
-- checked the administrator's own access and every reserved name before it calls.
-- Taking it away removes every allow rule through which this member or group holds the permission, and what is set aside
-- for them, so that no rollback returns it. The permissions that it replaced go with it.
CREATE FUNCTION change_permission_access(org text, who uuid, request uuid, command jsonb,
    expected bigint, deadline bigint, checked bigint)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    current_revision bigint;
    current_policy jsonb;
    updated jsonb;
    recorded access_change_receipt%ROWTYPE;
    holder text := coalesce(command->>'groupId',command->>'memberId');
    holder_key text := CASE WHEN command->>'groupId' IS NULL THEN 'actorId' ELSE 'groupId' END;
    rules text[] := CASE WHEN command->>'groupId' IS NULL THEN ARRAY['members',command->>'memberId','scopes','allow']
        ELSE ARRAY['groups',command->>'groupId','allow'] END;
    permission text := command->>'action';
    plugin text := command->>'owner';
    route text;
    rule jsonb;
    names text[];
    forgotten bigint := 0;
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
    IF current_revision<>expected OR command->>'kind'<>'access' OR holder IS NULL OR plugin IS NULL
        OR (command->>'groupId' IS NULL)=(command->>'memberId' IS NULL) OR holder=who::text
        OR permission IS NULL OR permission LIKE 'platform.%' OR left(permission,length(plugin)+1)<>plugin||'.'
        OR NOT (current_policy->rules[1] ? holder) THEN RETURN NULL; END IF;
    updated := current_policy;
    IF (command->>'assigned')::boolean THEN
        IF NOT coalesce(updated#>'{organization,allow}','[]') ? permission THEN RETURN NULL; END IF;
        -- A group's exact rule is enough. A member's needs the permission in the member's own scope as well.
        IF holder_key='actorId' AND NOT coalesce(updated#>rules,'[]') ? permission THEN
            updated := jsonb_set(updated,rules,coalesce(updated#>rules,'[]')||to_jsonb(permission));
        END IF;
        FOR route IN SELECT value FROM jsonb_array_elements_text(command->'routeIds') LOOP
            rule := jsonb_build_object(holder_key,holder,'effect','allow','action',permission,'resource',
                jsonb_build_object('organizationId',org,'owner',plugin,'type','platform.route','id',route,
                    'capabilityVersion','1.0.0'));
            IF NOT updated->'entitlements' @> jsonb_build_array(rule) THEN
                updated := jsonb_set(updated,'{entitlements}',(updated->'entitlements')||jsonb_build_array(rule));
            END IF;
        END LOOP;
        IF NOT policy_within_limits(updated,plugin) THEN RETURN NULL; END IF;
    ELSE
        WITH RECURSIVE earlier(name) AS (
            SELECT permission UNION SELECT r.from_action::text FROM permission_replacement r JOIN earlier e ON r.to_action=e.name
                WHERE r.organization_id=org AND r.plugin_id=plugin)
            SELECT array_agg(name) INTO names FROM earlier;
        IF updated#>rules ?| names THEN
            updated := jsonb_set(updated,rules,(updated#>rules)-names);
        END IF;
        DELETE FROM permission_set_aside s WHERE s.organization_id=org AND s.plugin_id=plugin AND s.action=ANY(names)
            AND (s.item->>'kind'=CASE holder_key WHEN 'groupId' THEN 'group' ELSE 'member' END AND s.item->>'id'=holder
                OR s.item#>>ARRAY['rule',holder_key]=holder);
        GET DIAGNOSTICS forgotten = ROW_COUNT;
        updated := jsonb_set(updated,'{entitlements}',coalesce((SELECT jsonb_agg(item ORDER BY position)
            FROM jsonb_array_elements(updated->'entitlements') WITH ORDINALITY AS items(item,position)
            WHERE NOT (item->>holder_key IS NOT DISTINCT FROM holder AND item->>'action'=ANY(names) AND item->>'effect'='allow'
                AND item#>>'{resource,owner}'=plugin)),'[]'));
    END IF;
    -- Nothing to give or take: the page showed an earlier state.
    IF updated=current_policy AND forgotten=0 THEN RETURN NULL; END IF;
    UPDATE organization_policy SET snapshot=updated,revision=revision+1
        WHERE organization_id=org RETURNING revision INTO current_revision;
    INSERT INTO policy_operator_journal(organization_id,revision,actor) VALUES(org,current_revision,who::text);
    INSERT INTO access_change_receipt VALUES(org,who,request,command,expected,current_revision);
    RETURN current_revision;
END;
$$;
REVOKE ALL ON FUNCTION change_permission_access(text,uuid,uuid,jsonb,bigint,bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION change_permission_access(text,uuid,uuid,jsonb,bigint,bigint,bigint) TO fp_authorization_runtime;

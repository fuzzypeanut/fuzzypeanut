-- PRD 0102 PP-01 and PP-02: how an administrator gives a permission of a plugin and takes it away.

-- The permission and every earlier one that it replaced. Without a plugin, of any plugin.
CREATE FUNCTION replaced_permissions(org text, plugin text, permission text) RETURNS text[]
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    WITH RECURSIVE earlier(name) AS (
        SELECT permission UNION SELECT r.from_action::text FROM permission_replacement r JOIN earlier e ON r.to_action=e.name
            WHERE r.organization_id=org AND (plugin IS NULL OR r.plugin_id=plugin))
    SELECT array_agg(name) FROM earlier
$$;

-- The permission and every later one that takes its place. They exist beside each other from the confirmation of a release
-- until it runs, and what an administrator takes away in between must not come back with it.
CREATE FUNCTION replacing_permissions(org text, plugin text, permission text) RETURNS text[]
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    WITH RECURSIVE later(name) AS (
        SELECT permission UNION SELECT r.to_action::text FROM permission_replacement r JOIN later l ON r.from_action=l.name
            WHERE r.organization_id=org AND (plugin IS NULL OR r.plugin_id=plugin))
    SELECT array_agg(name) FROM later
$$;

-- Whether an exact allow rule of this holder goes with the withdrawal of a permission, for one resource or (NULL) for all.
-- A permission that replaced it, or that it replaced, is for another route of the same plugin.
CREATE FUNCTION policy_rule_withdrawn(rule jsonb, holder_key text, holder text, permission text, names text[], resource jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT coalesce(rule->>holder_key=holder AND rule->>'effect'='allow' AND rule->>'action'=ANY(names)
        AND (resource IS NULL OR rule->'resource'=resource OR (rule->>'action'<>permission
            AND resource->>'type'='platform.route' AND rule#>>'{resource,type}'='platform.route'
            AND rule#>>'{resource,owner}'=resource->>'owner')),false)
$$;

-- Gives one permission of a plugin to a member or a group, or takes it away. The service has checked the administrator's
-- own access and every reserved name before it calls.
-- Taking it away removes every allow rule through which this member or group holds the permission, and what is set aside
-- for them, so that no rollback returns it. The permissions that it replaced, and those that replace it, go with it.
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
        names := replaced_permissions(org,plugin,permission)||replacing_permissions(org,plugin,permission);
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

-- As in 0013. Removing an allow rule of a role, or an exact grant of a member, also covers the permissions that the
-- withdrawn one replaced, those that replace it and what is set aside for a rollback, as above. A new refusal of a role
-- also covers those that replace the refused permission. Lifting it lifts only the named one.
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
    later text[] := replacing_permissions(org,NULL,command->>'action');
    names text[] := replaced_permissions(org,NULL,command->>'action')||later;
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
        IF assigned AND effect='deny' THEN
            current_rules := (current_rules-later)||to_jsonb(later);
            -- The service refuses a policy with more altogether.
            IF jsonb_array_length(current_rules)>1024 THEN RETURN NULL; END IF;
        ELSIF assigned THEN current_rules := current_rules || to_jsonb(permission);
        ELSIF effect='deny' THEN current_rules := current_rules - permission;
        ELSE
            current_rules := current_rules - names;
            DELETE FROM permission_set_aside s WHERE s.organization_id=org AND s.action=ANY(names)
                AND s.item=jsonb_build_object('kind','group','id',role_id);
        END IF;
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
                FROM jsonb_array_elements(current_rules) WITH ORDINALITY AS items(item,position)
                WHERE item<>rule AND NOT policy_rule_withdrawn(item,'actorId',member,permission,names,command->'resource');
            DELETE FROM permission_set_aside s WHERE s.organization_id=org AND s.action=ANY(names)
                AND s.item->>'kind'='entitlement'
                AND policy_rule_withdrawn(s.item->'rule','actorId',member,permission,names,command->'resource');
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
REVOKE ALL ON FUNCTION replaced_permissions(text,text,text),replacing_permissions(text,text,text),policy_rule_withdrawn(jsonb,text,text,text,text[],jsonb)
    FROM PUBLIC,fp_authorization_runtime;

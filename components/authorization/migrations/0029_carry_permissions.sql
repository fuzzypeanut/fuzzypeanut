-- PRD 0102: an update by the installer gives the holders of a permission the ones that replace it in the new release.

-- The form in which Audit can take an entry later: event_id is its ID there, and entries without one stay here. detail
-- has the action, its target and what changed.
ALTER TABLE policy_operator_journal ADD COLUMN event_id uuid UNIQUE, ADD COLUMN detail jsonb;

-- The policy after these replacements. NULL if one is not valid or there is no room. An administrator's answer covers
-- everybody who has the earlier permission or had it until a release withdrew it, on every route of the new one. The
-- automatic one covers only who has it now, and a rule for a route only on the new routes that this one served before.
CREATE FUNCTION policy_replace_permissions(org text, plugin text, updated jsonb, replacements jsonb, automatic boolean)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    replacement jsonb;
    old_action text;
    new_action text;
    target jsonb;
    items jsonb[];
    names text[];
BEGIN
    FOR replacement IN SELECT value FROM jsonb_array_elements(replacements) LOOP
        old_action := replacement->>'from';
        new_action := replacement->>'action';
        IF old_action IS NULL OR new_action IS NULL OR replacement->>'routeId' IS NULL OR old_action=new_action
            OR left(old_action,length(plugin)+1)<>plugin||'.' OR left(new_action,length(plugin)+1)<>plugin||'.'
            THEN RETURN NULL; END IF;
        target := jsonb_build_object('organizationId',org,'owner',plugin,'type','platform.route',
            'id',replacement->>'routeId','capabilityVersion','1.0.0');
        SELECT array_agg(new_action),array_agg(DISTINCT CASE WHEN held.item->>'kind'='entitlement'
                THEN jsonb_build_object('kind','entitlement','rule',(held.item->'rule')
                    ||jsonb_build_object('action',new_action)||CASE WHEN held.item#>>'{rule,resource,type}'='platform.route'
                        THEN jsonb_build_object('resource',target) ELSE '{}' END) ELSE held.item END)
            INTO names,items FROM (
                SELECT i.item FROM policy_permission_items(updated,plugin,ARRAY[old_action]) i
                    WHERE NOT automatic OR i.item#>>'{rule,resource,type}' IS DISTINCT FROM 'platform.route'
                        OR i.item#>>'{rule,resource,id}'=replacement->>'fromRouteId'
                UNION SELECT s.item FROM permission_set_aside s
                    -- Access that waits for an administrator's answer after an uninstallation gives nothing yet.
                    WHERE NOT automatic AND s.organization_id=org AND s.plugin_id=plugin AND s.action=old_action
                        AND s.reason='release') held;
        -- Refusals below are copied also when nobody has the old permission: a group may get the new one later.
        IF items IS NOT NULL THEN
            -- The installer names permissions in the installation's ceiling and admits none. The new one is not in that
            -- list, so it needs an admission of its own, which the service has checked.
            items := array_append(items,'{"kind":"admitted"}'::jsonb);
            -- One name for each item.
            names := array_fill(new_action,ARRAY[cardinality(items)]);
            updated := policy_with_permissions(updated,plugin,names,items);
        END IF;
        updated := policy_copy_refusals(updated,old_action,new_action);
        IF automatic THEN
            -- Like the rules above: one for a route only where this one served before.
            updated := jsonb_set(updated,'{entitlements}',(updated->'entitlements')||coalesce((SELECT jsonb_agg(rule) FROM (
                SELECT rule||jsonb_build_object('action',new_action)||CASE WHEN rule#>>'{resource,type}'='platform.route'
                        THEN jsonb_build_object('resource',target) ELSE '{}' END AS rule
                    FROM jsonb_array_elements(updated->'entitlements') rule
                    WHERE rule->>'action'=old_action AND rule->>'effect'='deny' AND rule#>>'{resource,owner}'=plugin
                        AND (rule#>>'{resource,type}'<>'platform.route' OR rule#>>'{resource,id}'=replacement->>'fromRouteId')
                EXCEPT SELECT rule FROM jsonb_array_elements(updated->'entitlements') rule) refused),'[]'));
        ELSE updated := policy_copy_exact_refusals(updated,plugin,old_action,new_action,ARRAY[target]);
        END IF;
    END LOOP;
    RETURN CASE WHEN policy_within_limits(updated,plugin) THEN updated END;
END;
$$;

-- As in 0025, with the calculation above.
CREATE OR REPLACE FUNCTION replace_permissions(org text, who uuid, request uuid, command jsonb,
    expected bigint, deadline bigint, checked bigint)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    current_revision bigint;
    current_policy jsonb;
    updated jsonb;
    recorded access_change_receipt%ROWTYPE;
    plugin text := command->>'plugin';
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
    IF current_revision<>expected OR command->>'kind'<>'replaceActions' OR plugin IS NULL OR plugin LIKE 'platform.%'
        OR jsonb_typeof(command->'replacements')<>'array'
        OR jsonb_array_length(command->'replacements') NOT BETWEEN 1 AND 64 THEN RETURN NULL; END IF;
    -- No access changes, and the replacement stays possible: only the pages stop proposing it.
    IF (command->>'decline')::boolean THEN
        UPDATE permission_set_aside s SET declined=true WHERE s.organization_id=org AND s.plugin_id=plugin
            AND s.reason='release' AND NOT s.declined
            AND s.action IN (SELECT r->>'from' FROM jsonb_array_elements(command->'replacements') r);
        IF NOT FOUND THEN RETURN NULL; END IF;
        INSERT INTO access_change_receipt VALUES(org,who,request,command,expected,current_revision);
        RETURN current_revision;
    END IF;
    updated := policy_replace_permissions(org,plugin,current_policy,command->'replacements',false);
    IF updated IS NULL THEN RETURN NULL; END IF;
    INSERT INTO permission_replacement
        SELECT DISTINCT org,plugin,r->>'from',r->>'action' FROM jsonb_array_elements(command->'replacements') r
        ON CONFLICT DO NOTHING;
    IF updated<>current_policy THEN
        UPDATE organization_policy SET snapshot=updated,revision=revision+1
            WHERE organization_id=org RETURNING revision INTO current_revision;
        INSERT INTO policy_operator_journal(organization_id,revision,actor) VALUES(org,current_revision,who::text);
    END IF;
    INSERT INTO access_change_receipt VALUES(org,who,request,command,expected,current_revision);
    RETURN current_revision;
END;
$$;

-- For the operator only. The caller has locked the policy and checked the replacements against it and the ceiling. NULL:
-- nothing was changed, and an administrator has to decide. A repetition gives nothing and adds no revision.
CREATE FUNCTION carry_permissions(org text, operator text, plugin text, replacements jsonb, release text)
RETURNS bigint LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    current_revision bigint;
    current_policy jsonb;
    updated jsonb;
BEGIN
    SELECT revision,snapshot INTO current_revision,current_policy FROM organization_policy
        WHERE organization_id=org FOR UPDATE;
    updated := policy_replace_permissions(org,plugin,current_policy,replacements,true);
    IF updated IS NULL THEN RETURN NULL; END IF;
    INSERT INTO permission_replacement
        SELECT DISTINCT org,plugin,r->>'from',r->>'action' FROM jsonb_array_elements(replacements) r
        ON CONFLICT DO NOTHING;
    IF updated<>current_policy THEN
        UPDATE organization_policy SET snapshot=updated,revision=revision+1
            WHERE organization_id=org RETURNING revision INTO current_revision;
        INSERT INTO policy_operator_journal(organization_id,revision,actor,event_id,detail)
            VALUES(org,current_revision,operator,gen_random_uuid(),jsonb_build_object('action','fp.permissions.replace',
                'target',plugin,'release',release,'replacements',replacements));
    END IF;
    RETURN current_revision;
END;
$$;

REVOKE ALL ON FUNCTION policy_replace_permissions(text,text,jsonb,jsonb,boolean),carry_permissions(text,text,text,jsonb,text)
    FROM PUBLIC,fp_authorization_runtime;

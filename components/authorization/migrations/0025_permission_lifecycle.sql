-- PRD 0102 PP-03: what happens to access when a plugin is uninstalled, purged, upgraded or rolled back.
-- The Registry reports each such event once or more often. The report only takes access away, with one exception: a
-- rollback returns what the upgrade that it undoes had set aside. Everything else returns only when an administrator
-- says so. Refusals (deny rules) stay in force until the plugin's data is purged.

-- Access that is out of force. It is not part of the policy, so no decision can read it.
CREATE TABLE permission_set_aside (
    organization_id varchar(128) NOT NULL,
    plugin_id varchar(128) NOT NULL,
    action varchar(128) NOT NULL,
    -- {"kind":"organization"}, {"kind":"admitted"}, {"kind":"member","id":...}, {"kind":"group","id":...} for an allow
    -- rule, or {"kind":"entitlement","rule":{...}} for an exact one.
    item jsonb NOT NULL,
    -- uninstalled: an administrator decides at the next installation. release: a release no longer defines it.
    reason varchar(16) NOT NULL CHECK (reason IN ('uninstalled','release')),
    -- An administrator decided not to give the permission that replaces this one. Nothing else depends on it.
    declined boolean NOT NULL DEFAULT false,
    set_aside_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (organization_id,plugin_id,action,item)
);

CREATE TABLE permission_event (
    event_id uuid PRIMARY KEY,
    organization_id varchar(128) NOT NULL,
    plugin_id varchar(128) NOT NULL,
    kind varchar(16) NOT NULL,
    -- Which installation of the plugin in the organization ended or runs, counted from 1.
    installation bigint NOT NULL CHECK (installation>0),
    signer varchar(128) NOT NULL,
    revision bigint,
    applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
-- Which permission took the place of which, once an administrator confirmed it. Whoever loses the new one by a withdrawal
-- also loses the old one, so that a rollback does not give it back.
CREATE TABLE permission_replacement (
    organization_id varchar(128) NOT NULL,
    plugin_id varchar(128) NOT NULL,
    from_action varchar(128) NOT NULL,
    to_action varchar(128) NOT NULL,
    PRIMARY KEY (organization_id,plugin_id,to_action,from_action)
);
REVOKE ALL ON permission_replacement,permission_set_aside,permission_event FROM PUBLIC,fp_authorization_runtime;
GRANT SELECT ON permission_replacement,permission_set_aside TO fp_authorization_runtime;

-- The service refuses a policy beyond these limits altogether (Policy::valid), so no change here may reach one.
CREATE FUNCTION policy_within_limits(policy jsonb, plugin text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT jsonb_array_length(coalesce(policy#>'{organization,allow}','[]'))<=1024
        AND jsonb_array_length(coalesce(policy#>'{organization,deny}','[]'))<=1024
        AND jsonb_array_length(coalesce(policy->'entitlements','[]'))<=20000
        AND (SELECT count(*) FROM jsonb_object_keys(coalesce(policy->'application_actions','{}')))<=256
        AND jsonb_array_length(coalesce(policy#>ARRAY['application_actions',plugin],'[]'))<=64
        AND NOT EXISTS (SELECT FROM jsonb_each(policy->'groups') g
            WHERE jsonb_array_length(coalesce(g.value->'allow','[]'))>1024 OR jsonb_array_length(coalesce(g.value->'deny','[]'))>1024)
        AND NOT EXISTS (SELECT FROM jsonb_each(policy->'members') m
            WHERE jsonb_array_length(coalesce(m.value#>'{scopes,allow}','[]'))>1024
               OR jsonb_array_length(coalesce(m.value#>'{scopes,deny}','[]'))>1024)
$$;

-- Those of the actions that no other plugin uses. A plugin ID may continue another one (org.example.notes and
-- org.example.notes.extra), so both can name the same permission. Rules that name no plugin then stay.
CREATE FUNCTION policy_sole_actions(policy jsonb, plugin text, actions text[])
RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT coalesce(array_agg(a),'{}') FROM unnest(actions) a WHERE NOT EXISTS (
        SELECT FROM jsonb_each(coalesce(policy->'application_actions','{}')) other WHERE other.key<>plugin AND other.value ? a)
      AND a NOT IN (SELECT rule->>'action' FROM jsonb_array_elements(policy->'entitlements') rule
        WHERE rule#>>'{resource,owner}'<>plugin)
$$;

-- Every place where the policy gives one of the actions of the plugin.
CREATE FUNCTION policy_permission_items(policy jsonb, plugin text, actions text[])
RETURNS TABLE (action text, item jsonb) LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT a, '{"kind":"organization"}'::jsonb FROM unnest(policy_sole_actions(policy,plugin,actions)) a WHERE policy#>'{organization,allow}' ? a
    UNION SELECT a, '{"kind":"admitted"}'::jsonb FROM unnest(actions) a
        WHERE policy#>ARRAY['application_actions',plugin] ? a
    UNION SELECT a, jsonb_build_object('kind','member','id',m.key) FROM jsonb_each(policy->'members') m,
        unnest(policy_sole_actions(policy,plugin,actions)) a
        WHERE m.value#>'{scopes,allow}' ? a
    UNION SELECT a, jsonb_build_object('kind','group','id',g.key) FROM jsonb_each(policy->'groups') g,
        unnest(policy_sole_actions(policy,plugin,actions)) a
        WHERE g.value->'allow' ? a
    UNION SELECT rule->>'action', jsonb_build_object('kind','entitlement','rule',rule)
        FROM jsonb_array_elements(policy->'entitlements') rule
        WHERE rule->>'action'=ANY(actions) AND rule->>'effect'='allow' AND rule#>>'{resource,owner}'=plugin
$$;

-- The policy without these actions of the plugin. With refusals, its deny rules for members and groups go as well.
CREATE FUNCTION policy_without_permissions(policy jsonb, plugin text, actions text[], refusals boolean)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    lists text[] := CASE WHEN refusals THEN ARRAY['allow','deny'] ELSE ARRAY['allow'] END;
    list text;
    remaining jsonb;
    sole text[] := policy_sole_actions(policy,plugin,actions);
BEGIN
    IF policy#>'{organization,allow}' ?| sole THEN
        policy := jsonb_set(policy,'{organization,allow}',(policy#>'{organization,allow}')-sole);
    END IF;
    IF policy#>ARRAY['application_actions',plugin] IS NOT NULL THEN
        remaining := (policy#>ARRAY['application_actions',plugin])-actions;
        policy := CASE WHEN remaining='[]' THEN policy#-ARRAY['application_actions',plugin]
            ELSE jsonb_set(policy,ARRAY['application_actions',plugin],remaining) END;
    END IF;
    FOREACH list IN ARRAY lists LOOP
        policy := jsonb_set(policy,'{members}',coalesce((SELECT jsonb_object_agg(m.key,
            CASE WHEN m.value#>ARRAY['scopes',list] ?| sole
                THEN jsonb_set(m.value,ARRAY['scopes',list],(m.value#>ARRAY['scopes',list])-sole) ELSE m.value END)
            FROM jsonb_each(policy->'members') m),'{}'));
        policy := jsonb_set(policy,'{groups}',coalesce((SELECT jsonb_object_agg(g.key,
            CASE WHEN g.value->list ?| sole
                THEN jsonb_set(g.value,ARRAY[list],(g.value->list)-sole) ELSE g.value END)
            FROM jsonb_each(policy->'groups') g),'{}'));
    END LOOP;
    RETURN jsonb_set(policy,'{entitlements}',coalesce((SELECT jsonb_agg(rule ORDER BY position)
        FROM jsonb_array_elements(policy->'entitlements') WITH ORDINALITY AS rules(rule,position)
        WHERE NOT (rule->>'action'=ANY(actions) AND rule#>>'{resource,owner}'=plugin
            AND (refusals OR rule->>'effect'='allow'))),'[]'));
END;
$$;

-- The policy with the items, for members and groups that still exist. Nothing is given twice.
CREATE FUNCTION policy_with_permissions(policy jsonb, plugin text, actions text[], items jsonb[])
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    added jsonb;
BEGIN
    SELECT coalesce(jsonb_agg(DISTINCT a),'[]') INTO added FROM unnest(actions,items) given(a,item)
        WHERE item->>'kind'='organization' AND NOT coalesce(policy#>'{organization,allow}','[]') ? a;
    policy := jsonb_set(policy,'{organization,allow}',coalesce(policy#>'{organization,allow}','[]')||added);
    SELECT coalesce(jsonb_agg(DISTINCT a),'[]') INTO added FROM unnest(actions,items) given(a,item)
        WHERE item->>'kind'='admitted' AND NOT coalesce(policy#>ARRAY['application_actions',plugin],'[]') ? a;
    IF added<>'[]' THEN
        policy := jsonb_set(policy,'{application_actions}',coalesce(policy->'application_actions','{}'));
        policy := jsonb_set(policy,ARRAY['application_actions',plugin],
            coalesce(policy#>ARRAY['application_actions',plugin],'[]')||added);
    END IF;
    policy := jsonb_set(policy,'{members}',(SELECT coalesce(jsonb_object_agg(m.key,
        CASE WHEN given.added IS NULL THEN m.value ELSE jsonb_set(m.value,'{scopes,allow}',
            coalesce(m.value#>'{scopes,allow}','[]')||(SELECT coalesce(jsonb_agg(a),'[]') FROM unnest(given.added) a
                WHERE NOT coalesce(m.value#>'{scopes,allow}','[]') ? a)) END),'{}')
        FROM jsonb_each(policy->'members') m LEFT JOIN (SELECT item->>'id' AS id,array_agg(DISTINCT a) AS added
            FROM unnest(actions,items) given(a,item) WHERE item->>'kind'='member' GROUP BY 1) given ON given.id=m.key));
    policy := jsonb_set(policy,'{groups}',(SELECT coalesce(jsonb_object_agg(g.key,
        CASE WHEN given.added IS NULL THEN g.value ELSE jsonb_set(g.value,'{allow}',
            coalesce(g.value->'allow','[]')||(SELECT coalesce(jsonb_agg(a),'[]') FROM unnest(given.added) a
                WHERE NOT coalesce(g.value->'allow','[]') ? a)) END),'{}')
        FROM jsonb_each(policy->'groups') g LEFT JOIN (SELECT item->>'id' AS id,array_agg(DISTINCT a) AS added
            FROM unnest(actions,items) given(a,item) WHERE item->>'kind'='group' GROUP BY 1) given ON given.id=g.key));
    SELECT coalesce(jsonb_agg(rule),'[]') INTO added FROM (
        SELECT item->'rule' AS rule FROM unnest(items) item WHERE item->>'kind'='entitlement'
            AND (policy->'members' ? (item#>>'{rule,actorId}') OR policy->'groups' ? (item#>>'{rule,groupId}'))
        EXCEPT SELECT rule FROM jsonb_array_elements(policy->'entitlements') rule) new_rules;
    RETURN jsonb_set(policy,'{entitlements}',(policy->'entitlements')||added);
END;
$$;

-- A member who left the organization, or a group that was removed, gets nothing back by returning under the same ID.
CREATE FUNCTION forget_set_aside_holders()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    DELETE FROM permission_set_aside s WHERE s.organization_id=NEW.organization_id AND (
        (s.item->>'kind'='member' AND NOT NEW.snapshot->'members' ? (s.item->>'id'))
        OR (s.item->>'kind'='group' AND NOT NEW.snapshot->'groups' ? (s.item->>'id'))
        OR (s.item#>>'{rule,actorId}' IS NOT NULL AND NOT NEW.snapshot->'members' ? (s.item#>>'{rule,actorId}'))
        OR (s.item#>>'{rule,groupId}' IS NOT NULL AND NOT NEW.snapshot->'groups' ? (s.item#>>'{rule,groupId}')));
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION forget_set_aside_holders() FROM PUBLIC;
CREATE TRIGGER forget_set_aside_holders AFTER UPDATE OF snapshot ON organization_policy
    FOR EACH ROW EXECUTE FUNCTION forget_set_aside_holders();

-- Whoever may not use the one permission may not use the other either: the organization, members and groups.
CREATE FUNCTION policy_copy_refusals(policy jsonb, from_action text, to_action text)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    IF policy#>'{organization,deny}' ? from_action AND NOT policy#>'{organization,deny}' ? to_action THEN
        policy := jsonb_set(policy,'{organization,deny}',(policy#>'{organization,deny}')||to_jsonb(to_action));
    END IF;
    policy := jsonb_set(policy,'{members}',(SELECT coalesce(jsonb_object_agg(m.key,
        CASE WHEN m.value#>'{scopes,deny}' ? from_action AND NOT m.value#>'{scopes,deny}' ? to_action
            THEN jsonb_set(m.value,'{scopes,deny}',(m.value#>'{scopes,deny}')||to_jsonb(to_action))
            ELSE m.value END),'{}') FROM jsonb_each(policy->'members') m));
    RETURN jsonb_set(policy,'{groups}',(SELECT coalesce(jsonb_object_agg(g.key,
        CASE WHEN g.value->'deny' ? from_action AND NOT g.value->'deny' ? to_action
            THEN jsonb_set(g.value,'{deny}',(g.value->'deny')||to_jsonb(to_action))
            ELSE g.value END),'{}') FROM jsonb_each(policy->'groups') g));
END;
$$;

-- The same for exact deny rules. One for a route becomes one for each of the given routes, others keep their resource.
CREATE FUNCTION policy_copy_exact_refusals(policy jsonb, plugin text, from_action text, to_action text, routes jsonb[])
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT jsonb_set(policy,'{entitlements}',(policy->'entitlements')||coalesce((
        SELECT jsonb_agg(rule) FROM (
            SELECT rule||jsonb_build_object('action',to_action,'resource',target) AS rule
                FROM jsonb_array_elements(policy->'entitlements') rule CROSS JOIN LATERAL unnest(
                    CASE WHEN rule#>>'{resource,type}'='platform.route' THEN routes ELSE ARRAY[rule->'resource'] END) target
                WHERE rule->>'action'=from_action AND rule->>'effect'='deny' AND rule#>>'{resource,owner}'=plugin
            EXCEPT SELECT rule FROM jsonb_array_elements(policy->'entitlements') rule) refused),'[]'))
$$;

-- One event of the Registry. withdrawn: the actions that end with it. defined: those of the release that now runs.
CREATE FUNCTION apply_permission_event(event uuid, org text, plugin text, event_kind text, installation_number bigint,
    withdrawn text[], defined text[], signer text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    recorded permission_event%ROWTYPE;
    current_revision bigint;
    current_policy jsonb;
    updated jsonb;
    restored text[];
    items jsonb[];
    replaced record;
    refused jsonb;
BEGIN
    IF event_kind NOT IN ('uninstalled','purged','released','rolledBack') OR plugin LIKE 'platform.%'
        OR EXISTS (SELECT FROM unnest(withdrawn||defined) a WHERE a IS NULL OR a LIKE 'platform.%'
            OR left(a,length(plugin)+1)<>plugin||'.') THEN RETURN 'INVALID'; END IF;
    SELECT revision,snapshot INTO current_revision,current_policy FROM organization_policy
        WHERE organization_id=org FOR UPDATE;
    -- Reports of one event can overlap: the second waits for the first here.
    PERFORM pg_advisory_xact_lock(hashtextextended(event::text,102));
    SELECT * INTO recorded FROM permission_event WHERE event_id=event;
    IF FOUND THEN
        IF (recorded.organization_id,recorded.plugin_id,recorded.kind,recorded.installation)
            IS DISTINCT FROM (org,plugin,event_kind,installation_number)
            THEN RETURN 'INVALID'; END IF;
        RETURN 'APPLIED';
    END IF;
    IF current_policy IS NOT NULL THEN
        updated := current_policy;
        IF event_kind='purged' THEN
            updated := policy_without_permissions(updated,plugin,withdrawn,true);
        ELSE
            IF event_kind='uninstalled' THEN
                -- What an earlier release left behind is decided together with the rest.
                UPDATE permission_set_aside SET reason='uninstalled',declined=false WHERE organization_id=org AND plugin_id=plugin;
            END IF;
            -- A rollback sets nothing aside: what only the newer release gave would come back at an unrelated rollback.
            IF event_kind<>'rolledBack' THEN
                INSERT INTO permission_set_aside(organization_id,plugin_id,action,item,reason)
                    SELECT org,plugin,i.action,i.item,CASE event_kind WHEN 'uninstalled' THEN 'uninstalled' ELSE 'release' END
                    FROM policy_permission_items(updated,plugin,withdrawn) i ON CONFLICT DO NOTHING;
            END IF;
            updated := policy_without_permissions(updated,plugin,withdrawn,false);
        END IF;
        IF event_kind='released' THEN
            -- A later rollback undoes only the upgrades since a release that has the permission.
            DELETE FROM permission_set_aside s WHERE s.organization_id=org AND s.plugin_id=plugin
                AND s.reason='release' AND s.action=ANY(defined);
        END IF;
        IF event_kind='rolledBack' THEN
            -- Who was refused a permission that the older release does not have is refused the one that it replaced.
            refused := updated;
            FOR replaced IN
                WITH RECURSIVE later(earlier,name) AS (
                    SELECT r.from_action::text,r.to_action::text FROM permission_replacement r
                        WHERE r.organization_id=org AND r.plugin_id=plugin AND r.from_action=ANY(defined)
                    UNION SELECT l.earlier,r.to_action::text FROM permission_replacement r JOIN later l ON r.from_action=l.name
                        WHERE r.organization_id=org AND r.plugin_id=plugin)
                SELECT earlier,name FROM later WHERE name<>ALL(defined) ORDER BY earlier,name
            LOOP
                refused := policy_copy_refusals(refused,replaced.name,replaced.earlier);
                -- The older release's routes are those for which somebody has or had the earlier permission.
                refused := policy_copy_exact_refusals(refused,plugin,replaced.name,replaced.earlier,ARRAY(
                    SELECT s.item#>'{rule,resource}' FROM permission_set_aside s
                        WHERE s.organization_id=org AND s.plugin_id=plugin AND s.action=replaced.earlier
                            AND s.item#>>'{rule,resource,type}'='platform.route'
                    UNION SELECT rule->'resource' FROM jsonb_array_elements(refused->'entitlements') rule
                        WHERE rule->>'action'=replaced.earlier AND rule#>>'{resource,owner}'=plugin
                            AND rule#>>'{resource,type}'='platform.route'));
            END LOOP;
            -- Without room for the refusals nothing returns.
            IF policy_within_limits(refused,plugin) THEN updated := refused; ELSE defined := '{}'; END IF;
            SELECT array_agg(s.action),array_agg(s.item) INTO restored,items FROM permission_set_aside s
                WHERE s.organization_id=org AND s.plugin_id=plugin AND s.reason='release' AND s.action=ANY(defined);
            IF items IS NOT NULL AND policy_within_limits(policy_with_permissions(updated,plugin,restored,items),plugin) THEN
                updated := policy_with_permissions(updated,plugin,restored,items);
                DELETE FROM permission_set_aside s WHERE s.organization_id=org AND s.plugin_id=plugin
                    AND s.reason='release' AND s.action=ANY(defined);
            END IF;
        END IF;
        -- A release that defines the earlier permission again ends its replacement.
        DELETE FROM permission_replacement WHERE organization_id=org AND plugin_id=plugin AND from_action=ANY(defined);
        IF updated<>current_policy THEN
            UPDATE organization_policy SET snapshot=updated,revision=revision+1
                WHERE organization_id=org RETURNING revision INTO current_revision;
            INSERT INTO policy_operator_journal(organization_id,revision,actor) VALUES(org,current_revision,signer);
        END IF;
    END IF;
    IF event_kind='purged' THEN
        DELETE FROM permission_set_aside WHERE organization_id=org AND plugin_id=plugin;
        DELETE FROM permission_replacement WHERE organization_id=org AND plugin_id=plugin;
    END IF;
    INSERT INTO permission_event(event_id,organization_id,plugin_id,kind,installation,signer,revision)
        VALUES(event,org,plugin,event_kind,installation_number,signer,current_revision);
    RETURN 'APPLIED';
END;
$$;

-- An administrator's one answer about what an uninstallation set aside. Restoring returns the actions that the
-- installed release defines; the rest can return only through a rollback. Without it, everything is forgotten.
CREATE FUNCTION decide_set_aside(org text, who uuid, request uuid, command jsonb,
    expected bigint, deadline bigint, checked bigint)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    current_revision bigint;
    current_policy jsonb;
    updated jsonb;
    recorded access_change_receipt%ROWTYPE;
    plugin text := command->>'plugin';
    defined text[];
    restored text[];
    items jsonb[];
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
    IF current_revision<>expected OR command->>'kind'<>'decideSetAside' OR plugin IS NULL
        OR jsonb_typeof(command->'restore')<>'boolean' OR jsonb_typeof(command->'actions')<>'array'
        OR NOT EXISTS (SELECT FROM permission_set_aside s WHERE s.organization_id=org AND s.plugin_id=plugin
            AND s.reason='uninstalled') THEN RETURN NULL; END IF;
    updated := current_policy;
    IF (command->>'restore')::boolean THEN
        SELECT array_agg(a) INTO defined FROM jsonb_array_elements_text(command->'actions') a;
        SELECT array_agg(s.action),array_agg(s.item) INTO restored,items FROM permission_set_aside s
            WHERE s.organization_id=org AND s.plugin_id=plugin AND s.reason='uninstalled' AND s.action=ANY(defined);
        IF items IS NOT NULL THEN
            updated := policy_with_permissions(updated,plugin,restored,items);
            IF NOT policy_within_limits(updated,plugin) THEN RETURN NULL; END IF;
        END IF;
        DELETE FROM permission_set_aside s WHERE s.organization_id=org AND s.plugin_id=plugin
            AND s.reason='uninstalled' AND s.action=ANY(defined);
        UPDATE permission_set_aside SET reason='release' WHERE organization_id=org AND plugin_id=plugin;
    ELSE
        DELETE FROM permission_set_aside WHERE organization_id=org AND plugin_id=plugin;
    END IF;
    IF updated<>current_policy THEN
        UPDATE organization_policy SET snapshot=updated,revision=revision+1
            WHERE organization_id=org RETURNING revision INTO current_revision;
        INSERT INTO policy_operator_journal(organization_id,revision,actor) VALUES(org,current_revision,who::text);
    END IF;
    INSERT INTO access_change_receipt VALUES(org,who,request,command,expected,current_revision);
    RETURN current_revision;
END;
$$;

-- A release that splits or renames a permission: whoever has the old one, or had it until a release withdrew it, gets
-- the new ones. A rule for a route becomes one for the new route, and a rule for another resource keeps it. A refusal of the old one is a refusal of the new ones too.
CREATE FUNCTION replace_permissions(org text, who uuid, request uuid, command jsonb,
    expected bigint, deadline bigint, checked bigint)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    current_revision bigint;
    current_policy jsonb;
    updated jsonb;
    recorded access_change_receipt%ROWTYPE;
    plugin text := command->>'plugin';
    replacement jsonb;
    old_action text;
    new_action text;
    target jsonb;
    items jsonb[];
    names text[];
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
    updated := current_policy;
    FOR replacement IN SELECT value FROM jsonb_array_elements(command->'replacements') LOOP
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
                UNION SELECT s.item FROM permission_set_aside s
                    -- Access that waits for an administrator's answer after an uninstallation gives nothing yet.
                    WHERE s.organization_id=org AND s.plugin_id=plugin AND s.action=old_action AND s.reason='release') held;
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
        updated := policy_copy_exact_refusals(updated,plugin,old_action,new_action,ARRAY[target]);
    END LOOP;
    IF NOT policy_within_limits(updated,plugin) THEN RETURN NULL; END IF;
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

REVOKE ALL ON FUNCTION policy_within_limits(jsonb,text),policy_sole_actions(jsonb,text,text[]),policy_permission_items(jsonb,text,text[]),
    policy_without_permissions(jsonb,text,text[],boolean),policy_with_permissions(jsonb,text,text[],jsonb[]),
    policy_copy_refusals(jsonb,text,text),policy_copy_exact_refusals(jsonb,text,text,text,jsonb[]),
    apply_permission_event(uuid,text,text,text,bigint,text[],text[],text),
    decide_set_aside(text,uuid,uuid,jsonb,bigint,bigint,bigint),
    replace_permissions(text,uuid,uuid,jsonb,bigint,bigint,bigint) FROM PUBLIC,fp_authorization_runtime;
GRANT EXECUTE ON FUNCTION apply_permission_event(uuid,text,text,text,bigint,text[],text[],text),
    decide_set_aside(text,uuid,uuid,jsonb,bigint,bigint,bigint),
    replace_permissions(text,uuid,uuid,jsonb,bigint,bigint,bigint) TO fp_authorization_runtime;

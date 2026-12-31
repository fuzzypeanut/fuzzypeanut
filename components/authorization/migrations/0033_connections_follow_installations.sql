-- PRD 0102 with PRD 0100: connections between applications (service_grant) follow the installations of both applications.
-- An uninstallation sets them aside, a purge deletes them, and the administrator's one answer at the next installation
-- returns or deletes them together with the access of people.
--
-- Every change of a grant takes service_grants_lock before the policy. So do both functions here, as their first step.

CREATE INDEX permission_event_plugin ON permission_event(organization_id,plugin_id,kind,installation);

-- The last installation of the plugin that ended. The Registry never counts back, and the next one has the next number.
CREATE FUNCTION permission_ended_installation(org text, plugin text) RETURNS bigint
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT max(e.installation) FROM permission_event e
        WHERE e.organization_id=org AND e.plugin_id=plugin AND e.kind='uninstalled'
$$;

-- For each plugin, how many confirmed connections wait for the administrator's answer, also those of earlier
-- installations that nobody answered for.
CREATE FUNCTION service_grants_set_aside(org text) RETURNS TABLE (plugin_id text, connections bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT side.plugin,count(*) FROM service_grant g CROSS JOIN LATERAL (VALUES
            (g.consumer::text,g.consumer_set_aside,g.consumer_installation),
            (g.provider::text,g.provider_set_aside,g.provider_installation)) side(plugin,aside,installation)
        WHERE g.organization_id=org AND g.state='active' AND side.aside
            AND side.installation<=permission_ended_installation(org,side.plugin)
        GROUP BY side.plugin ORDER BY side.plugin LIMIT 512
$$;

-- As in 0020, and Audit gets the administrator who decided as the actor. Without one it is an event of the Registry.
DROP FUNCTION service_grants_lifecycle(text,text,text,bigint);
CREATE FUNCTION service_grants_lifecycle(org text, plugin text, event text, installation bigint,
    decided_by uuid DEFAULT NULL) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    touched integer;
BEGIN
    IF org IS NULL OR plugin IS NULL OR installation IS NULL OR installation<1
        OR event IS NULL OR event NOT IN ('set-aside','restore','delete') THEN
        RAISE EXCEPTION 'invalid lifecycle event';
    END IF;
    PERFORM service_grants_lock(org);
    IF event='delete' THEN
        WITH gone AS (DELETE FROM service_grant g WHERE organization_id=org
                AND (g.consumer=plugin AND consumer_installation<=installation
                    OR g.provider=plugin AND provider_installation<=installation) RETURNING g.*)
        INSERT INTO service_event(organization_id,action,grant_id,consumer,provider,actor)
            SELECT org,'fp.services.grant.delete',grant_id,consumer,provider,decided_by FROM gone;
    ELSIF event='set-aside' THEN
        WITH changed AS (UPDATE service_grant g SET revision=revision+1,
                state=CASE WHEN g.state='requested' THEN 'withdrawn' ELSE g.state END,
                withdrawn_at=CASE WHEN g.state='requested' THEN clock_timestamp() END,
                consumer_set_aside=consumer_set_aside OR g.consumer=plugin,
                provider_set_aside=provider_set_aside OR g.provider=plugin
            WHERE organization_id=org AND g.state<>'withdrawn'
                AND (g.consumer=plugin AND consumer_installation<=installation AND NOT consumer_set_aside
                    OR g.provider=plugin AND provider_installation<=installation AND NOT provider_set_aside) RETURNING g.*)
        INSERT INTO service_event(organization_id,action,grant_id,consumer,provider,actor)
            SELECT org,'fp.services.grant.set-aside',grant_id,consumer,provider,decided_by FROM changed;
    ELSE
        WITH changed AS (UPDATE service_grant g SET revision=revision+1,
                consumer_set_aside=consumer_set_aside AND g.consumer<>plugin,
                provider_set_aside=provider_set_aside AND g.provider<>plugin,
                consumer_installation=CASE WHEN g.consumer=plugin THEN installation ELSE consumer_installation END,
                provider_installation=CASE WHEN g.provider=plugin THEN installation ELSE provider_installation END
            WHERE organization_id=org AND g.state='active'
                AND (g.consumer=plugin AND consumer_set_aside AND consumer_installation<installation
                    OR g.provider=plugin AND provider_set_aside AND provider_installation<installation) RETURNING g.*)
        INSERT INTO service_event(organization_id,action,grant_id,consumer,provider,actor)
            SELECT org,'fp.services.grant.restore',grant_id,consumer,provider,decided_by FROM changed;
    END IF;
    GET DIAGNOSTICS touched = ROW_COUNT;
    RETURN touched;
END $$;
REVOKE ALL ON FUNCTION service_grants_lifecycle(text,text,text,bigint,uuid) FROM PUBLIC,fp_authorization_runtime;

ALTER FUNCTION apply_permission_event(uuid,text,text,text,bigint,text[],text[],text) RENAME TO apply_permission_event_to_policy;
REVOKE ALL ON FUNCTION apply_permission_event_to_policy(uuid,text,text,text,bigint,text[],text[],text)
    FROM PUBLIC,fp_authorization_runtime;

-- One event of the Registry, for the policy (0025) and for the connections. A repeated event changes neither.
CREATE FUNCTION apply_permission_event(event uuid, org text, plugin text, event_kind text, installation_number bigint,
    withdrawn text[], defined text[], signer text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    known boolean;
    outcome text;
BEGIN
    PERFORM service_grants_lock(org);
    known := EXISTS (SELECT FROM permission_event WHERE event_id=event);
    outcome := apply_permission_event_to_policy(event,org,plugin,event_kind,installation_number,withdrawn,defined,signer);
    IF outcome='APPLIED' AND NOT known AND event_kind IN ('uninstalled','purged') THEN
        PERFORM service_grants_lifecycle(org,plugin,CASE event_kind WHEN 'purged' THEN 'delete' ELSE 'set-aside' END,
            installation_number);
    END IF;
    RETURN outcome;
END;
$$;

-- As in 0025, and for the connections. The question is also open if only connections were set aside.
CREATE OR REPLACE FUNCTION decide_set_aside(org text, who uuid, request uuid, command jsonb,
    expected bigint, deadline bigint, checked bigint)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    current_revision bigint;
    current_policy jsonb;
    updated jsonb;
    recorded access_change_receipt%ROWTYPE;
    plugin text := command->>'plugin';
    ended bigint;
    access_waits boolean;
    connections_wait boolean;
    defined text[];
    restored text[];
    items jsonb[];
BEGIN
    PERFORM service_grants_lock(org);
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
        OR jsonb_typeof(command->'restore')<>'boolean' OR jsonb_typeof(command->'actions')<>'array' THEN RETURN NULL; END IF;
    access_waits := EXISTS (SELECT FROM permission_set_aside s WHERE s.organization_id=org AND s.plugin_id=plugin
        AND s.reason='uninstalled');
    connections_wait := EXISTS (SELECT FROM service_grants_set_aside(org) waiting WHERE waiting.plugin_id=plugin);
    IF NOT access_waits AND NOT connections_wait THEN RETURN NULL; END IF;
    updated := current_policy;
    -- Without waiting access, what an upgrade set aside since then is not part of the answer.
    IF access_waits AND (command->>'restore')::boolean THEN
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
    ELSIF access_waits THEN
        DELETE FROM permission_set_aside WHERE organization_id=org AND plugin_id=plugin;
    END IF;
    IF connections_wait THEN
        ended := permission_ended_installation(org,plugin);
        IF (command->>'restore')::boolean THEN PERFORM service_grants_lifecycle(org,plugin,'restore',ended+1,who);
        ELSE PERFORM service_grants_lifecycle(org,plugin,'delete',ended,who);
        END IF;
    END IF;
    IF updated<>current_policy THEN
        UPDATE organization_policy SET snapshot=updated,revision=revision+1
            WHERE organization_id=org RETURNING revision INTO current_revision;
        INSERT INTO policy_operator_journal(organization_id,revision,actor) VALUES(org,current_revision,who::text);
    END IF;
    -- Names who decided, also when only connections changed.
    INSERT INTO access_change_receipt VALUES(org,who,request,command,expected,current_revision);
    RETURN current_revision;
END;
$$;

REVOKE ALL ON FUNCTION permission_ended_installation(text,text),service_grants_set_aside(text),
    apply_permission_event(uuid,text,text,text,bigint,text[],text[],text) FROM PUBLIC,fp_authorization_runtime;
GRANT EXECUTE ON FUNCTION service_grants_set_aside(text),
    apply_permission_event(uuid,text,text,text,bigint,text[],text[],text) TO fp_authorization_runtime;

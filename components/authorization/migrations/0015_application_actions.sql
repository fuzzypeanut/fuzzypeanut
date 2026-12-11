-- PRD 0031 increment 6: an administrator who installs a plugin admits its route actions into the organization, so
-- the plugin's pages can be opened without editing operator policy. The installation ceiling must be in the
-- `applicationActions: administrator-approved` mode, which the service checks before calling; the service has also
-- checked that the administrator holds platform.plugins.install and that every action belongs to the plugin.
-- With a group, each route also gets the group entitlement `configure.py policy` writes for default applications,
-- so the group's current members may open it.
CREATE FUNCTION admit_application_actions(org text, who uuid, request uuid, command jsonb,
    expected bigint, deadline bigint, checked bigint)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    current_revision bigint;
    current_policy jsonb;
    updated jsonb;
    recorded access_change_receipt%ROWTYPE;
    plugin_id text := command->>'plugin';
    group_name text := command->>'groupId';
    route jsonb;
    permission text;
    rule jsonb;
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
    IF current_revision<>expected OR command->>'kind'<>'admitActions' OR plugin_id IS NULL
        OR plugin_id LIKE 'platform.%' OR jsonb_typeof(command->'routes')<>'array'
        OR jsonb_array_length(command->'routes') NOT BETWEEN 1 AND 64 THEN RETURN NULL; END IF;
    IF group_name IS NOT NULL AND (NOT (current_policy->'groups' ? group_name) OR EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(
            coalesce(current_policy#>ARRAY['groups',group_name,'allow'],'[]'::jsonb) ||
            coalesce(current_policy#>ARRAY['groups',group_name,'deny'],'[]'::jsonb)) AS rules(action)
        WHERE action LIKE 'platform.%')) THEN RETURN NULL; END IF;
    updated := current_policy;
    FOR route IN SELECT value FROM jsonb_array_elements(command->'routes') LOOP
        permission := route->>'action';
        IF permission IS NULL OR route->>'routeId' IS NULL OR permission LIKE 'platform.%'
            OR left(permission,length(plugin_id)+1)<>plugin_id||'.' THEN RETURN NULL; END IF;
        IF NOT coalesce(updated#>'{organization,allow}','[]'::jsonb) ? permission THEN
            updated := jsonb_set(updated,'{organization,allow}',
                coalesce(updated#>'{organization,allow}','[]'::jsonb) || to_jsonb(permission),true);
        END IF;
        IF NOT coalesce(updated#>ARRAY['application_actions',plugin_id],'[]'::jsonb) ? permission THEN
            updated := jsonb_set(updated,'{application_actions}',coalesce(updated->'application_actions','{}'::jsonb),true);
            updated := jsonb_set(updated,ARRAY['application_actions',plugin_id],
                coalesce(updated#>ARRAY['application_actions',plugin_id],'[]'::jsonb) || to_jsonb(permission),true);
        END IF;
        IF group_name IS NOT NULL THEN
            rule := jsonb_build_object('groupId',group_name,'effect','allow','action',permission,'resource',
                jsonb_build_object('organizationId',org,'owner',plugin_id,'type','platform.route','id',route->>'routeId',
                    'capabilityVersion','1.0.0'));
            IF NOT (coalesce(updated->'entitlements','[]'::jsonb) @> jsonb_build_array(rule)) THEN
                updated := jsonb_set(updated,'{entitlements}',
                    coalesce(updated->'entitlements','[]'::jsonb) || jsonb_build_array(rule),true);
            END IF;
        END IF;
    END LOOP;
    IF updated<>current_policy THEN
        UPDATE organization_policy SET snapshot=updated,revision=revision+1
            WHERE organization_id=org RETURNING revision INTO current_revision;
        INSERT INTO policy_operator_journal(organization_id,revision,actor) VALUES(org,current_revision,who::text);
    END IF;
    INSERT INTO access_change_receipt VALUES(org,who,request,command,expected,current_revision);
    RETURN current_revision;
END;
$$;
REVOKE ALL ON FUNCTION admit_application_actions(text,uuid,uuid,jsonb,bigint,bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admit_application_actions(text,uuid,uuid,jsonb,bigint,bigint,bigint) TO fp_authorization_runtime;

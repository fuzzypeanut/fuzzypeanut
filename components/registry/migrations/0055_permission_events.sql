-- PRD 0102. Authorization learns what happens to the permissions of a plugin: uninstalled, purged, another release
-- active, or an earlier release active again. The change and its event are one transaction, and the serving Registry
-- delivers the events, so none is lost while Authorization is down.

-- Whether the uninstallation is a step of a platform update, which installs the plugin again. Nobody loses access then.
ALTER TABLE registry_uninstall ADD COLUMN IF NOT EXISTS replacing boolean NOT NULL DEFAULT false;

-- Which installation of the plugin in the organization runs or comes next, counted from 1. An upgrade, a rollback,
-- disabling and a replacement by a platform update do not end an installation.
CREATE OR REPLACE FUNCTION registry_installation(org text, plugin_id text) RETURNS bigint
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT 1+count(*) FROM registry_uninstall u
        WHERE u.organization=org AND u.plugin=plugin_id AND u.completed_at IS NOT NULL AND NOT u.replacing
$$;
REVOKE ALL ON FUNCTION registry_installation(text,text) FROM PUBLIC,fp_registry_runtime;

CREATE TABLE registry_permission_event (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    organization text NOT NULL REFERENCES registry_organization,
    plugin text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('uninstalled','purged','released','rolledBack')),
    installation bigint NOT NULL CHECK (installation>0),
    withdrawn text[] NOT NULL,
    defined text[] NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    attempted_at timestamptz,
    delivered_at timestamptz
);
CREATE INDEX registry_permission_event_pending ON registry_permission_event (organization,plugin,sequence)
    WHERE delivered_at IS NULL;
REVOKE ALL ON registry_permission_event FROM PUBLIC,fp_registry_runtime;
GRANT SELECT ON registry_permission_event TO fp_registry_runtime;
GRANT UPDATE (attempted_at,delivered_at) ON registry_permission_event TO fp_registry_runtime;

-- The permissions that releases of the plugin defined in the organization, up to an organization generation.
CREATE FUNCTION registry_defined_permissions(org text, plugin_id text, until_generation bigint) RETURNS text[]
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT coalesce(array_agg(DISTINCT definition->>'id' ORDER BY definition->>'id'),'{}')
    FROM registry_intent i JOIN registry_candidate c ON c.digest=i.candidate AND c.architecture=i.architecture
    CROSS JOIN LATERAL jsonb_array_elements(c.manifest#>'{permissions,definitions}') definition
    WHERE i.organization=org AND i.plugin=plugin_id AND i.organization_generation<=until_generation
        AND starts_with(definition->>'id',plugin_id||'.')
$$;
REVOKE ALL ON FUNCTION registry_defined_permissions(text,text,bigint) FROM PUBLIC,fp_registry_runtime;

-- Records an event. Authorization takes at most 1024 permissions at once, so a longer list becomes several events.
CREATE FUNCTION registry_report_permissions(org text, plugin_id text, event_kind text, number bigint, withdrawn text[],
    defined text[]) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    FOR part IN 0..greatest(cardinality(withdrawn)-1,0)/1024 LOOP
        INSERT INTO registry_permission_event(organization,plugin,kind,installation,withdrawn,defined)
            VALUES(org,plugin_id,event_kind,number,coalesce(withdrawn[part*1024+1:(part+1)*1024],'{}'),defined);
    END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION registry_report_permissions(text,text,text,bigint,text[],text[]) FROM PUBLIC,fp_registry_runtime;

CREATE FUNCTION registry_uninstall_permissions() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    PERFORM registry_report_permissions(NEW.organization,NEW.plugin,'uninstalled',
        registry_installation(NEW.organization,NEW.plugin)-1,
        registry_defined_permissions(NEW.organization,NEW.plugin,NEW.generation),'{}');
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION registry_uninstall_permissions() FROM PUBLIC,fp_registry_runtime;
CREATE TRIGGER registry_uninstall_permissions AFTER UPDATE OF completed_at ON registry_uninstall
    FOR EACH ROW WHEN (OLD.completed_at IS NULL AND NEW.completed_at IS NOT NULL AND NOT NEW.replacing)
    EXECUTE FUNCTION registry_uninstall_permissions();

CREATE FUNCTION registry_purge_permissions() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    PERFORM registry_report_permissions(NEW.organization,NEW.plugin,'purged',
        greatest(registry_installation(NEW.organization,NEW.plugin)-1,1),
        registry_defined_permissions(NEW.organization,NEW.plugin,
            (SELECT generation FROM registry_uninstall WHERE organization=NEW.organization AND request_id=NEW.uninstall)),'{}');
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION registry_purge_permissions() FROM PUBLIC,fp_registry_runtime;
CREATE TRIGGER registry_purge_permissions AFTER UPDATE OF confirmed_at ON registry_purge
    FOR EACH ROW WHEN (OLD.confirmed_at IS NULL AND NEW.confirmed_at IS NOT NULL)
    EXECUTE FUNCTION registry_purge_permissions();

-- Whether version A is newer than version B by the precedence of Semantic Versioning 2.0.0. Versions are admitted only
-- in that form, and version_precedence has no build metadata.
CREATE FUNCTION registry_version_newer(a text, b text) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE STRICT SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    core_a numeric[] := string_to_array(split_part(a,'-',1),'.')::numeric[];
    core_b numeric[] := string_to_array(split_part(b,'-',1),'.')::numeric[];
    before_a text[] := string_to_array(substring(a FROM '-(.*)$'),'.');
    before_b text[] := string_to_array(substring(b FROM '-(.*)$'),'.');
    x text;
    y text;
BEGIN
    IF core_a<>core_b THEN RETURN core_a>core_b; END IF;
    -- A pre-release comes before its release.
    IF before_a IS NULL OR before_b IS NULL THEN RETURN before_a IS NULL AND before_b IS NOT NULL; END IF;
    FOR i IN 1..greatest(cardinality(before_a),cardinality(before_b)) LOOP
        x := before_a[i];
        y := before_b[i];
        -- With the same beginning, the longer one is newer.
        IF x IS NULL OR y IS NULL THEN RETURN y IS NULL; END IF;
        CONTINUE WHEN x=y;
        IF x ~ '^[0-9]+$' AND y ~ '^[0-9]+$' THEN RETURN x::numeric>y::numeric; END IF;
        -- A number comes before a name.
        IF x ~ '^[0-9]+$' OR y ~ '^[0-9]+$' THEN RETURN y ~ '^[0-9]+$'; END IF;
        RETURN x COLLATE "C">y COLLATE "C";
    END LOOP;
    RETURN false;
END;
$$;
REVOKE ALL ON FUNCTION registry_version_newer(text,text) FROM PUBLIC,fp_registry_runtime;

-- A release became active. What earlier releases defined and this one does not is withdrawn. If it is older than the
-- release that ran before it in the same installation, the change is a rollback and returns what that one set aside.
CREATE FUNCTION registry_release_permissions() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    current_generation bigint;
    active registry_candidate%ROWTYPE;
    before registry_candidate%ROWTYPE;
    held text[];
    gone text[];
BEGIN
    SELECT organization_generation INTO current_generation FROM registry_intent
        WHERE organization=NEW.organization AND request_id=NEW.request_id;
    SELECT * INTO active FROM registry_candidate WHERE digest=NEW.candidate AND architecture=NEW.architecture;
    SELECT c.* INTO before FROM registry_activation_history h
        JOIN registry_intent i USING (organization,request_id)
        JOIN registry_candidate c ON c.digest=h.candidate AND c.architecture=h.architecture
        WHERE h.organization=NEW.organization AND h.plugin=NEW.plugin AND h.request_id<>NEW.request_id
            AND NOT EXISTS (SELECT FROM registry_uninstall u WHERE u.organization=h.organization AND u.plugin=h.plugin
                AND u.completed_at IS NOT NULL AND NOT u.replacing AND u.generation>=i.organization_generation)
        ORDER BY i.organization_generation DESC,i.trust_generation DESC LIMIT 1;
    SELECT coalesce(array_agg(definition->>'id' ORDER BY definition->>'id'),'{}') INTO held
        FROM jsonb_array_elements(active.manifest#>'{permissions,definitions}') definition
        WHERE starts_with(definition->>'id',NEW.plugin||'.');
    SELECT coalesce(array_agg(a),'{}') INTO gone
        FROM unnest(registry_defined_permissions(NEW.organization,NEW.plugin,current_generation)) a WHERE a<>ALL(held);
    IF registry_version_newer(before.version_precedence,active.version_precedence) THEN
        PERFORM registry_report_permissions(NEW.organization,NEW.plugin,'rolledBack',
            registry_installation(NEW.organization,NEW.plugin),gone,held);
    -- Also when nothing is withdrawn: Authorization then forgets what it kept for a rollback of what the release has.
    ELSIF before.digest IS DISTINCT FROM active.digest AND (cardinality(gone)>0 OR before.digest IS NOT NULL) THEN
        PERFORM registry_report_permissions(NEW.organization,NEW.plugin,'released',
            registry_installation(NEW.organization,NEW.plugin),gone,held);
    END IF;
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION registry_release_permissions() FROM PUBLIC,fp_registry_runtime;
CREATE TRIGGER registry_release_permissions AFTER INSERT ON registry_activation_history
    FOR EACH ROW EXECUTE FUNCTION registry_release_permissions();

-- Until Authorization confirmed that a plugin was uninstalled or purged, the earlier access is still in its policy. A new
-- installation would give it back without a question, so none may start.
CREATE FUNCTION registry_permissions_pending(org text, plugin_id text) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT EXISTS (SELECT FROM registry_permission_event e WHERE e.organization=org AND e.plugin=plugin_id
        AND e.delivered_at IS NULL AND e.kind IN ('uninstalled','purged'))
$$;
REVOKE ALL ON FUNCTION registry_permissions_pending(text,text) FROM PUBLIC,fp_registry_runtime;

CREATE FUNCTION registry_intent_after_permissions() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    IF registry_permissions_pending(NEW.organization,NEW.plugin) THEN
        RAISE EXCEPTION 'Authorization has not confirmed the end of the last installation of %',NEW.plugin;
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION registry_intent_after_permissions() FROM PUBLIC,fp_registry_runtime;
CREATE TRIGGER registry_intent_after_permissions BEFORE INSERT ON registry_intent
    FOR EACH ROW EXECUTE FUNCTION registry_intent_after_permissions();

-- As in 0036, and while Authorization has not confirmed the end of the last installation.
CREATE OR REPLACE FUNCTION registry_plugin_held(org text, plugin_id text) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT EXISTS (SELECT FROM registry_approval WHERE organization=org AND plugin=plugin_id)
        OR EXISTS (SELECT FROM registry_intent i WHERE i.organization=org AND i.plugin=plugin_id
            AND NOT EXISTS (SELECT FROM registry_uninstall u WHERE u.organization=org AND u.plugin=plugin_id
                AND u.completed_at IS NOT NULL AND u.generation>=i.organization_generation))
        OR EXISTS (SELECT FROM registry_purge WHERE organization=org AND plugin=plugin_id
            AND confirmed_at IS NOT NULL AND completed_at IS NULL)
        OR registry_permissions_pending(org,plugin_id)
$$;
-- As in 0043, and the row keeps whether a platform update replaces the plugin.
CREATE OR REPLACE FUNCTION registry_uninstall_retained(org text, plugin_id text, request text, runtime_target text,
    expected bigint, actor text, browser uuid, deadline timestamptz, replacing boolean DEFAULT false)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    current_generation bigint;
    prior registry_uninstall%ROWTYPE;
    journal_subject text := org||'/'||plugin_id||'/'||request;
BEGIN
    PERFORM 1 FROM registry_authority WHERE singleton FOR UPDATE;
    SELECT generation INTO current_generation FROM registry_organization WHERE organization=org FOR UPDATE;
    IF deadline IS NOT NULL AND deadline<=clock_timestamp() THEN RETURN 'ACCESS_DENIED'; END IF;
    SELECT * INTO prior FROM registry_uninstall WHERE organization=org AND request_id=request;
    IF FOUND THEN
        IF (prior.plugin,prior.target,prior.generation) IS DISTINCT FROM (plugin_id,runtime_target,expected)
            OR (browser IS NOT NULL AND prior.browser_actor IS DISTINCT FROM browser) THEN
            RETURN 'IDEMPOTENCY_CONFLICT';
        END IF;
        IF prior.completed_at IS NOT NULL THEN RETURN 'uninstalled'; END IF;
    ELSE
        IF coalesce(current_generation,0) IS DISTINCT FROM expected THEN RETURN 'STALE_GENERATION'; END IF;
        IF EXISTS (SELECT FROM registry_uninstall WHERE organization=org AND plugin=plugin_id AND completed_at IS NULL)
            THEN RETURN 'OPERATION_CONFLICT'; END IF;
        IF NOT EXISTS (SELECT FROM registry_intent WHERE organization=org AND plugin=plugin_id)
            THEN RETURN 'OPERATION_UNKNOWN'; END IF;
        IF EXISTS (SELECT FROM registry_approval WHERE organization=org AND plugin=plugin_id)
            THEN RETURN 'DISABLE_REQUIRED'; END IF;
        -- A disabled plugin can still be re-enabled. Follow its last activation as well as the
        -- latest intent (an upgrade may not have activated yet), never a superseded installation.
        IF NOT registry_uninstall_retained.replacing AND EXISTS (
            WITH held AS (
                SELECT i.candidate,i.architecture,
                    row_number() OVER (PARTITION BY i.plugin ORDER BY i.organization_generation DESC,
                        i.trust_generation DESC) AS latest,
                    row_number() OVER (PARTITION BY i.plugin ORDER BY (h.request_id IS NOT NULL) DESC,
                        i.organization_generation DESC,i.trust_generation DESC) AS last_activated
                FROM registry_intent i LEFT JOIN registry_activation_history h USING (organization,request_id)
                WHERE i.organization=org AND i.plugin<>plugin_id
                    AND NOT EXISTS (SELECT FROM registry_uninstall u WHERE u.organization=org AND u.plugin=i.plugin
                        AND u.completed_at IS NOT NULL AND u.generation>=i.organization_generation)
            )
            SELECT FROM held JOIN registry_candidate c ON c.digest=held.candidate AND c.architecture=held.architecture
            WHERE (held.latest=1 OR held.last_activated=1)
                AND c.manifest->'dependencies' @> jsonb_build_array(jsonb_build_object('id',plugin_id,'optional',false))
        ) THEN RETURN 'DEPENDENCY_IN_USE'; END IF;
        INSERT INTO registry_uninstall(organization,request_id,plugin,target,generation,browser_actor,replacing)
            VALUES(org,request,plugin_id,runtime_target,expected,browser,registry_uninstall_retained.replacing);
        INSERT INTO registry_journal(operator,action,subject) VALUES(actor,'uninstall-requested',journal_subject);
    END IF;
    -- Every prepared intent could have created a workload before reporting it.
    IF EXISTS (
        SELECT FROM registry_execution_fence f JOIN registry_intent i USING (organization,request_id)
        WHERE i.organization=org AND i.plugin=plugin_id AND (
            NOT EXISTS (SELECT FROM registry_execution_observation e
                WHERE e.organization=f.organization AND e.request_id=f.request_id AND e.target=runtime_target AND e.state='cleaned')
            OR EXISTS (SELECT FROM registry_execution_observation e
                WHERE e.organization=f.organization AND e.request_id=f.request_id AND e.state<>'cleaned')))
        THEN RETURN 'cleanupPending';
    END IF;
    UPDATE registry_uninstall SET completed_at=clock_timestamp() WHERE organization=org AND request_id=request;
    INSERT INTO registry_journal(operator,action,subject) VALUES(actor,'uninstall-retained',journal_subject);
    RETURN 'uninstalled';
END;
$$;
-- As in 0035; a plugin whose last installation Authorization has not confirmed as ended is busy.
CREATE OR REPLACE FUNCTION registry_source_install_state(org text, signing_issuer text, signing_key text, signing_pem text,
    deadline timestamptz) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT jsonb_build_object(
        'generation',coalesce((SELECT generation FROM registry_organization WHERE organization=org),0),
        'trustGeneration',a.generation,'trust',a.trust,
        'installed',coalesce((SELECT jsonb_agg(jsonb_build_object('pluginId',e.plugin,'candidate',e.candidate,
                'architecture',e.architecture,'version',c.manifest->>'version') ORDER BY e.plugin)
            FROM registry_eligible_activation e JOIN registry_candidate c
                ON c.digest=e.candidate AND c.architecture=e.architecture WHERE e.organization=org),'[]'::jsonb),
        'busy',coalesce((SELECT jsonb_agg(DISTINCT plugin) FROM (
            SELECT p.plugin FROM registry_approval p WHERE p.organization=org AND NOT EXISTS (
                SELECT FROM registry_eligible_activation e WHERE e.organization=org AND e.plugin=p.plugin
                    AND e.candidate=p.candidate AND e.architecture=p.architecture)
            UNION SELECT plugin FROM registry_source_install WHERE organization=org AND state='fetching'
            UNION SELECT e.plugin FROM registry_permission_event e WHERE e.organization=org
                AND registry_permissions_pending(org,e.plugin)) busy),'[]'::jsonb),
        'disabled',coalesce((SELECT jsonb_agg(DISTINCT p.plugin)
            FROM registry_native_release_candidates(org,'enable') p),'[]'::jsonb),
        'requests',coalesce((SELECT jsonb_agg(registry_source_install_status(r) ORDER BY r.created_at DESC)
            FROM (SELECT * FROM registry_source_install WHERE organization=org ORDER BY created_at DESC LIMIT 50) r),
            '[]'::jsonb))
    FROM registry_authority a
    WHERE a.singleton AND registry_source_install_signer(org,signing_issuer,signing_key,signing_pem,deadline)
$$;
-- Plugins that an administrator uninstalled in the Shell before this migration. An uninstallation by the operator may
-- be a step of an interrupted platform update, so the access stays as it is there, unless the data was purged.
DO $$
DECLARE
    ended record;
BEGIN
    FOR ended IN SELECT DISTINCT ON (u.organization,u.plugin) u.organization,u.plugin,u.generation,
            u.browser_actor IS NOT NULL AS asked,
            EXISTS (SELECT FROM registry_purge p WHERE p.organization=u.organization AND p.uninstall=u.request_id
                AND p.confirmed_at IS NOT NULL) AS purged
        FROM registry_uninstall u WHERE u.completed_at IS NOT NULL
            AND NOT EXISTS (SELECT FROM registry_approval a WHERE a.organization=u.organization AND a.plugin=u.plugin)
            AND NOT EXISTS (SELECT FROM registry_intent i WHERE i.organization=u.organization AND i.plugin=u.plugin
                AND i.organization_generation>u.generation)
        ORDER BY u.organization,u.plugin,u.generation DESC,u.completed_at DESC
    LOOP
        IF ended.purged OR ended.asked THEN
            PERFORM registry_report_permissions(ended.organization,ended.plugin,
                CASE WHEN ended.purged THEN 'purged' ELSE 'uninstalled' END,
                registry_installation(ended.organization,ended.plugin)-1,
                registry_defined_permissions(ended.organization,ended.plugin,ended.generation),'{}');
        END IF;
    END LOOP;
END;
$$;

-- The Shell's Install under Manage plugins names no egress bindings and no secret sources, and an installation without
-- them has no provisioning plan: no database, no migration. After the uninstall of a plugin that needs them, the button
-- was offered again (0036), and the controller refused the workload or started it unprovisioned. Such a plugin is now
-- installed again only from Available plugins, which asks for its inputs. The intent of a provisioned installation shows
-- it, also for a plugin that declares a database alone. A package that never was provisioned keeps the button.

-- As in 0043, but for the last condition of 'install'.
CREATE OR REPLACE FUNCTION registry_native_release_candidates(org text, operation text)
RETURNS SETOF registry_candidate LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT p.* FROM registry_candidate p
    WHERE CASE operation
        WHEN 'install' THEN EXISTS (
            SELECT FROM registry_admission d WHERE d.organization=org AND d.candidate=p.digest AND d.architecture=p.architecture)
            AND NOT registry_plugin_held(org,p.plugin)
            AND NOT EXISTS (SELECT FROM registry_intent i WHERE i.organization=org AND i.plugin=p.plugin
                AND i.snapshot ? 'provisioning')
        WHEN 'upgrade' THEN EXISTS (
            SELECT FROM registry_admission d WHERE d.organization=org AND d.candidate=p.digest AND d.architecture=p.architecture)
            AND EXISTS (SELECT FROM registry_eligible_activation a WHERE a.organization=org AND a.plugin=p.plugin
                AND a.architecture=p.architecture AND a.candidate<>p.digest)
        WHEN 'rollback' THEN EXISTS (
            SELECT FROM registry_activation_history h WHERE h.organization=org AND h.plugin=p.plugin
                AND h.candidate=p.digest AND h.architecture=p.architecture)
            AND EXISTS (SELECT FROM registry_eligible_activation a WHERE a.organization=org AND a.plugin=p.plugin
                AND a.architecture=p.architecture AND a.candidate<>p.digest)
        WHEN 'enable' THEN (p.plugin,p.digest,p.architecture) IN (
            SELECT d.plugin,coalesce(r.candidate,d.candidate),coalesce(r.architecture,d.architecture)
            FROM registry_disabled_plugins(org) d LEFT JOIN registry_disabled_replacement r
                ON r.organization=org AND r.plugin=d.plugin AND r.request_id=d.request_id)
        ELSE false
    END
    AND NOT EXISTS (SELECT FROM registry_uninstall u WHERE u.organization=org AND u.plugin=p.plugin AND u.completed_at IS NULL)
    AND NOT EXISTS (SELECT FROM registry_purge u WHERE u.organization=org AND u.plugin=p.plugin
        AND u.confirmed_at IS NOT NULL AND u.completed_at IS NULL)
$$;

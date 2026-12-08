CREATE TABLE registry_admission (
    organization text NOT NULL,
    candidate text NOT NULL,
    architecture text NOT NULL,
    actor uuid NOT NULL,
    PRIMARY KEY (organization,candidate,architecture),
    FOREIGN KEY (candidate,architecture) REFERENCES registry_candidate
);
REVOKE ALL ON registry_admission FROM PUBLIC,fp_registry_runtime;

CREATE FUNCTION registry_stage_verified_package(expected bigint, candidate_key text, arch text, plugin_id text,
    release_version text, package_manifest jsonb, workload_images jsonb)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    current_generation bigint;
BEGIN
    SELECT generation INTO current_generation FROM registry_authority WHERE singleton FOR UPDATE;
    IF current_generation IS DISTINCT FROM expected THEN RETURN 'STALE_GENERATION'; END IF;
    INSERT INTO registry_version VALUES (plugin_id,release_version,candidate_key) ON CONFLICT DO NOTHING;
    IF NOT EXISTS (SELECT FROM registry_version
        WHERE plugin=plugin_id AND version_precedence=release_version AND digest=candidate_key)
        THEN RETURN 'VERSION_CONFLICT'; END IF;
    INSERT INTO registry_candidate VALUES (candidate_key,arch,plugin_id,release_version,package_manifest,workload_images)
        ON CONFLICT DO NOTHING;
    IF FOUND THEN RETURN 'STAGED'; END IF;
    RETURN 'CURRENT';
END;
$$;
REVOKE ALL ON FUNCTION registry_stage_verified_package(bigint,text,text,text,text,jsonb,jsonb) FROM PUBLIC,fp_registry_runtime;

CREATE FUNCTION registry_admission_trust(org text, signing_issuer text, signing_key text, signing_pem text, deadline timestamptz)
RETURNS TABLE(generation bigint,trust jsonb)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT a.generation,a.trust FROM registry_authority a
    WHERE singleton AND NOT pg_is_in_recovery() AND clock_timestamp()<deadline AND EXISTS (
        SELECT FROM registry_controller_key WHERE organization=org AND issuer=signing_issuer AND key_id=signing_key
        AND public_key=signing_pem AND allow_catalog_admin AND NOT withdrawn)
$$;
REVOKE ALL ON FUNCTION registry_admission_trust(text,text,text,text,timestamptz) FROM PUBLIC,fp_registry_runtime;
GRANT EXECUTE ON FUNCTION registry_admission_trust(text,text,text,text,timestamptz) TO fp_registry_runtime;

CREATE FUNCTION registry_stage_browser_package(org text, actor uuid, signing_issuer text, signing_key text,
    signing_pem text, expected bigint, candidate_key text, arch text, plugin_id text, release_version text,
    package_manifest jsonb, workload_images jsonb)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    outcome text;
BEGIN
    PERFORM FROM registry_controller_key WHERE organization=org AND issuer=signing_issuer AND key_id=signing_key
        AND public_key=signing_pem AND allow_catalog_admin AND NOT withdrawn FOR SHARE;
    IF NOT FOUND OR pg_is_in_recovery() THEN RETURN 'ACCESS_DENIED'; END IF;
    outcome := registry_stage_verified_package(expected,candidate_key,arch,plugin_id,release_version,package_manifest,workload_images);
    IF outcome NOT IN ('STAGED','CURRENT') THEN RETURN outcome; END IF;
    INSERT INTO registry_admission VALUES (org,candidate_key,arch,actor) ON CONFLICT DO NOTHING;
    IF FOUND THEN
        INSERT INTO registry_journal(operator,action,subject) VALUES(actor::text,'admit-package',org||'/'||plugin_id||'/'||candidate_key);
    END IF;
    RETURN 'STAGED';
END;
$$;
REVOKE ALL ON FUNCTION registry_stage_browser_package(text,uuid,text,text,text,bigint,text,text,text,text,jsonb,jsonb)
    FROM PUBLIC,fp_registry_runtime;
GRANT EXECUTE ON FUNCTION registry_stage_browser_package(text,uuid,text,text,text,bigint,text,text,text,text,jsonb,jsonb)
    TO fp_registry_runtime;

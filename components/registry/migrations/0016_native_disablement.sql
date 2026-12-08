ALTER TABLE registry_controller_key ADD COLUMN allow_catalog_admin boolean NOT NULL DEFAULT false;
ALTER TABLE registry_controller_key ADD CHECK (NOT (allow_catalog_admin AND (allow_activation OR allow_route_lookup)));
GRANT SELECT (allow_catalog_admin) ON registry_controller_key TO fp_registry_runtime;
GRANT SELECT (organization,plugin,candidate,architecture) ON registry_approval TO fp_registry_runtime;
GRANT SELECT (organization,generation) ON registry_organization TO fp_registry_runtime;

CREATE TABLE registry_disablement_receipt (
    organization text NOT NULL,
    request_id uuid NOT NULL,
    actor uuid NOT NULL,
    plugin text NOT NULL,
    expected_generation bigint NOT NULL,
    generation bigint NOT NULL,
    PRIMARY KEY (organization,request_id)
);
REVOKE ALL ON registry_disablement_receipt FROM PUBLIC,fp_registry_runtime;

CREATE FUNCTION registry_withdraw_plugin(org text, target text, expected bigint, actor text, deadline timestamptz)
RETURNS TABLE(outcome text,result_generation bigint)
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    current_generation bigint;
BEGIN
    PERFORM 1 FROM registry_authority WHERE singleton FOR UPDATE;
    SELECT generation INTO current_generation FROM registry_organization WHERE organization=org FOR UPDATE;
    IF current_generation IS DISTINCT FROM expected OR (deadline IS NOT NULL AND deadline<=clock_timestamp()) THEN
        RETURN QUERY SELECT 'STALE_GENERATION'::text,NULL::bigint;
        RETURN;
    END IF;
    DELETE FROM registry_approval WHERE organization=org AND plugin=target;
    IF NOT FOUND THEN RETURN QUERY SELECT 'OPERATION_UNKNOWN'::text,NULL::bigint; RETURN; END IF;
    DELETE FROM registry_active WHERE organization=org AND plugin=target;
    UPDATE registry_organization SET generation=generation+1 WHERE organization=org
        RETURNING generation INTO current_generation;
    INSERT INTO registry_journal(operator,action,subject) VALUES (actor,'revoke-approval',org);
    RETURN QUERY SELECT 'SAVED'::text,current_generation;
END;
$$;
REVOKE ALL ON FUNCTION registry_withdraw_plugin(text,text,bigint,text,timestamptz) FROM PUBLIC,fp_registry_runtime;

CREATE FUNCTION registry_disable_browser_plugin(org text, target text, expected bigint, actor_id uuid, request uuid,
    signing_issuer text, signing_key text, signing_pem text, deadline timestamptz)
RETURNS TABLE(outcome text,result_generation bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    receipt registry_disablement_receipt%ROWTYPE;
    transition record;
BEGIN
    PERFORM 1 FROM registry_controller_key WHERE organization=org AND issuer=signing_issuer AND key_id=signing_key
        AND public_key=signing_pem AND allow_catalog_admin AND NOT withdrawn FOR SHARE;
    IF NOT FOUND OR deadline<=clock_timestamp() THEN
        RETURN QUERY SELECT 'ACCESS_DENIED'::text,NULL::bigint; RETURN;
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(request::text,0));
    IF deadline<=clock_timestamp() THEN RETURN QUERY SELECT 'ACCESS_DENIED'::text,NULL::bigint; RETURN; END IF;
    SELECT * INTO receipt FROM registry_disablement_receipt WHERE organization=org AND request_id=request;
    IF FOUND THEN
        IF (receipt.actor,receipt.plugin,receipt.expected_generation)=(actor_id,target,expected) THEN
            RETURN QUERY SELECT 'SAVED'::text,receipt.generation;
        ELSE
            RETURN QUERY SELECT 'STALE_GENERATION'::text,NULL::bigint;
        END IF;
        RETURN;
    END IF;
    SELECT w.outcome,w.result_generation INTO transition
        FROM registry_withdraw_plugin(org,target,expected,actor_id::text,deadline) w;
    IF transition.outcome='SAVED' THEN
        INSERT INTO registry_disablement_receipt VALUES(org,request,actor_id,target,expected,transition.result_generation);
    END IF;
    RETURN QUERY SELECT transition.outcome,transition.result_generation;
END;
$$;
REVOKE ALL ON FUNCTION registry_disable_browser_plugin(text,text,bigint,uuid,uuid,text,text,text,timestamptz)
    FROM PUBLIC,fp_registry_runtime;
GRANT EXECUTE ON FUNCTION registry_disable_browser_plugin(text,text,bigint,uuid,uuid,text,text,text,timestamptz)
    TO fp_registry_runtime;

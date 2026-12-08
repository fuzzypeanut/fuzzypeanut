CREATE FUNCTION registry_native_controller_queue(org text, runtime_target text, activation boolean, signing_issuer text, signing_key text,
    signing_pem text, deadline timestamptz)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT jsonb_build_object('organization',org,'target',runtime_target,'installations',coalesce((
        SELECT jsonb_agg(jsonb_build_object('requestId',queue.request_id,'fence',queue.nonce)
            ORDER BY queue.organization_generation,queue.request_id)
        FROM (
            SELECT i.request_id,f.nonce,i.organization_generation
            FROM registry_install_receipt r
            JOIN registry_intent i ON i.organization=r.organization AND i.request_id=r.request_id::text
            JOIN registry_execution_fence f ON f.organization=i.organization AND f.request_id=i.request_id
            JOIN registry_organization g ON g.organization=i.organization
            CROSS JOIN registry_authority a
            WHERE r.organization=org AND r.command->>'target'=runtime_target
            AND (NOT activation OR (i.organization_generation=g.generation AND i.trust_generation=a.generation AND EXISTS (
                SELECT FROM registry_execution_observation running WHERE running.organization=i.organization
                    AND running.request_id=i.request_id AND running.target=runtime_target AND running.state='running')))
            AND NOT EXISTS (
                SELECT FROM registry_execution_observation o WHERE o.organization=i.organization
                    AND o.request_id=i.request_id AND o.target=runtime_target AND o.state='cleaned')
            AND NOT EXISTS (
                SELECT FROM registry_runtime_activation runtime JOIN registry_eligible_activation e USING(organization,plugin)
                WHERE runtime.organization=i.organization AND runtime.request_id=i.request_id AND runtime.target=runtime_target)
            ORDER BY i.organization_generation,i.request_id LIMIT 64
        ) queue
    ),'[]'::jsonb))
    WHERE runtime_target IN ('compose','kubernetes') AND NOT pg_is_in_recovery() AND clock_timestamp()<deadline
      AND EXISTS (
        SELECT FROM registry_controller_key WHERE organization=org AND issuer=signing_issuer AND key_id=signing_key
            AND public_key=signing_pem AND NOT withdrawn AND NOT allow_catalog_admin
            AND allow_activation=activation AND NOT allow_route_lookup)
$$;
REVOKE ALL ON FUNCTION registry_native_controller_queue(text,text,boolean,text,text,text,timestamptz) FROM PUBLIC,fp_registry_runtime;
GRANT EXECUTE ON FUNCTION registry_native_controller_queue(text,text,boolean,text,text,text,timestamptz) TO fp_registry_runtime;

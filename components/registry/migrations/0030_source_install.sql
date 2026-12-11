-- One-click installation from configured sources in the administrative Shell (PRD 0031 increment 6).
-- The serving Registry never opens a network connection: it records refresh, review and installation requests, and
-- the fetcher (`watch-fetches`, the Registry runtime role) does the fetching, then continues a confirmed request
-- through the same admission, approval and intent the Shell install records. The runtime role reaches these tables
-- only through the functions below; the serving Registry's functions require a key admitted for catalog
-- administration in the organization, which the administrative Gateway signs with after Authorization allowed the
-- administrator the action.

-- At most one index refresh request per source at a time; the serving Registry queues one only when the last is old
-- enough (an hour, or a minute while the source has no verified index), so a source is never polled.
CREATE TABLE registry_source_refresh (
    source text PRIMARY KEY REFERENCES registry_source ON DELETE CASCADE,
    state text NOT NULL CHECK (state IN ('queued','refreshing','done','refused')),
    code text CHECK (code ~ '^[A-Z][A-Z_]{0,63}$'),
    requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    requested_by uuid NOT NULL,
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    lease_until timestamptz,
    completed_at timestamptz,
    CHECK ((state = 'refused') = (code IS NOT NULL))
);

-- Signed manifests the fetcher downloaded for an install review, by the digest the source index gives. Only the bytes
-- are kept: the serving Registry verifies them against the index entry and current trust at every review.
CREATE TABLE registry_source_manifest (
    source text NOT NULL REFERENCES registry_source ON DELETE CASCADE,
    digest text NOT NULL CHECK (digest ~ '^sha256:[0-9a-f]{64}$'),
    plugin text NOT NULL CHECK (length(plugin) <= 128),
    version text NOT NULL CHECK (length(version) <= 128),
    state text NOT NULL CHECK (state IN ('queued','fetching','fetched','refused')),
    code text CHECK (code ~ '^[A-Z][A-Z_]{0,63}$'),
    manifest bytea CHECK (octet_length(manifest) <= 262144),
    requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    lease_until timestamptz,
    PRIMARY KEY (source,digest),
    CHECK ((state = 'fetched') = (manifest IS NOT NULL)),
    CHECK ((state = 'refused') = (code IS NOT NULL))
);

-- A confirmed installation or upgrade from a source. Its request ID is also the fetch job's ID and the intent's
-- request ID. `candidate` is the candidate of the manifest the administrator reviewed; the fetched package must be it.
CREATE TABLE registry_source_install (
    organization text NOT NULL CHECK (organization ~ '^[A-Za-z0-9._:-]{1,128}$'),
    request_id uuid NOT NULL UNIQUE,
    actor uuid NOT NULL,
    operation text NOT NULL CHECK (operation IN ('install','upgrade')),
    source text NOT NULL,
    plugin text NOT NULL,
    version text NOT NULL,
    architecture text NOT NULL CHECK (architecture IN ('amd64','arm64')),
    candidate text NOT NULL CHECK (candidate ~ '^sha256:[0-9a-f]{64}$'),
    command jsonb NOT NULL,
    target text CHECK (target IN ('compose','kubernetes')),
    signing_issuer text NOT NULL,
    signing_key text NOT NULL,
    signing_pem text NOT NULL,
    state text NOT NULL CHECK (state IN ('fetching','approved','refused')),
    code text CHECK (code ~ '^[A-Z][A-Z_]{0,63}$'),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (organization,request_id),
    CHECK ((state = 'refused') = (code IS NOT NULL))
);
CREATE INDEX registry_source_install_pending ON registry_source_install (created_at) WHERE state = 'fetching';

-- Administrator-entered secrets, sealed by the administrative Gateway to the deployment controller's input key
-- (HPKE, RFC 9180). The Registry holds only ciphertext and hands it to the organization's controller key for the
-- request's current fence, which deletes it once delivered.
CREATE TABLE registry_pending_input (
    organization text NOT NULL,
    request_id uuid NOT NULL,
    reference text NOT NULL CHECK (reference ~ '^[a-z][a-z0-9]*(-[a-z0-9]+)*$' AND length(reference) <= 63),
    encapsulated bytea NOT NULL CHECK (octet_length(encapsulated) = 32),
    ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) BETWEEN 16 AND 65536),
    PRIMARY KEY (organization,request_id,reference),
    FOREIGN KEY (organization,request_id) REFERENCES registry_source_install ON DELETE CASCADE
);
REVOKE ALL ON registry_source_refresh,registry_source_manifest,registry_source_install,registry_pending_input
    FROM PUBLIC,fp_registry_runtime;

-- The signer of a browser request: a key admitted for catalog administration in org, before its proof expired.
CREATE FUNCTION registry_source_install_signer(org text, signing_issuer text, signing_key text, signing_pem text,
    deadline timestamptz) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT EXISTS (SELECT FROM registry_controller_key WHERE organization=org AND issuer=signing_issuer
        AND key_id=signing_key AND public_key=signing_pem AND allow_catalog_admin AND NOT withdrawn)
        AND deadline>clock_timestamp() AND NOT pg_is_in_recovery()
$$;
REVOKE ALL ON FUNCTION registry_source_install_signer(text,text,text,text,timestamptz) FROM PUBLIC,fp_registry_runtime;

-- The state of one source installation as the Shell shows it.
CREATE FUNCTION registry_source_install_status(row_data registry_source_install) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT jsonb_build_object('requestId',row_data.request_id,'operation',row_data.operation,
        'pluginId',row_data.plugin,'version',row_data.version,'source',row_data.source,
        'architecture',row_data.architecture,
        'createdAt',to_char(row_data.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'))
    || CASE
        WHEN row_data.state='refused' THEN jsonb_build_object('state','refused','code',row_data.code)
        WHEN row_data.state='fetching' THEN coalesce((SELECT jsonb_build_object(
                'state',CASE j.state WHEN 'queued' THEN 'queued' WHEN 'fetching' THEN 'fetching'
                    WHEN 'staged' THEN 'installing' ELSE 'refused' END,
                'code',j.code,'bytesDone',j.bytes_done,'bytesTotal',j.bytes_total)
            FROM registry_fetch_job j WHERE j.id=row_data.request_id),
            jsonb_build_object('state','refused','code','SOURCE_UNKNOWN'))
        ELSE coalesce((SELECT jsonb_build_object('state',CASE
                WHEN EXISTS (SELECT FROM registry_runtime_activation r JOIN registry_eligible_activation e
                    USING (organization,plugin) WHERE r.organization=i.organization AND r.request_id=i.request_id) THEN 'active'
                WHEN i.organization_generation=g.generation AND i.trust_generation=a.generation AND NOT EXISTS (
                    SELECT FROM registry_execution_observation o WHERE o.organization=i.organization
                        AND o.request_id=i.request_id AND o.state IN ('quarantined','cleaned'))
                    THEN coalesce((SELECT o.state FROM registry_execution_observation o
                        WHERE o.organization=i.organization AND o.request_id=i.request_id
                            AND o.state IN ('running','submitted') ORDER BY o.state LIMIT 1),'pending')
                ELSE 'withdrawn' END)
            FROM registry_intent i JOIN registry_organization g USING (organization) CROSS JOIN registry_authority a
            WHERE i.organization=row_data.organization AND i.request_id=row_data.request_id::text),
            jsonb_build_object('state','withdrawn'))
    END
$$;
REVOKE ALL ON FUNCTION registry_source_install_status(registry_source_install) FROM PUBLIC,fp_registry_runtime;

-- The last verified index of every enabled source, with its refresh state. No rows for a key not admitted in org.
CREATE FUNCTION registry_source_catalog(org text, signing_issuer text, signing_key text, signing_pem text,
    deadline timestamptz)
RETURNS TABLE(name text, url text, fingerprint text, private_network boolean, serial bigint, index bytea,
    expired boolean, fetched_at text, refresh_state text, refresh_code text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT s.name,s.url,s.fingerprint,s.private_network,s.last_serial,i.index,i.expired,
        to_char(i.fetched_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),r.state,r.code
    FROM registry_source s LEFT JOIN registry_source_index i ON i.source=s.name
    LEFT JOIN registry_source_refresh r ON r.source=s.name
    WHERE s.enabled AND registry_source_install_signer(org,signing_issuer,signing_key,signing_pem,deadline)
    ORDER BY s.name
$$;

-- The organization's state for the Available view: generation, trust, installed releases, plugins with an approval
-- that is not the active release (an installation or change in progress, or one that did not complete) or a
-- confirmed source installation still fetching, and its source installations, newest first. NULL for a key not admitted in org.
CREATE FUNCTION registry_source_install_state(org text, signing_issuer text, signing_key text, signing_pem text,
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
            UNION SELECT plugin FROM registry_source_install WHERE organization=org AND state='fetching') busy),'[]'::jsonb),
        'requests',coalesce((SELECT jsonb_agg(registry_source_install_status(r) ORDER BY r.created_at DESC)
            FROM (SELECT * FROM registry_source_install WHERE organization=org ORDER BY created_at DESC LIMIT 50) r),
            '[]'::jsonb))
    FROM registry_authority a
    WHERE a.singleton AND registry_source_install_signer(org,signing_issuer,signing_key,signing_pem,deadline)
$$;

-- Queues a refresh of each enabled source whose last request is at least an hour old, or a minute while it has no
-- verified index. Returns the sources queued; NULL for a key not admitted in org.
CREATE FUNCTION registry_request_source_refresh(org text, actor_id uuid, signing_issuer text, signing_key text,
    signing_pem text, deadline timestamptz) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    queued jsonb;
BEGIN
    IF NOT registry_source_install_signer(org,signing_issuer,signing_key,signing_pem,deadline) THEN RETURN NULL; END IF;
    WITH due AS (
        SELECT s.name FROM registry_source s LEFT JOIN registry_source_refresh r ON r.source=s.name
        WHERE s.enabled AND (r.source IS NULL OR (r.state IN ('done','refused') AND r.requested_at <= clock_timestamp()
            - CASE WHEN r.state='done' AND EXISTS (SELECT FROM registry_source_index i WHERE i.source=s.name)
                THEN interval '1 hour' ELSE interval '1 minute' END))
        FOR UPDATE OF s SKIP LOCKED
    ), saved AS (
        INSERT INTO registry_source_refresh AS r (source,state,requested_by)
        SELECT name,'queued',actor_id FROM due
        ON CONFLICT (source) DO UPDATE SET state='queued',code=NULL,requested_at=clock_timestamp(),
            requested_by=excluded.requested_by,attempts=0,lease_until=NULL,completed_at=NULL
        RETURNING r.source
    )
    SELECT coalesce(jsonb_agg(source ORDER BY source),'[]'::jsonb) INTO queued FROM saved;
    RETURN jsonb_build_object('queued',queued);
END;
$$;

-- The manifest the source index names for an install review: its bytes once fetched, or the refusal; queues a
-- download the first time. A transient failure is retried after a minute. ('denied', NULL, NULL) for a key not
-- admitted in org.
CREATE FUNCTION registry_review_source_manifest(org text, signing_issuer text, signing_key text, signing_pem text,
    deadline timestamptz, source_name text, plugin_id text, release text, manifest_digest text)
RETURNS TABLE(state text, code text, manifest bytea)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
#variable_conflict use_column
DECLARE
    current registry_source_manifest%ROWTYPE;
BEGIN
    IF NOT registry_source_install_signer(org,signing_issuer,signing_key,signing_pem,deadline) THEN
        RETURN QUERY SELECT 'denied'::text,NULL::text,NULL::bytea; RETURN;
    END IF;
    IF NOT EXISTS (SELECT FROM registry_source s WHERE s.name=source_name AND s.enabled) THEN
        RETURN QUERY SELECT 'refused'::text,'SOURCE_DISABLED'::text,NULL::bytea; RETURN;
    END IF;
    INSERT INTO registry_source_manifest (source,digest,plugin,version,state)
        VALUES (source_name,manifest_digest,plugin_id,release,'queued') ON CONFLICT DO NOTHING;
    UPDATE registry_source_manifest m SET state='queued',code=NULL,attempts=0,lease_until=NULL,
        requested_at=clock_timestamp()
    WHERE m.source=source_name AND m.digest=manifest_digest AND m.state='refused'
        AND m.code IN ('SOURCE_UNAVAILABLE','STORAGE_UNAVAILABLE','CATALOG_UNAVAILABLE')
        AND m.requested_at <= clock_timestamp() - interval '1 minute';
    SELECT * INTO current FROM registry_source_manifest m WHERE m.source=source_name AND m.digest=manifest_digest;
    RETURN QUERY SELECT current.state,current.code,current.manifest;
END;
$$;

-- Records a confirmed installation or upgrade and its fetch job in one transaction. The service has verified the
-- selection against the source's stored index, the reviewed manifest against trust, and the grants and inputs
-- against that manifest. command is the confirmation as replayed; inputs is [{reference, encapsulated, ciphertext}]
-- with base64 fields.
CREATE FUNCTION registry_record_source_install(org text, actor_id uuid, request uuid, command jsonb, inputs jsonb,
    source_name text, plugin_id text, release text, arch text, candidate_key text, operation text, runtime_target text,
    expected bigint, signing_issuer text, signing_key text, signing_pem text, deadline timestamptz) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    existing registry_source_install%ROWTYPE;
    revision bigint;
    sealed bigint;
BEGIN
    PERFORM FROM registry_controller_key WHERE organization=org AND issuer=signing_issuer AND key_id=signing_key
        AND public_key=signing_pem AND allow_catalog_admin AND NOT withdrawn FOR SHARE;
    IF NOT FOUND OR NOT registry_source_install_signer(org,signing_issuer,signing_key,signing_pem,deadline) THEN
        RETURN jsonb_build_object('code','ACCESS_DENIED');
    END IF;
    IF operation NOT IN ('install','upgrade') OR jsonb_typeof(inputs)<>'array' THEN
        RETURN jsonb_build_object('code','INVALID_REQUEST');
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('source-install/'||request::text,0));
    SELECT * INTO existing FROM registry_source_install WHERE request_id=request;
    IF FOUND THEN
        IF existing.organization=org AND existing.actor=actor_id AND existing.command=command THEN
            RETURN jsonb_build_object('requestId',request,'accepted',true);
        END IF;
        RETURN jsonb_build_object('code','IDEMPOTENCY_CONFLICT');
    END IF;
    IF EXISTS (SELECT FROM registry_install_receipt WHERE request_id=request)
        OR EXISTS (SELECT FROM registry_intent WHERE organization=org AND request_id=request::text)
        OR EXISTS (SELECT FROM registry_fetch_job WHERE id=request) THEN
        RETURN jsonb_build_object('code','IDEMPOTENCY_CONFLICT');
    END IF;
    PERFORM FROM registry_source WHERE name=source_name AND enabled FOR SHARE;
    IF NOT FOUND THEN RETURN jsonb_build_object('code','SOURCE_DISABLED'); END IF;
    INSERT INTO registry_organization VALUES (org,0) ON CONFLICT DO NOTHING;
    SELECT generation INTO revision FROM registry_organization WHERE organization=org FOR UPDATE;
    IF revision<>expected THEN RETURN jsonb_build_object('code','STALE_GENERATION'); END IF;
    IF EXISTS (SELECT FROM registry_source_install WHERE organization=org AND plugin=plugin_id AND state='fetching')
        OR (operation='install' AND (EXISTS (SELECT FROM registry_intent WHERE organization=org AND plugin=plugin_id)
            OR EXISTS (SELECT FROM registry_approval WHERE organization=org AND plugin=plugin_id)))
        OR (operation='upgrade' AND NOT EXISTS (SELECT FROM registry_eligible_activation
            WHERE organization=org AND plugin=plugin_id AND architecture=arch AND candidate<>candidate_key))
    THEN
        RETURN jsonb_build_object('code','OPERATION_CONFLICT');
    END IF;
    SELECT coalesce(sum(octet_length(decode(item->>'ciphertext','base64'))),0) INTO sealed
        FROM jsonb_array_elements(inputs) item;
    IF sealed > 65536 THEN RETURN jsonb_build_object('code','INPUT_TOO_LARGE'); END IF;
    INSERT INTO registry_source_install (organization,request_id,actor,operation,source,plugin,version,architecture,
        candidate,command,target,signing_issuer,signing_key,signing_pem,state)
    VALUES (org,request,actor_id,operation,source_name,plugin_id,release,arch,candidate_key,command,runtime_target,
        signing_issuer,signing_key,signing_pem,'fetching');
    INSERT INTO registry_pending_input (organization,request_id,reference,encapsulated,ciphertext)
    SELECT org,request,item->>'reference',decode(item->>'encapsulated','base64'),decode(item->>'ciphertext','base64')
        FROM jsonb_array_elements(inputs) item;
    INSERT INTO registry_fetch_job (id,source,plugin,version,architecture,state,created_by)
        VALUES (request,source_name,plugin_id,release,arch,'queued',actor_id::text);
    INSERT INTO registry_journal(operator,action,subject) VALUES (actor_id::text,'source-'||operation,
        org||'/'||plugin_id||'/'||release||'/'||arch||' '||source_name||' '||request::text);
    RETURN jsonb_build_object('requestId',request,'accepted',true);
END;
$$;

-- Fetcher: claims the oldest queued refresh, or one whose fetcher stopped renewing its lease.
CREATE FUNCTION registry_claim_source_refresh(lease_seconds integer)
RETURNS TABLE(source text, url text, fingerprint text, private_network boolean, last_serial bigint, attempts integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
#variable_conflict use_column
DECLARE
    claimed text;
BEGIN
    IF lease_seconds NOT BETWEEN 5 AND 600 OR pg_is_in_recovery() THEN RETURN; END IF;
    SELECT r.source INTO claimed FROM registry_source_refresh r JOIN registry_source s ON s.name=r.source
    WHERE s.enabled AND (r.state='queued' OR (r.state='refreshing' AND r.lease_until<=clock_timestamp()))
    ORDER BY r.requested_at LIMIT 1 FOR UPDATE OF r SKIP LOCKED;
    IF claimed IS NULL THEN RETURN; END IF;
    UPDATE registry_source_refresh r SET state='refreshing',attempts=r.attempts+1,
        lease_until=clock_timestamp()+make_interval(secs=>lease_seconds) WHERE r.source=claimed;
    RETURN QUERY SELECT s.name,s.url,s.fingerprint,s.private_network,s.last_serial,r.attempts
        FROM registry_source s JOIN registry_source_refresh r ON r.source=s.name WHERE s.name=claimed;
END;
$$;

-- Fetcher: keeps a verified index as the source's last verified index, as `catalog source refresh` does, provided the
-- source's location and key are still the ones it was fetched for and the serial does not go back.
CREATE FUNCTION registry_store_source_index(source_name text, attempt integer, fetched_url text, fetched_key text,
    accepted_serial bigint, index_digest text, index_expired boolean, index_bytes bytea) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    current registry_source%ROWTYPE;
BEGIN
    PERFORM FROM registry_source_refresh WHERE source=source_name AND state='refreshing' AND attempts=attempt FOR UPDATE;
    IF NOT FOUND THEN RETURN 'LEASE_LOST'; END IF;
    SELECT * INTO current FROM registry_source WHERE name=source_name FOR UPDATE;
    IF current.url<>fetched_url OR current.fingerprint<>fetched_key THEN
        UPDATE registry_source_refresh SET state='refused',code='SOURCE_CONFLICT',lease_until=NULL,
            completed_at=clock_timestamp() WHERE source=source_name;
        RETURN 'SOURCE_CONFLICT';
    END IF;
    IF current.last_serial > accepted_serial THEN
        UPDATE registry_source_refresh SET state='refused',code='INDEX_ROLLBACK',lease_until=NULL,
            completed_at=clock_timestamp() WHERE source=source_name;
        RETURN 'INDEX_ROLLBACK';
    END IF;
    INSERT INTO registry_source_index (source,serial,digest,expired,index)
        VALUES (source_name,accepted_serial,index_digest,index_expired,index_bytes)
    ON CONFLICT (source) DO UPDATE SET serial=excluded.serial,digest=excluded.digest,expired=excluded.expired,
        index=excluded.index,fetched_at=clock_timestamp();
    UPDATE registry_source SET last_serial=accepted_serial WHERE name=source_name;
    UPDATE registry_source_refresh SET state='done',lease_until=NULL,completed_at=clock_timestamp()
        WHERE source=source_name;
    INSERT INTO registry_journal(operator,action,subject) SELECT requested_by::text,'source-refresh',
        source_name||' '||accepted_serial||' '||index_digest FROM registry_source_refresh WHERE source=source_name;
    RETURN 'STORED';
END;
$$;

-- Fetcher: ends a refresh with a stable code. The previous verified index is kept.
CREATE FUNCTION registry_refuse_source_refresh(source_name text, attempt integer, failure text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    IF failure !~ '^[A-Z][A-Z_]{0,63}$' THEN RETURN false; END IF;
    UPDATE registry_source_refresh SET state='refused',code=failure,lease_until=NULL,completed_at=clock_timestamp()
    WHERE source=source_name AND state='refreshing' AND attempts=attempt;
    RETURN FOUND;
END;
$$;

-- Fetcher: claims the oldest queued manifest download with the source's stored index.
CREATE FUNCTION registry_claim_source_manifest(lease_seconds integer)
RETURNS TABLE(source text, digest text, plugin text, version text, url text, fingerprint text,
    private_network boolean, index bytea, serial bigint, attempts integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
#variable_conflict use_column
DECLARE
    claimed_source text;
    claimed_digest text;
BEGIN
    IF lease_seconds NOT BETWEEN 5 AND 600 OR pg_is_in_recovery() THEN RETURN; END IF;
    SELECT m.source,m.digest INTO claimed_source,claimed_digest FROM registry_source_manifest m
        JOIN registry_source s ON s.name=m.source
    WHERE s.enabled AND (m.state='queued' OR (m.state='fetching' AND m.lease_until<=clock_timestamp()))
    ORDER BY m.requested_at LIMIT 1 FOR UPDATE OF m SKIP LOCKED;
    IF claimed_source IS NULL THEN RETURN; END IF;
    UPDATE registry_source_manifest m SET state='fetching',attempts=m.attempts+1,
        lease_until=clock_timestamp()+make_interval(secs=>lease_seconds)
    WHERE m.source=claimed_source AND m.digest=claimed_digest;
    RETURN QUERY SELECT m.source,m.digest,m.plugin,m.version,s.url,s.fingerprint,s.private_network,i.index,i.serial,
        m.attempts
    FROM registry_source_manifest m JOIN registry_source s ON s.name=m.source
    LEFT JOIN registry_source_index i ON i.source=m.source
    WHERE m.source=claimed_source AND m.digest=claimed_digest;
END;
$$;

-- Fetcher: keeps the downloaded manifest bytes, whose digest the fetcher checked, or a stable refusal.
CREATE FUNCTION registry_finish_source_manifest(source_name text, manifest_digest text, attempt integer,
    manifest_bytes bytea, failure text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    IF (manifest_bytes IS NULL) = (failure IS NULL) OR failure !~ '^[A-Z][A-Z_]{0,63}$' THEN RETURN false; END IF;
    UPDATE registry_source_manifest SET state=CASE WHEN failure IS NULL THEN 'fetched' ELSE 'refused' END,
        code=failure,manifest=manifest_bytes,lease_until=NULL
    WHERE source=source_name AND digest=manifest_digest AND state='fetching' AND attempts=attempt;
    RETURN FOUND;
END;
$$;

-- Fetcher: source installations whose fetch job finished.
CREATE FUNCTION registry_finished_source_installs()
RETURNS TABLE(organization text, request_id uuid, job_state text, job_code text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT s.organization,s.request_id,coalesce(j.state,'refused'),CASE WHEN j.id IS NULL THEN 'SOURCE_UNKNOWN' ELSE j.code END
    FROM registry_source_install s LEFT JOIN registry_fetch_job j ON j.id=s.request_id
    WHERE s.state='fetching' AND (j.id IS NULL OR j.state IN ('staged','refused'))
    ORDER BY s.created_at LIMIT 16
$$;

-- Fetcher: what continuing a staged source installation needs, in the shape of the Shell install's state:
-- plugin, manifest, workloads, generations, trust, the release it replaces and the other active releases.
CREATE FUNCTION registry_source_install_continuation(org text, request uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    claim registry_source_install%ROWTYPE;
    job registry_fetch_job%ROWTYPE;
    c registry_candidate%ROWTYPE;
    a registry_authority%ROWTYPE;
BEGIN
    SELECT * INTO claim FROM registry_source_install WHERE organization=org AND request_id=request;
    IF NOT FOUND OR claim.state<>'fetching' OR pg_is_in_recovery() THEN RETURN jsonb_build_object('code','LEASE_LOST'); END IF;
    SELECT * INTO job FROM registry_fetch_job WHERE id=request;
    IF NOT FOUND OR job.state<>'staged' THEN RETURN jsonb_build_object('code','LEASE_LOST'); END IF;
    IF job.candidate<>claim.candidate THEN RETURN jsonb_build_object('code','ARTIFACT_MISMATCH'); END IF;
    IF NOT EXISTS (SELECT FROM registry_controller_key WHERE organization=org AND issuer=claim.signing_issuer
        AND key_id=claim.signing_key AND public_key=claim.signing_pem AND allow_catalog_admin AND NOT withdrawn) THEN
        RETURN jsonb_build_object('code','ACCESS_DENIED');
    END IF;
    SELECT * INTO c FROM registry_candidate WHERE digest=claim.candidate AND architecture=claim.architecture;
    IF NOT FOUND THEN RETURN jsonb_build_object('code','CANDIDATE_UNKNOWN'); END IF;
    SELECT * INTO a FROM registry_authority WHERE singleton;
    RETURN jsonb_build_object('plugin',c.plugin,'candidate',c.digest,'architecture',c.architecture,
        'operation',claim.operation,'command',claim.command,'manifest',c.manifest,'workloads',c.workloads,
        'generation',coalesce((SELECT generation FROM registry_organization WHERE organization=org),0),
        'trustGeneration',a.generation,'trust',a.trust,
        'priorRelease',(SELECT jsonb_build_array(e.candidate,e.architecture,p.manifest)
            FROM registry_eligible_activation e JOIN registry_candidate p ON p.digest=e.candidate AND p.architecture=e.architecture
            WHERE e.organization=org AND e.plugin=c.plugin),
        'active',coalesce((SELECT jsonb_agg(jsonb_build_array(p.digest,p.manifest))
            FROM registry_eligible_activation e JOIN registry_candidate p ON p.digest=e.candidate AND p.architecture=e.architecture
            WHERE e.organization=org AND e.plugin<>c.plugin AND e.architecture=c.architecture),'[]'::jsonb));
END;
$$;

-- Fetcher: records the organization admission, approval, intent, execution fence and install receipt of a staged
-- source installation, exactly as registry_save_browser_install does for a Shell install, once the fetcher built
-- the plan from registry_source_install_continuation at the current generations. The administrator's catalog key
-- must still be admitted.
CREATE FUNCTION registry_save_source_install(org text, request uuid, plan jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    claim registry_source_install%ROWTYPE;
    job registry_fetch_job%ROWTYPE;
    trust_revision bigint;
    revision bigint;
    receipt jsonb;
BEGIN
    SELECT * INTO claim FROM registry_source_install WHERE organization=org AND request_id=request FOR UPDATE;
    IF NOT FOUND OR claim.state<>'fetching' OR pg_is_in_recovery() THEN RETURN jsonb_build_object('code','LEASE_LOST'); END IF;
    SELECT * INTO job FROM registry_fetch_job WHERE id=request;
    IF NOT FOUND OR job.state<>'staged' THEN RETURN jsonb_build_object('code','LEASE_LOST'); END IF;
    IF job.candidate<>claim.candidate OR plan->>'candidate'<>claim.candidate OR plan->>'plugin'<>claim.plugin
        OR plan->>'architecture'<>claim.architecture OR plan->>'requestId'<>request::text OR plan->>'organization'<>org THEN
        RETURN jsonb_build_object('code','ARTIFACT_MISMATCH');
    END IF;
    PERFORM FROM registry_controller_key WHERE organization=org AND issuer=claim.signing_issuer AND key_id=claim.signing_key
        AND public_key=claim.signing_pem AND allow_catalog_admin AND NOT withdrawn FOR SHARE;
    IF NOT FOUND THEN RETURN jsonb_build_object('code','ACCESS_DENIED'); END IF;
    SELECT generation INTO trust_revision FROM registry_authority WHERE singleton FOR UPDATE;
    INSERT INTO registry_organization VALUES (org,0) ON CONFLICT DO NOTHING;
    SELECT generation INTO revision FROM registry_organization WHERE organization=org FOR UPDATE;
    IF (plan->>'generation')::bigint IS DISTINCT FROM revision+1
        OR (plan->>'trustGeneration')::bigint IS DISTINCT FROM trust_revision THEN
        RETURN jsonb_build_object('code','STALE_GENERATION');
    END IF;
    IF (claim.operation='install' AND (EXISTS (SELECT FROM registry_intent WHERE organization=org AND plugin=claim.plugin)
            OR EXISTS (SELECT FROM registry_approval WHERE organization=org AND plugin=claim.plugin)))
        OR (claim.operation='upgrade' AND NOT EXISTS (SELECT FROM registry_eligible_activation
            WHERE organization=org AND plugin=claim.plugin AND architecture=claim.architecture AND candidate<>claim.candidate))
    THEN
        RETURN jsonb_build_object('code','OPERATION_CONFLICT');
    END IF;
    INSERT INTO registry_admission VALUES (org,claim.candidate,claim.architecture,claim.actor) ON CONFLICT DO NOTHING;
    IF FOUND THEN
        INSERT INTO registry_journal(operator,action,subject)
            VALUES (claim.actor::text,'admit-package',org||'/'||claim.plugin||'/'||claim.candidate);
    END IF;
    IF claim.operation='upgrade' THEN
        INSERT INTO registry_release_transition VALUES (org,claim.plugin) ON CONFLICT DO NOTHING;
    END IF;
    INSERT INTO registry_approval VALUES (org,claim.plugin,claim.candidate,claim.architecture,trust_revision,
        plan->'grants',(claim.command->>'frontend')::boolean)
    ON CONFLICT (organization,plugin) DO UPDATE SET candidate=excluded.candidate,architecture=excluded.architecture,
        trust_generation=excluded.trust_generation,grants=excluded.grants,frontend=excluded.frontend;
    UPDATE registry_organization SET generation=revision+1 WHERE organization=org;
    INSERT INTO registry_intent VALUES (org,request::text,claim.plugin,claim.candidate,claim.architecture,revision+1,
        trust_revision,plan);
    INSERT INTO registry_execution_fence(organization,request_id,nonce) VALUES (org,request::text,gen_random_uuid());
    receipt := jsonb_build_object('candidate',claim.candidate,'architecture',claim.architecture,'generation',revision,
        'requestId',request::text,'grants',plan->'grants','frontend',(claim.command->>'frontend')::boolean);
    IF claim.target IS NOT NULL THEN receipt := receipt || jsonb_build_object('target',claim.target); END IF;
    IF claim.operation<>'install' THEN receipt := receipt || jsonb_build_object('operation',claim.operation); END IF;
    INSERT INTO registry_install_receipt VALUES (org,request,claim.actor,receipt);
    UPDATE registry_source_install SET state='approved',updated_at=clock_timestamp() WHERE organization=org AND request_id=request;
    INSERT INTO registry_journal(operator,action,subject) VALUES
        (claim.actor::text,CASE WHEN claim.operation='install' THEN 'approve' ELSE 'approve-'||claim.operation END,
            org||'/'||claim.plugin||'/'||claim.candidate),
        (claim.actor::text,'intent',request::text),
        (claim.actor::text,'prepare-execution',request::text);
    RETURN jsonb_build_object('requestId',request,'accepted',true);
END;
$$;

-- Fetcher: ends a source installation with a stable code and discards its sealed inputs.
CREATE FUNCTION registry_refuse_source_install(org text, request uuid, failure text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    IF failure IS NULL OR failure !~ '^[A-Z][A-Z_]{0,63}$' THEN RETURN false; END IF;
    UPDATE registry_source_install SET state='refused',code=failure,updated_at=clock_timestamp()
    WHERE organization=org AND request_id=request AND state='fetching';
    IF NOT FOUND THEN RETURN false; END IF;
    DELETE FROM registry_pending_input WHERE organization=org AND request_id=request;
    RETURN true;
END;
$$;

-- Controller: the sealed administrator inputs of the current fence of a source installation. Only the
-- organization's controller key (no activation, route or catalog flag) may take them. NULL when refused.
CREATE FUNCTION registry_take_pending_inputs(org text, operation text, fence text, runtime_target text,
    signing_issuer text, signing_key text, signing_pem text, deadline timestamptz) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    IF runtime_target NOT IN ('compose','kubernetes') OR pg_is_in_recovery() OR clock_timestamp()>=deadline THEN
        RETURN NULL;
    END IF;
    PERFORM FROM registry_controller_key WHERE issuer=signing_issuer AND organization=org AND key_id=signing_key
        AND public_key=signing_pem AND NOT withdrawn AND NOT allow_activation AND NOT allow_route_lookup
        AND NOT allow_catalog_admin;
    IF NOT FOUND THEN RETURN NULL; END IF;
    PERFORM FROM registry_execution_fence f JOIN registry_intent i USING (organization,request_id)
        JOIN registry_organization g ON g.organization=i.organization CROSS JOIN registry_authority a
        JOIN registry_source_install s ON s.organization=f.organization AND s.request_id::text=f.request_id
        WHERE f.organization=org AND f.request_id=operation AND f.nonce::text=fence AND s.target=runtime_target
          AND i.organization_generation=g.generation AND i.trust_generation=a.generation;
    IF NOT FOUND THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('target',runtime_target,'inputs',coalesce((SELECT jsonb_agg(jsonb_build_object(
            'pluginId',s.plugin,'reference',p.reference,'encapsulated',translate(encode(p.encapsulated,'base64'),E'\n',''),
            'ciphertext',translate(encode(p.ciphertext,'base64'),E'\n','')) ORDER BY p.reference)
        FROM registry_pending_input p JOIN registry_source_install s USING (organization,request_id)
        WHERE p.organization=org AND p.request_id::text=operation),'[]'::jsonb));
END;
$$;

-- Controller: deletes the sealed inputs it has written, for the same fence and key as registry_take_pending_inputs.
CREATE FUNCTION registry_delivered_pending_inputs(org text, operation text, fence text, runtime_target text,
    signing_issuer text, signing_key text, signing_pem text, deadline timestamptz) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    removed integer;
BEGIN
    IF registry_take_pending_inputs(org,operation,fence,runtime_target,signing_issuer,signing_key,signing_pem,deadline)
        IS NULL THEN RETURN NULL; END IF;
    DELETE FROM registry_pending_input WHERE organization=org AND request_id::text=operation;
    GET DIAGNOSTICS removed = ROW_COUNT;
    IF removed > 0 THEN
        INSERT INTO registry_journal(operator,action,subject)
            VALUES (signing_issuer,'deliver-inputs',org||'/'||operation||'/'||removed);
    END IF;
    RETURN jsonb_build_object('target',runtime_target,'delivered',removed);
END;
$$;

REVOKE ALL ON FUNCTION registry_source_catalog(text,text,text,text,timestamptz),
    registry_source_install_state(text,text,text,text,timestamptz),
    registry_request_source_refresh(text,uuid,text,text,text,timestamptz),
    registry_review_source_manifest(text,text,text,text,timestamptz,text,text,text,text),
    registry_record_source_install(text,uuid,uuid,jsonb,jsonb,text,text,text,text,text,text,text,bigint,text,text,text,timestamptz),
    registry_claim_source_refresh(integer),
    registry_store_source_index(text,integer,text,text,bigint,text,boolean,bytea),
    registry_refuse_source_refresh(text,integer,text),
    registry_claim_source_manifest(integer),
    registry_finish_source_manifest(text,text,integer,bytea,text),
    registry_finished_source_installs(),
    registry_source_install_continuation(text,uuid),
    registry_save_source_install(text,uuid,jsonb),
    registry_refuse_source_install(text,uuid,text),
    registry_take_pending_inputs(text,text,text,text,text,text,text,timestamptz),
    registry_delivered_pending_inputs(text,text,text,text,text,text,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry_source_catalog(text,text,text,text,timestamptz),
    registry_source_install_state(text,text,text,text,timestamptz),
    registry_request_source_refresh(text,uuid,text,text,text,timestamptz),
    registry_review_source_manifest(text,text,text,text,timestamptz,text,text,text,text),
    registry_record_source_install(text,uuid,uuid,jsonb,jsonb,text,text,text,text,text,text,text,bigint,text,text,text,timestamptz),
    registry_claim_source_refresh(integer),
    registry_store_source_index(text,integer,text,text,bigint,text,boolean,bytea),
    registry_refuse_source_refresh(text,integer,text),
    registry_claim_source_manifest(integer),
    registry_finish_source_manifest(text,text,integer,bytea,text),
    registry_finished_source_installs(),
    registry_source_install_continuation(text,uuid),
    registry_save_source_install(text,uuid,jsonb),
    registry_refuse_source_install(text,uuid,text),
    registry_take_pending_inputs(text,text,text,text,text,text,text,timestamptz),
    registry_delivered_pending_inputs(text,text,text,text,text,text,text,timestamptz) TO fp_registry_runtime;

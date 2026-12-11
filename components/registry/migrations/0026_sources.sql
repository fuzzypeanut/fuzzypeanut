-- Sources, their last verified index and fetch jobs (PRD 0031 increment 2, contracts/sources/v1.md).
-- The operator manages sources and requests fetches as the migration role. The fetcher runs as the runtime role
-- and reaches these tables only through the functions below.
CREATE TABLE registry_source (
    name text PRIMARY KEY CHECK (name ~ '^[a-z][a-z0-9]*(-[a-z0-9]+)*$' AND length(name) <= 63),
    url text NOT NULL UNIQUE CHECK (length(url) <= 256),
    fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
    enabled boolean NOT NULL DEFAULT true,
    private_network boolean NOT NULL DEFAULT false,
    added_by text NOT NULL DEFAULT session_user,
    added_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    last_serial bigint CHECK (last_serial >= 0)
);
CREATE TABLE registry_source_index (
    source text PRIMARY KEY REFERENCES registry_source ON DELETE CASCADE,
    serial bigint NOT NULL CHECK (serial >= 0),
    digest text NOT NULL CHECK (digest ~ '^sha256:[0-9a-f]{64}$'),
    expired boolean NOT NULL,
    index bytea NOT NULL CHECK (octet_length(index) <= 4194304),
    fetched_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE registry_fetch_job (
    id uuid PRIMARY KEY,
    source text NOT NULL REFERENCES registry_source ON DELETE CASCADE,
    plugin text NOT NULL,
    version text NOT NULL,
    architecture text NOT NULL CHECK (architecture IN ('amd64','arm64')),
    state text NOT NULL CHECK (state IN ('queued','fetching','staged','refused')),
    code text CHECK (code ~ '^[A-Z][A-Z_]{0,63}$'),
    candidate text,
    bytes_done bigint NOT NULL DEFAULT 0 CHECK (bytes_done >= 0),
    bytes_total bigint CHECK (bytes_total >= 0),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    lease_until timestamptz,
    created_by text NOT NULL DEFAULT session_user,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK ((state = 'staged') = (candidate IS NOT NULL)),
    CHECK ((state = 'refused') = (code IS NOT NULL))
);
CREATE INDEX registry_fetch_job_pending ON registry_fetch_job (created_at) WHERE state IN ('queued','fetching');
REVOKE ALL ON registry_source,registry_source_index,registry_fetch_job FROM PUBLIC,fp_registry_runtime;

-- Publisher trust as the fetcher verifies manifests against it. Public keys only.
CREATE FUNCTION registry_fetch_trust() RETURNS TABLE(generation bigint, trust jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT a.generation,a.trust FROM registry_authority a WHERE a.singleton AND NOT pg_is_in_recovery()
$$;

-- Claims the oldest runnable job of an enabled source for lease_seconds. A job whose fetcher stopped renewing
-- its lease is claimed again and resumes. attempts fences every later call to the claim it was returned by.
CREATE FUNCTION registry_claim_fetch_job(lease_seconds integer)
RETURNS TABLE(id uuid, source text, url text, fingerprint text, private_network boolean, plugin text,
    version text, architecture text, index bytea, serial bigint, attempts integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
#variable_conflict use_column
DECLARE
    claimed uuid;
BEGIN
    IF lease_seconds NOT BETWEEN 5 AND 600 OR pg_is_in_recovery() THEN RETURN; END IF;
    SELECT j.id INTO claimed FROM registry_fetch_job j JOIN registry_source s ON s.name=j.source
    WHERE s.enabled AND ((j.state='queued' AND (j.lease_until IS NULL OR j.lease_until<=clock_timestamp()))
        OR (j.state='fetching' AND j.lease_until<=clock_timestamp()))
    ORDER BY j.created_at,j.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED;
    IF claimed IS NULL THEN RETURN; END IF;
    UPDATE registry_fetch_job j SET state='fetching',attempts=j.attempts+1,updated_at=clock_timestamp(),
        lease_until=clock_timestamp()+make_interval(secs=>lease_seconds) WHERE j.id=claimed;
    RETURN QUERY SELECT j.id,j.source,s.url,s.fingerprint,s.private_network,j.plugin,j.version,j.architecture,
        i.index,i.serial,j.attempts
    FROM registry_fetch_job j JOIN registry_source s ON s.name=j.source
    LEFT JOIN registry_source_index i ON i.source=j.source WHERE j.id=claimed;
END;
$$;

-- Renews the lease and records progress. False when the claim is no longer this caller's.
CREATE FUNCTION registry_fetch_heartbeat(job uuid, attempt integer, done bigint, total bigint, lease_seconds integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    IF lease_seconds NOT BETWEEN 5 AND 600 OR done < 0 OR total < 0 THEN RETURN false; END IF;
    UPDATE registry_fetch_job SET bytes_done=done,bytes_total=total,updated_at=clock_timestamp(),
        lease_until=clock_timestamp()+make_interval(secs=>lease_seconds)
    WHERE id=job AND state='fetching' AND attempts=attempt;
    RETURN FOUND;
END;
$$;

-- Ends a claim with a stable refusal code. The fetcher has already removed the job's files.
CREATE FUNCTION registry_refuse_fetch(job uuid, attempt integer, failure text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    IF failure !~ '^[A-Z][A-Z_]{0,63}$' THEN RETURN false; END IF;
    UPDATE registry_fetch_job SET state='refused',code=failure,lease_until=NULL,updated_at=clock_timestamp()
    WHERE id=job AND state='fetching' AND attempts=attempt;
    RETURN FOUND;
END;
$$;

-- Returns a job whose source was unreachable to the queue after delay_seconds, keeping its partial downloads,
-- or refuses it once it has had max_attempts claims.
CREATE FUNCTION registry_retry_fetch(job uuid, attempt integer, failure text, delay_seconds integer, max_attempts integer)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    IF failure !~ '^[A-Z][A-Z_]{0,63}$' OR delay_seconds NOT BETWEEN 0 AND 3600 THEN RETURN 'LEASE_LOST'; END IF;
    UPDATE registry_fetch_job SET state='refused',code=failure,lease_until=NULL,updated_at=clock_timestamp()
    WHERE id=job AND state='fetching' AND attempts=attempt AND attempts>=max_attempts;
    IF FOUND THEN RETURN 'refused'; END IF;
    UPDATE registry_fetch_job SET state='queued',updated_at=clock_timestamp(),
        lease_until=clock_timestamp()+make_interval(secs=>delay_seconds)
    WHERE id=job AND state='fetching' AND attempts=attempt;
    IF FOUND THEN RETURN 'queued'; END IF;
    RETURN 'LEASE_LOST';
END;
$$;

-- True when another package already owns this plugin version, checked before any image is downloaded.
CREATE FUNCTION registry_fetch_version_taken(plugin_id text, release_version text, candidate_key text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT EXISTS (SELECT FROM registry_version
        WHERE plugin=plugin_id AND version_precedence=release_version AND digest<>candidate_key)
$$;

-- Records a verified package whose blobs are already in the package store, through the same staging path as
-- `catalog stage`, and completes the job.
CREATE FUNCTION registry_stage_fetched_package(job uuid, attempt integer, expected bigint, candidate_key text,
    arch text, plugin_id text, release_version text, package_manifest jsonb, workload_images jsonb)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    claim registry_fetch_job%ROWTYPE;
    outcome text;
BEGIN
    SELECT * INTO claim FROM registry_fetch_job WHERE id=job FOR UPDATE;
    IF NOT FOUND OR claim.state<>'fetching' OR claim.attempts<>attempt OR pg_is_in_recovery() THEN
        RETURN 'LEASE_LOST';
    END IF;
    IF claim.plugin<>plugin_id OR claim.architecture<>arch THEN RETURN 'ARTIFACT_MISMATCH'; END IF;
    outcome := registry_stage_verified_package(expected,candidate_key,arch,plugin_id,release_version,
        package_manifest,workload_images);
    IF outcome NOT IN ('STAGED','CURRENT') THEN RETURN outcome; END IF;
    UPDATE registry_fetch_job SET state='staged',candidate=candidate_key,lease_until=NULL,
        bytes_done=coalesce(bytes_total,bytes_done),updated_at=clock_timestamp() WHERE id=job;
    INSERT INTO registry_journal(operator,action,subject)
        VALUES (claim.created_by,'source-stage',claim.source||'/'||plugin_id||'/'||candidate_key);
    RETURN outcome;
END;
$$;

REVOKE ALL ON FUNCTION registry_fetch_trust(),registry_claim_fetch_job(integer),
    registry_fetch_heartbeat(uuid,integer,bigint,bigint,integer),registry_refuse_fetch(uuid,integer,text),
    registry_retry_fetch(uuid,integer,text,integer,integer),registry_fetch_version_taken(text,text,text),
    registry_stage_fetched_package(uuid,integer,bigint,text,text,text,text,jsonb,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry_fetch_trust(),registry_claim_fetch_job(integer),
    registry_fetch_heartbeat(uuid,integer,bigint,bigint,integer),registry_refuse_fetch(uuid,integer,text),
    registry_retry_fetch(uuid,integer,text,integer,integer),registry_fetch_version_taken(text,text,text),
    registry_stage_fetched_package(uuid,integer,bigint,text,text,text,text,jsonb,jsonb) TO fp_registry_runtime;

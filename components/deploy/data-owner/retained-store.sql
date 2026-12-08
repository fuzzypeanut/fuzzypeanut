-- Install as the owner of this application's database. This adapter is for
-- data stored in this scope-rooted collection. Other stores need their own
-- verified owner operation.
CREATE SCHEMA fp_retained;
REVOKE ALL ON SCHEMA fp_retained FROM PUBLIC;

CREATE TABLE fp_retained.scope (
    organization text NOT NULL,
    plugin text NOT NULL,
    scope_id text NOT NULL,
    held boolean NOT NULL DEFAULT false,
    deleted_by text,
    PRIMARY KEY (organization,plugin,scope_id)
);
CREATE TABLE fp_retained.record (
    organization text NOT NULL,
    plugin text NOT NULL,
    scope_id text NOT NULL,
    record_id text NOT NULL,
    content jsonb NOT NULL,
    PRIMARY KEY (organization,plugin,scope_id,record_id),
    FOREIGN KEY (organization,plugin,scope_id) REFERENCES fp_retained.scope
);
CREATE TABLE fp_retained.purge_grant (
    plan_hash text PRIMARY KEY CHECK (plan_hash ~ '^[A-Za-z0-9_-]{43}$'),
    organization text NOT NULL,
    plugin text NOT NULL,
    scope_id text NOT NULL,
    approved_by name NOT NULL DEFAULT session_user,
    approved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    completed_at timestamptz,
    completed_by name,
    removed bigint,
    FOREIGN KEY (organization,plugin,scope_id) REFERENCES fp_retained.scope
);
REVOKE ALL ON ALL TABLES IN SCHEMA fp_retained FROM PUBLIC;

-- Scope retirement and insertion take the same lock. Old credentials cannot
-- repopulate a retired scope if the application is later reinstalled.
CREATE FUNCTION fp_retained.require_active_scope() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    PERFORM 1 FROM fp_retained.scope
      WHERE organization=NEW.organization AND plugin=NEW.plugin AND scope_id=NEW.scope_id
        AND deleted_by IS NULL FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'retired or missing storage scope'; END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION fp_retained.require_active_scope() FROM PUBLIC;
CREATE TRIGGER require_active_scope BEFORE INSERT OR UPDATE ON fp_retained.record
    FOR EACH ROW EXECUTE FUNCTION fp_retained.require_active_scope();

-- Grant EXECUTE only to the independent owner maintenance login. It needs
-- no table grants and cannot approve operations or change holds.
CREATE FUNCTION fp_retained.purge(plan text, org text, app text, namespace text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    grant_row fp_retained.purge_grant%ROWTYPE;
    hold boolean;
    prior text;
    removed_rows bigint;
BEGIN
    SELECT * INTO grant_row FROM fp_retained.purge_grant WHERE plan_hash=plan FOR UPDATE;
    IF NOT FOUND OR (grant_row.organization,grant_row.plugin,grant_row.scope_id)
        IS DISTINCT FROM (org,app,namespace) THEN
        RAISE EXCEPTION 'purge scope or owner authorization denied';
    END IF;
    SELECT held,deleted_by INTO STRICT hold,prior FROM fp_retained.scope
        WHERE organization=org AND plugin=app AND scope_id=namespace FOR UPDATE;
    IF grant_row.completed_at IS NOT NULL THEN
        IF prior IS DISTINCT FROM plan OR EXISTS (
            SELECT 1 FROM fp_retained.record WHERE organization=org AND plugin=app AND scope_id=namespace
        ) THEN RAISE EXCEPTION 'completed purge failed verification'; END IF;
        RETURN 'fp.retained-purge.v1/deleted/' || plan;
    END IF;
    IF hold OR prior IS NOT NULL THEN RAISE EXCEPTION 'scope held or already retired'; END IF;
    DELETE FROM fp_retained.record WHERE organization=org AND plugin=app AND scope_id=namespace;
    GET DIAGNOSTICS removed_rows=ROW_COUNT;
    IF EXISTS (SELECT 1 FROM fp_retained.record WHERE organization=org AND plugin=app AND scope_id=namespace)
        THEN RAISE EXCEPTION 'purge did not remove the complete scope'; END IF;
    UPDATE fp_retained.scope SET deleted_by=plan WHERE organization=org AND plugin=app AND scope_id=namespace;
    UPDATE fp_retained.purge_grant SET completed_at=clock_timestamp(),completed_by=session_user,removed=removed_rows
        WHERE plan_hash=plan;
    RETURN 'fp.retained-purge.v1/deleted/' || plan;
END;
$$;
REVOKE ALL ON FUNCTION fp_retained.purge(text,text,text,text) FROM PUBLIC;

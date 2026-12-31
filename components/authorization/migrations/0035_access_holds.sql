-- PRD 0103: whether a member's access to an application lasted without a break, for what must end with that access.

-- An ended hold stays, so that the application is told "ended" however late it asks.
CREATE TABLE access_hold (
    hold_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id varchar(128) NOT NULL REFERENCES organization_policy(organization_id) ON DELETE CASCADE,
    plugin_id varchar(128) NOT NULL,
    action varchar(128) NOT NULL,
    route_id varchar(128) NOT NULL,
    capability_version varchar(128) NOT NULL,
    member_id uuid NOT NULL,
    -- Older data that was put back does not know what happened since. Then the installation's mark is another one.
    data_mark varchar(64) NOT NULL,
    -- How often Identity had disabled the account when the hold was opened.
    disabled_count bigint NOT NULL,
    opened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    ended_at timestamptz
);
CREATE UNIQUE INDEX access_hold_open ON access_hold(organization_id,plugin_id,action,route_id,capability_version,member_id)
    WHERE ended_at IS NULL;

-- Policies that the service has not yet compared with the holds of all applications, in the order of their changes.
-- Every change of a policy inserts here while a hold is open, so VACUUM must not lock the table (0022). PostgreSQL keeps
-- large policies in a second table, which has the setting for itself.
CREATE TABLE access_hold_policy (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    organization_id varchar(128) NOT NULL REFERENCES organization_policy(organization_id) ON DELETE CASCADE,
    snapshot jsonb NOT NULL
) WITH (vacuum_truncate = false, toast.vacuum_truncate = false);
CREATE INDEX access_hold_policy_organization ON access_hold_policy(organization_id,id);

REVOKE ALL ON access_hold,access_hold_policy FROM PUBLIC,fp_authorization_runtime;
GRANT SELECT,INSERT,UPDATE(ended_at) ON access_hold TO fp_authorization_runtime;
GRANT SELECT,DELETE ON access_hold_policy TO fp_authorization_runtime;

-- Every way to change a policy, also the operator's. In the transaction of the change. The search for open holds must
-- see one that was opened while the change waited for the lock. It does with "read committed", which every transaction
-- here uses, and would not with "repeatable read".
CREATE FUNCTION keep_policy_for_holds() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    INSERT INTO access_hold_policy(organization_id,snapshot) SELECT NEW.organization_id,NEW.snapshot
        WHERE EXISTS (SELECT FROM access_hold WHERE organization_id=NEW.organization_id AND ended_at IS NULL);
    RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION keep_policy_for_holds() FROM PUBLIC,fp_authorization_runtime;
CREATE TRIGGER keep_policy_for_holds AFTER UPDATE OF snapshot ON organization_policy FOR EACH ROW
    WHEN (OLD.snapshot IS DISTINCT FROM NEW.snapshot) EXECUTE FUNCTION keep_policy_for_holds();

-- The policy now. No change to it can commit, and nobody else can compare holds, until the caller's transaction ends.
CREATE FUNCTION lock_policy_for_holds(org text) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    SELECT snapshot FROM organization_policy WHERE organization_id=org FOR NO KEY UPDATE
$$;
REVOKE ALL ON FUNCTION lock_policy_for_holds(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lock_policy_for_holds(text) TO fp_authorization_runtime;

-- When the data of an application is purged (PRD 0102), nothing is left that could depend on a hold. The Registry refuses
-- a new installation until Authorization has confirmed the purge, and apply_permission_event holds the lock on the policy.
-- So every hold of the application here belongs to the purged data. Kept policies stay, because other applications may
-- still have to be compared with them.
CREATE FUNCTION purge_access_holds() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    DELETE FROM access_hold WHERE organization_id=NEW.organization_id AND plugin_id=NEW.plugin_id;
    RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION purge_access_holds() FROM PUBLIC,fp_authorization_runtime;
CREATE TRIGGER purge_access_holds AFTER INSERT ON permission_event FOR EACH ROW
    WHEN (NEW.kind='purged') EXECUTE FUNCTION purge_access_holds();

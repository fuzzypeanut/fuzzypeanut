-- PRD 0103 with PRD 0102: when the data of an application is purged, nothing is left that could depend on a hold.
-- Needs permission_event (0025), so it can only be merged after 0102.
--
-- The Registry refuses a new installation until Authorization has confirmed the purge, and apply_permission_event holds
-- the lock on the policy. So every hold of the application here belongs to the purged data. Kept policies stay, because
-- other applications may still have to be compared with them.
CREATE FUNCTION purge_access_holds() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    DELETE FROM access_hold WHERE organization_id=NEW.organization_id AND plugin_id=NEW.plugin_id;
    RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION purge_access_holds() FROM PUBLIC,fp_authorization_runtime;
CREATE TRIGGER purge_access_holds AFTER INSERT ON permission_event FOR EACH ROW
    WHEN (NEW.kind='purged') EXECUTE FUNCTION purge_access_holds();

-- PRD 0103: how often an account was disabled, so that Authorization notices one that was disabled and enabled in between.
ALTER TABLE canonical_user ADD COLUMN disabled_count bigint NOT NULL DEFAULT 0;
UPDATE canonical_user SET disabled_count=1 WHERE NOT enabled;

CREATE FUNCTION count_disabling() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
    NEW.disabled_count := OLD.disabled_count+1;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION count_disabling() FROM PUBLIC,fp_identity_runtime;
CREATE TRIGGER count_disabling BEFORE UPDATE ON canonical_user FOR EACH ROW
    WHEN (OLD.enabled AND NOT NEW.enabled) EXECUTE FUNCTION count_disabling();

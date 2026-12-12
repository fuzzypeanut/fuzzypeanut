-- Owner decision 2026-12-12 (PRD 0031 increment 7): whenever an organization's generation advances, its other
-- installation intents whose plugin approval is unchanged move to the new generation in the same transaction, as
-- registry_carry_trust_forward does for trust. Installing, upgrading or withdrawing plugin B therefore leaves plugin
-- A's intent executable; an intent still becomes stale, and so fenced, when its own plugin's approval (release,
-- permissions, grants, frontend consent, inputs) is written or withdrawn in the advancing transaction.
--
-- Every writer of registry_approval and every advance of registry_organization.generation is covered by the two
-- triggers below, so no current or future function has to call the carry itself.

-- Records each approval written in this transaction, as [organization, plugin], in a transaction-local setting.
CREATE FUNCTION registry_note_approval_change() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    changed registry_approval%ROWTYPE;
BEGIN
    IF TG_OP='DELETE' THEN changed := OLD; ELSE changed := NEW; END IF;
    PERFORM set_config('fp_registry.approval_changes',
        (coalesce(nullif(current_setting('fp_registry.approval_changes',true),''),'[]')::jsonb
            || jsonb_build_array(jsonb_build_array(changed.organization,changed.plugin)))::text, true);
    IF TG_OP='UPDATE' AND (OLD.organization,OLD.plugin) IS DISTINCT FROM (NEW.organization,NEW.plugin) THEN
        PERFORM set_config('fp_registry.approval_changes',
            (current_setting('fp_registry.approval_changes')::jsonb
                || jsonb_build_array(jsonb_build_array(OLD.organization,OLD.plugin)))::text, true);
    END IF;
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION registry_note_approval_change() FROM PUBLIC,fp_registry_runtime;

CREATE TRIGGER registry_approval_changed AFTER INSERT OR UPDATE OR DELETE ON registry_approval
    FOR EACH ROW EXECUTE FUNCTION registry_note_approval_change();

-- Runs when the advancing transaction commits, after every approval it writes: carries the intents at the previous
-- generation of each plugin whose approval is unchanged and still names the intent's release. The organization row
-- stays locked by the advance, so concurrent advances of one organization are serialized.
CREATE FUNCTION registry_carry_organization_forward() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    changed jsonb := coalesce(nullif(current_setting('fp_registry.approval_changes',true),''),'[]')::jsonb;
BEGIN
    UPDATE registry_intent i SET organization_generation=NEW.generation,
        snapshot=jsonb_set(i.snapshot,'{generation}',to_jsonb(NEW.generation))
    WHERE i.organization=NEW.organization AND i.organization_generation=OLD.generation
        AND NOT changed @> jsonb_build_array(jsonb_build_array(i.organization,i.plugin))
        AND EXISTS (SELECT FROM registry_approval p WHERE p.organization=i.organization AND p.plugin=i.plugin
            AND p.candidate=i.candidate AND p.architecture=i.architecture)
        AND NOT EXISTS (SELECT FROM registry_intent n WHERE n.organization=i.organization AND n.plugin=i.plugin
            AND n.organization_generation=NEW.generation AND n.trust_generation=i.trust_generation);
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION registry_carry_organization_forward() FROM PUBLIC,fp_registry_runtime;

CREATE CONSTRAINT TRIGGER registry_organization_advanced AFTER UPDATE ON registry_organization
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.generation>OLD.generation)
    EXECUTE FUNCTION registry_carry_organization_forward();

-- PRD 0005 CardDAV conformance. Additive: existing contacts keep rendering exactly as before because a missing
-- source means "no submitted lines to preserve".
ALTER TABLE contact ADD COLUMN vcard_source jsonb CHECK (vcard_source IS NULL OR jsonb_typeof(vcard_source) = 'object');

-- A contact that changes owner, book or resource name (CardDAV MOVE) also records a deletion at its old location,
-- so clients syncing the old book see it leave.
CREATE OR REPLACE FUNCTION track_contact_dav_change() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    record contact;
    collection text;
    version bigint;
BEGIN
    IF TG_OP='UPDATE' AND (OLD.actor,coalesce(OLD.book_id::text,'personal'),coalesce(OLD.dav_name,OLD.id::text||'.vcf'))
        IS DISTINCT FROM (NEW.actor,coalesce(NEW.book_id::text,'personal'),coalesce(NEW.dav_name,NEW.id::text||'.vcf')) THEN
        collection := coalesce(OLD.book_id::text,'personal');
        INSERT INTO dav_book_clock(organization,owner,book,counter)
        VALUES(OLD.organization,OLD.actor,collection,1)
        ON CONFLICT(organization,owner,book) DO UPDATE SET counter=dav_book_clock.counter+1
        RETURNING counter INTO version;
        INSERT INTO dav_change VALUES(OLD.organization,OLD.actor,collection,version,
            coalesce(OLD.dav_name,OLD.id::text||'.vcf'),true);
    END IF;
    IF TG_OP='DELETE' THEN record := OLD; ELSE record := NEW; END IF;
    collection := coalesce(record.book_id::text,'personal');
    INSERT INTO dav_book_clock(organization,owner,book,counter)
    VALUES(record.organization,record.actor,collection,1)
    ON CONFLICT(organization,owner,book) DO UPDATE SET counter=dav_book_clock.counter+1
    RETURNING counter INTO version;
    INSERT INTO dav_change VALUES(record.organization,record.actor,collection,version,
        coalesce(record.dav_name,record.id::text||'.vcf'),TG_OP='DELETE');
    RETURN NULL;
END;
$$;

ALTER TABLE contact ADD COLUMN dav_name text;
CREATE UNIQUE INDEX contact_dav_name ON contact (organization,actor,coalesce(book_id,'00000000-0000-0000-0000-000000000000'::uuid),coalesce(dav_name,id::text||'.vcf'));
CREATE TABLE dav_book_clock (
    organization text NOT NULL,
    owner uuid NOT NULL,
    book text NOT NULL,
    counter bigint NOT NULL DEFAULT 0,
    PRIMARY KEY (organization,owner,book)
);
CREATE TABLE dav_change (
    organization text NOT NULL,
    owner uuid NOT NULL,
    book text NOT NULL,
    counter bigint NOT NULL,
    name text NOT NULL,
    deleted boolean NOT NULL,
    PRIMARY KEY (organization,owner,book,counter)
);
CREATE INDEX dav_change_by_name ON dav_change (organization,owner,book,name,counter DESC);
DO $$
DECLARE
    -- The runtime role: <database>_r when the deployment controller provisioned the database (PRD 0031),
    -- otherwise <database>_runtime for a database the operator provisioned with provision-db.sh.
    runtime name := coalesce((SELECT rolname FROM pg_roles WHERE rolname = current_database() || '_r'),
                             current_database() || '_runtime');
BEGIN
    EXECUTE format('REVOKE UPDATE, DELETE ON dav_change FROM %1$I', runtime);
END $$;

INSERT INTO dav_change (organization,owner,book,counter,name,deleted)
SELECT organization,actor,coalesce(book_id::text,'personal'),
       row_number() OVER (PARTITION BY organization,actor,book_id ORDER BY id),
       id::text||'.vcf',false
FROM contact;
INSERT INTO dav_book_clock (organization,owner,book,counter)
SELECT organization,owner,book,max(counter) FROM dav_change GROUP BY organization,owner,book;

CREATE FUNCTION track_contact_dav_change() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    record contact;
    collection text;
    version bigint;
BEGIN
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
CREATE TRIGGER contact_dav_change AFTER INSERT OR UPDATE OR DELETE ON contact
    FOR EACH ROW EXECUTE FUNCTION track_contact_dav_change();
ALTER TABLE contact ADD COLUMN dav_uid text;
CREATE UNIQUE INDEX contact_dav_uid ON contact (organization,actor,coalesce(book_id,'00000000-0000-0000-0000-000000000000'::uuid),coalesce(dav_uid,id::text));

CREATE TABLE dav_mutation (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    organization text NOT NULL,
    actor uuid NOT NULL,
    book text NOT NULL,
    contact_id uuid NOT NULL,
    operation text NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
DO $$
DECLARE
    -- The runtime role: <database>_r when the deployment controller provisioned the database (PRD 0031),
    -- otherwise <database>_runtime for a database the operator provisioned with provision-db.sh.
    runtime name := coalesce((SELECT rolname FROM pg_roles WHERE rolname = current_database() || '_r'),
                             current_database() || '_runtime');
BEGIN
    EXECUTE format('REVOKE UPDATE, DELETE ON dav_mutation FROM %1$I', runtime);
END $$;

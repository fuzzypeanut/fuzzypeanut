ALTER TABLE contact ADD COLUMN import_uid text;
CREATE UNIQUE INDEX contact_import_source_uid ON contact (organization, actor, book_id, import_uid)
    NULLS NOT DISTINCT WHERE import_uid IS NOT NULL;

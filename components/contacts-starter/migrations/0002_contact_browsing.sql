CREATE INDEX contact_name_page ON contact (organization, actor, lower(name), id);
ALTER TABLE contact_cursor ADD COLUMN sort_key text;
ALTER TABLE contact_cursor ADD COLUMN filter_digest bytea;

ALTER TABLE workbook ADD COLUMN preview jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE workbook_revision ADD COLUMN changed_by uuid;

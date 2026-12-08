-- The existing profile photo remains the primary. Earlier readers can still render it.
ALTER TABLE contact ADD COLUMN photo_gallery jsonb;

-- A legacy primary photo now appears in the vCard representation.
-- Advance these revisions so an existing DAV client can pick up the change.
UPDATE contact SET revision = revision + 1 WHERE profile ? 'photo';

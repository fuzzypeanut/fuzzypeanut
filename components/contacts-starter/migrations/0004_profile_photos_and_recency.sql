ALTER TABLE contact ADD COLUMN edited_at timestamptz;
UPDATE contact c SET edited_at=m.edited_at FROM (
    SELECT organization,actor,contact_id,max(occurred_at) AS edited_at
    FROM contact_mutation WHERE action IN ('create','edit')
    GROUP BY organization,actor,contact_id
) m WHERE (c.organization,c.actor,c.id)=(m.organization,m.actor,m.contact_id);
UPDATE contact SET edited_at='epoch' WHERE edited_at IS NULL;
ALTER TABLE contact ALTER COLUMN edited_at SET DEFAULT clock_timestamp();
ALTER TABLE contact ALTER COLUMN edited_at SET NOT NULL;
CREATE INDEX contact_recent_page ON contact (organization,actor,edited_at DESC,id DESC);

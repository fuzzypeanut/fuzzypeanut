ALTER TABLE deck ADD CONSTRAINT deck_organization_id UNIQUE (organization,id);
CREATE TABLE deck_grant (
    organization text NOT NULL, deck_id uuid NOT NULL, recipient uuid NOT NULL,
    role text NOT NULL CHECK (role IN ('viewer','commenter','editor')),
    PRIMARY KEY (organization,deck_id,recipient),
    FOREIGN KEY (organization,deck_id) REFERENCES deck (organization,id)
);
CREATE INDEX deck_grant_recipient ON deck_grant (organization,recipient,deck_id);
CREATE TABLE deck_group_grant (
    organization text NOT NULL, deck_id uuid NOT NULL, group_id text NOT NULL,
    role text NOT NULL CHECK (role IN ('viewer','commenter','editor')),
    PRIMARY KEY (organization,deck_id,group_id),
    FOREIGN KEY (organization,deck_id) REFERENCES deck (organization,id)
);
CREATE INDEX deck_group_grant_lookup ON deck_group_grant (organization,group_id,deck_id);

CREATE FUNCTION deck_role(tenant text, resource uuid, user_id uuid, groups text[])
RETURNS text LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN d.actor=user_id THEN 'owner' ELSE (
        SELECT role FROM (
            SELECT role FROM deck_grant WHERE organization=tenant AND deck_id=resource AND recipient=user_id
            UNION ALL
            SELECT role FROM deck_group_grant WHERE organization=tenant AND deck_id=resource AND group_id=ANY(groups)
        ) grants ORDER BY array_position(ARRAY['editor','commenter','viewer'],role) LIMIT 1
    ) END
    FROM deck d WHERE d.organization=tenant AND d.id=resource AND NOT d.deleted;
$$;
CREATE TABLE deck_star (
    organization text NOT NULL, deck_id uuid NOT NULL, actor uuid NOT NULL,
    PRIMARY KEY (organization,deck_id,actor),
    FOREIGN KEY (organization,deck_id) REFERENCES deck (organization,id)
);
CREATE TABLE deck_presence (
    organization text NOT NULL, deck_id uuid NOT NULL, actor uuid NOT NULL,
    selection jsonb NOT NULL, expires_at timestamptz NOT NULL,
    PRIMARY KEY (organization,deck_id,actor),
    FOREIGN KEY (organization,deck_id) REFERENCES deck (organization,id)
);
CREATE TABLE deck_comment (
    organization text NOT NULL, deck_id uuid NOT NULL, id uuid NOT NULL,
    actor uuid NOT NULL, parent uuid, slide_id text NOT NULL, object_id text,
    body text NOT NULL CHECK (octet_length(body) BETWEEN 1 AND 8192),
    created_at timestamptz NOT NULL DEFAULT now(), resolved boolean NOT NULL DEFAULT false,
    PRIMARY KEY (organization,deck_id,id),
    FOREIGN KEY (organization,deck_id) REFERENCES deck (organization,id),
    FOREIGN KEY (organization,deck_id,parent) REFERENCES deck_comment (organization,deck_id,id)
);
CREATE INDEX deck_comment_anchor ON deck_comment (organization,deck_id,slide_id,created_at);

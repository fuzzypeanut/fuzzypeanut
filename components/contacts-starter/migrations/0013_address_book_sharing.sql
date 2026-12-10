-- Named address-book sharing. Additive only: existing books, contacts and device credentials keep their behavior
-- because a book without grants resolves to exactly its organization-wide `access` setting.
CREATE TABLE address_book_grant (
    organization text NOT NULL,
    book_id uuid NOT NULL,
    owner uuid NOT NULL,
    grantee uuid NOT NULL,
    role text NOT NULL CHECK (role IN ('view','edit')),
    PRIMARY KEY (organization,book_id,grantee),
    FOREIGN KEY (organization,book_id,owner) REFERENCES address_book (organization,id,owner) ON DELETE CASCADE,
    CHECK (owner <> grantee)
);
CREATE INDEX address_book_grant_recipient ON address_book_grant (organization,grantee);

CREATE TABLE address_book_group_grant (
    organization text NOT NULL,
    book_id uuid NOT NULL,
    owner uuid NOT NULL,
    group_id text NOT NULL CHECK (length(group_id) BETWEEN 1 AND 128),
    role text NOT NULL CHECK (role IN ('view','edit')),
    PRIMARY KEY (organization,book_id,group_id),
    FOREIGN KEY (organization,book_id,owner) REFERENCES address_book (organization,id,owner) ON DELETE CASCADE
);
CREATE INDEX address_book_group_grant_group ON address_book_group_grant (organization,group_id);

ALTER TABLE address_book ADD COLUMN share_revision bigint NOT NULL DEFAULT 0;

ALTER TABLE address_book_mutation DROP CONSTRAINT address_book_mutation_action_check;
ALTER TABLE address_book_mutation ADD CONSTRAINT address_book_mutation_action_check
    CHECK (action IN ('create','edit','delete','share'));

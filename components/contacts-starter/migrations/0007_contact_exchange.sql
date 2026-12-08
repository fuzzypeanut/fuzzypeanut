CREATE TABLE contact_import (
    organization text NOT NULL,
    actor uuid NOT NULL,
    request_id uuid NOT NULL,
    book_id uuid,
    request_digest bytea NOT NULL,
    affected integer NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (organization,actor,request_id)
);
REVOKE UPDATE, DELETE ON contact_import FROM fp_contacts_runtime;

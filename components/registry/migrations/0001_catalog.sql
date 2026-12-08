CREATE TABLE registry_authority (
    singleton boolean PRIMARY KEY CHECK (singleton),
    generation bigint NOT NULL CHECK (generation >= 0),
    trust jsonb NOT NULL
);
INSERT INTO registry_authority VALUES (true,0,'{}');

CREATE TABLE registry_candidate (
    digest text NOT NULL,
    architecture text NOT NULL CHECK (architecture IN ('amd64','arm64')),
    plugin text NOT NULL,
    version_precedence text NOT NULL,
    manifest jsonb NOT NULL,
    workloads jsonb NOT NULL,
    PRIMARY KEY (digest,architecture)
);
-- Version ownership is independent of the target architecture.
CREATE TABLE registry_version (
    plugin text NOT NULL,
    version_precedence text NOT NULL,
    digest text NOT NULL,
    PRIMARY KEY (plugin,version_precedence)
);

CREATE TABLE registry_organization (
    organization text PRIMARY KEY,
    generation bigint NOT NULL CHECK (generation >= 0)
);
CREATE TABLE registry_approval (
    organization text NOT NULL REFERENCES registry_organization,
    plugin text NOT NULL,
    candidate text NOT NULL,
    architecture text NOT NULL,
    trust_generation bigint NOT NULL,
    grants jsonb NOT NULL,
    frontend boolean NOT NULL,
    PRIMARY KEY (organization,plugin),
    FOREIGN KEY (candidate,architecture) REFERENCES registry_candidate
);

CREATE TABLE registry_intent (
    organization text NOT NULL REFERENCES registry_organization,
    request_id text NOT NULL,
    plugin text NOT NULL,
    candidate text NOT NULL,
    architecture text NOT NULL,
    organization_generation bigint NOT NULL,
    trust_generation bigint NOT NULL,
    snapshot jsonb NOT NULL,
    PRIMARY KEY (organization,request_id),
    UNIQUE (organization,plugin,organization_generation,trust_generation),
    FOREIGN KEY (candidate,architecture) REFERENCES registry_candidate
);
CREATE TABLE registry_active (
    organization text NOT NULL REFERENCES registry_organization,
    plugin text NOT NULL,
    candidate text NOT NULL,
    architecture text NOT NULL,
    PRIMARY KEY (organization,plugin),
    FOREIGN KEY (candidate,architecture) REFERENCES registry_candidate
);
CREATE TABLE registry_journal (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    operator text NOT NULL DEFAULT session_user,
    action text NOT NULL,
    subject text NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON registry_authority,registry_candidate,registry_version,registry_organization,
    registry_approval,registry_intent,registry_active,registry_journal FROM PUBLIC,fp_registry_runtime;

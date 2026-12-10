-- Substring search over every searchable contact field, served by a trigram index. The text joins the fields with
-- a control character, which a search can never contain, so a match never spans two fields. It contains every
-- field the search predicate tests, so it is a superset prefilter: the exact predicate still decides each row.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE FUNCTION contact_search_text(name text, email text, telephone text, profile jsonb) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT concat_ws(chr(31), name, email, telephone, profile->>'givenName', profile->>'familyName',
        profile->>'organization', profile->>'title',
        (SELECT string_agg(value #>> '{}', chr(31)) FROM jsonb_path_query(profile, 'lax $.emails[*].value') AS value),
        (SELECT string_agg(value #>> '{}', chr(31)) FROM jsonb_path_query(profile, 'lax $.phones[*].value') AS value))
$$;
CREATE INDEX contact_search ON contact USING gin (contact_search_text(name, email, telephone, profile) gin_trgm_ops);

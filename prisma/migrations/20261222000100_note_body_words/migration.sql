-- Drain writers for the build. A lock failure rolls back both objects.
-- After reverting readers, roll back in a window with:
-- DROP INDEX wssearch_note_body_words;
-- DROP FUNCTION wssearch_note_words(text);
BEGIN;
SET LOCAL lock_timeout = '2s';

-- Match relatedWordMatches boundaries, including dots, @, underscores and
-- hyphens. The simple dictionary can combine these or discard long tokens.
-- Reserve a non-word key for inputs beyond the parsing or GIN key budget.
CREATE FUNCTION wssearch_note_words(body text) RETURNS text[]
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $$
  SELECT CASE WHEN octet_length(body) > 1048576 THEN ARRAY['!overflow']
    ELSE ARRAY(
      SELECT CASE WHEN octet_length(word) > 2000 THEN '!overflow' ELSE word END
      FROM regexp_split_to_table(lower(regexp_replace(body, '<[^>]*>', ' ', 'g')), '[^[:alnum:]]+') AS word
      WHERE word <> ''
    )
  END
$$;

-- Body candidates for ASCII words (bind lowercase words in $1):
-- wssearch_note_words(content) && (ARRAY['!overflow'] || $1::text[])
-- For non-ASCII queries
-- retain the full matcher (LC_CTYPE=C can split inside a word). Include
-- title and exact ID candidates separately. Apply eligibility and access
-- throughout, then recheck whole words, scores and current access.
CREATE INDEX wssearch_note_body_words ON "Note" USING gin (wssearch_note_words(content))
  WITH (fastupdate = off)
  WHERE NOT "isEncrypted" AND scope IN ('WORKSPACE','PROJECT','PUBLIC') AND type NOT IN ('ENV_VARS','API_KEYS','CREDENTIALS');
COMMIT;

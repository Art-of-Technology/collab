-- Maintenance window: drain writers first. SHARE locks last until commit.
-- Check pg_available_extensions for pg_trgm, extension privileges and free space
-- for indexes, temporary files and WAL. On timeout/error the entire transaction
-- rolls back. Resolve the cause and retry the failed migration after rollback.
-- Removal after reverting readers: in a new window drop the 24 indexes below
-- by name (DROP INDEX wssearch_issue_id, ...). Keep pg_trgm for other users.
BEGIN;
SET LOCAL lock_timeout = '2s';
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Bound each input before parsing, stripping HTML or concatenating. Readers
-- must UNION authorized overflow IDs with prefix candidates before ranking.
-- Recheck those rows against the original fields (including across the cut,
-- and for exclusions), processing very long text in bounded overlapping spans.
-- Partial predicates are static eligibility filters only. Always apply current
-- access checks, including parent checks, in both branches.
CREATE INDEX wssearch_issue_id ON "Issue" (lower(id));
CREATE INDEX wssearch_issue_key ON "Issue" (lower("issueKey"));
CREATE INDEX wssearch_issue_title ON "Issue" USING gin (lower(left(title, 8192)) gin_trgm_ops);
CREATE INDEX wssearch_issue_body ON "Issue" USING gin (lower(left(coalesce(description, ''), 8192)) gin_trgm_ops);
CREATE INDEX wssearch_issue_fts ON "Issue" USING gin ((
  setweight(to_tsvector('simple', left(title, 8192)), 'A') ||
  setweight(to_tsvector('simple', left(coalesce(description, ''), 8192)), 'B')
));
CREATE INDEX wssearch_issue_overflow ON "Issue" (id)
  WHERE length(title) > 8192 OR length(description) > 8192;

CREATE INDEX wssearch_note_id ON "Note" (lower(id))
  WHERE NOT "isEncrypted" AND scope IN ('WORKSPACE','PROJECT','PUBLIC') AND type NOT IN ('ENV_VARS','API_KEYS','CREDENTIALS');
CREATE INDEX wssearch_note_title ON "Note" USING gin (lower(left(title, 8192)) gin_trgm_ops)
  WHERE NOT "isEncrypted" AND scope IN ('WORKSPACE','PROJECT','PUBLIC') AND type NOT IN ('ENV_VARS','API_KEYS','CREDENTIALS');
CREATE INDEX wssearch_note_body ON "Note" USING gin (
  lower(regexp_replace(left(content, 8192), '<[^>]*>', ' ', 'g')) gin_trgm_ops
) WHERE NOT "isEncrypted" AND scope IN ('WORKSPACE','PROJECT','PUBLIC') AND type NOT IN ('ENV_VARS','API_KEYS','CREDENTIALS');
CREATE INDEX wssearch_note_fts ON "Note" USING gin ((
  setweight(to_tsvector('simple', left(title, 8192)), 'A') ||
  setweight(to_tsvector('simple', regexp_replace(left(content, 8192), '<[^>]*>', ' ', 'g')), 'B')
)) WHERE NOT "isEncrypted" AND scope IN ('WORKSPACE','PROJECT','PUBLIC') AND type NOT IN ('ENV_VARS','API_KEYS','CREDENTIALS');
CREATE INDEX wssearch_note_overflow ON "Note" (id)
  WHERE NOT "isEncrypted" AND scope IN ('WORKSPACE','PROJECT','PUBLIC') AND type NOT IN ('ENV_VARS','API_KEYS','CREDENTIALS')
    AND (length(title) > 8192 OR length(content) > 8192);

CREATE INDEX wssearch_boarditemactivity_id ON "BoardItemActivity" (lower(id));
CREATE INDEX wssearch_boarditemactivity_title ON "BoardItemActivity" USING gin (
  lower(left(action, 8192) || ' ' || left(coalesce("fieldName", ''), 8192)) gin_trgm_ops
);
CREATE INDEX wssearch_boarditemactivity_body ON "BoardItemActivity" USING gin (
  lower(left(coalesce(details, ''), 8192) || ' ' || left(coalesce("oldValue", ''), 8192) || ' ' ||
        left(coalesce("newValue", ''), 8192)) gin_trgm_ops
);
CREATE INDEX wssearch_boarditemactivity_fts ON "BoardItemActivity" USING gin ((
  setweight(to_tsvector('simple', left(action, 8192) || ' ' || left(coalesce("fieldName", ''), 8192)), 'A') ||
  setweight(to_tsvector('simple', left(coalesce(details, ''), 8192) || ' ' || left(coalesce("oldValue", ''), 8192) || ' ' ||
                        left(coalesce("newValue", ''), 8192)), 'B')
));
CREATE INDEX wssearch_boarditemactivity_overflow ON "BoardItemActivity" (id)
  WHERE length(action) > 8192 OR length("fieldName") > 8192 OR length(details) > 8192
     OR length("oldValue") > 8192 OR length("newValue") > 8192;

CREATE INDEX wssearch_issuecomment_id ON "IssueComment" (lower(id));
CREATE INDEX wssearch_issuecomment_body ON "IssueComment" USING gin (lower(left(content, 8192)) gin_trgm_ops);
CREATE INDEX wssearch_issuecomment_fts ON "IssueComment" USING gin ((
  setweight(to_tsvector('simple', ''), 'A') ||
  setweight(to_tsvector('simple', left(content, 8192)), 'B')
));
CREATE INDEX wssearch_issuecomment_overflow ON "IssueComment" (id) WHERE length(content) > 8192;

CREATE INDEX wssearch_agentrun_id ON "AgentRun" (lower(id))
  WHERE state = 'finished' AND "endedAt" IS NOT NULL AND note <> '';
CREATE INDEX wssearch_agentrun_body ON "AgentRun" USING gin (lower(left(coalesce(note, ''), 8192)) gin_trgm_ops)
  WHERE state = 'finished' AND "endedAt" IS NOT NULL AND note <> '';
CREATE INDEX wssearch_agentrun_fts ON "AgentRun" USING gin ((
  setweight(to_tsvector('simple', ''), 'A') ||
  setweight(to_tsvector('simple', left(coalesce(note, ''), 8192)), 'B')
)) WHERE state = 'finished' AND "endedAt" IS NOT NULL AND note <> '';
CREATE INDEX wssearch_agentrun_overflow ON "AgentRun" (id)
  WHERE state = 'finished' AND "endedAt" IS NOT NULL AND note <> '' AND length(note) > 8192;
COMMIT;

import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import type { RankedDocument, SearchDocument, SearchMethod, SearchQuery, SearchType } from './agent-search-query';
import type { SearchScope } from './agent-search-scope';
import { COPIED_NOTE, EXIT_NOTE_EVENT, LEXICAL_ONLY_ACTIONS, LEXICAL_SOURCES, MIRRORED_ACTIONS, type LexicalSource } from './agent-search-sources';

const sql = Prisma.sql;
const union = (queries: Prisma.Sql[]) => Prisma.join(queries, ' UNION ALL ');

// SQL counterparts to SearchScope.where. Keep the same predicates for lexical
// candidates, vector totals and vector eligibility. Dates belong to the source.
// Children (activity, comments and replies, exit notes) answer to their current parent issue.
function source(scope: SearchScope, kind: LexicalSource) {
  const { workspaceId, userId, allowedProjects, filters } = scope;
  const { projectId, status, assigneeId, after, before } = filters;
  const activity = kind === 'activity' || kind === 'comment' || kind === 'exitNote';
  const type: SearchType = activity ? 'activity' : kind;
  const project = activity ? sql`i."projectId"` : sql`d."projectId"`;
  const time = kind === 'activity' ? sql`d."createdAt"` : kind === 'exitNote' ? sql`d."endedAt"` : sql`d."updatedAt"`;
  const member = (workspace: Prisma.Sql) => sql`EXISTS (SELECT 1 FROM "Workspace" w WHERE w.id = ${workspace}
    AND (w."ownerId" = ${userId} OR EXISTS (SELECT 1 FROM "WorkspaceMember" m
      WHERE m."workspaceId" = w.id AND m."userId" = ${userId} AND m.status)))`;
  const common = sql`${member(sql`${workspaceId}`)}
    AND NOT EXISTS (SELECT 1 FROM "AgentSeat" seat WHERE seat."userId" = ${userId}
      AND (seat."retiredAt" IS NOT NULL OR seat."workspaceId" <> ${workspaceId}
        OR (seat."projectId" IS NOT NULL AND seat."projectId" IS DISTINCT FROM ${project})))
    ${allowedProjects ? sql`AND ${project} = ANY(${allowedProjects}::text[])` : Prisma.empty}
    ${projectId ? sql`AND ${project} = ${projectId}` : Prisma.empty}`;
  // Prisma stores UTC in timestamp columns. Avoid implicit timestamptz
  // comparisons that interpret the column in the database session zone.
  const dates = sql`
    ${after ? sql`AND ${time} >= ${new Date(after).toISOString()}::timestamp` : Prisma.empty}
    ${before ? sql`AND ${time} <= ${new Date(before).toISOString()}::timestamp` : Prisma.empty}`;
  const sourceKind = kind === 'comment' ? sql`CASE WHEN d."parentId" IS NULL THEN 'comment' ELSE 'reply' END` : sql`${kind}::text`;
  const identity = sql`d.id, ${type}::text AS type, ${sourceKind} AS "sourceKind", ${project} AS "projectId", ${time} AS "updatedAt"`;
  if (kind === 'note') return {
    identity, type, sourceKind, table: sql`"Note"`, joins: Prisma.empty,
    eligible: sql`NOT d."isEncrypted" AND d.scope IN ('WORKSPACE','PROJECT','PUBLIC')
      AND d.type NOT IN ('ENV_VARS','API_KEYS','CREDENTIALS')
      AND (d."workspaceId" = ${workspaceId} OR (d."workspaceId" IS NULL AND d."projectId" IS NOT NULL)) ${dates}`,
    where: sql`${common}
      AND (d."projectId" IS NULL OR EXISTS (SELECT 1 FROM "Project" p WHERE p.id = d."projectId" AND p."workspaceId" = ${workspaceId}))
      AND NOT EXISTS (SELECT 1 FROM "ContextFolder" f WHERE f.id = d."folderId" AND f."deletedAt" IS NOT NULL)
      AND (d."authorId" = ${userId} OR ((d."expiresAt" IS NULL OR d."expiresAt" >= ${new Date().toISOString()}::timestamp)
        AND (NOT d."isRestricted" OR EXISTS (SELECT 1 FROM "NoteShare" s WHERE s."noteId" = d.id AND s."userId" = ${userId}))))`,
    title: sql`d.title`, body: sql`regexp_replace(d.content, '<[^>]*>', ' ', 'g')`,
    prefixTitle: sql`left(d.title, 8192)`, prefixBody: sql`regexp_replace(left(d.content, 8192), '<[^>]*>', ' ', 'g')`,
    overflow: sql`length(d.title) > 8192 OR length(d.content) > 8192`,
  };
  const issue = activity ? sql`i` : sql`d`;
  const where = sql`${common} AND ${issue}."deletedAt" IS NULL
    AND EXISTS (SELECT 1 FROM "Project" p WHERE p.id = ${project} AND p."workspaceId" = ${workspaceId})
    ${assigneeId ? sql`AND ${issue}."assigneeId" = ${assigneeId}` : Prisma.empty}
    AND ((${issue}."statusId" IS NULL
      ${status ? sql`AND coalesce(nullif(${issue}."statusValue", ''), ${issue}.status) = ${status}` : Prisma.empty})
      OR EXISTS (SELECT 1 FROM "ProjectStatus" ps JOIN "Project" sp ON sp.id = ps."projectId"
        WHERE ps.id = ${issue}."statusId" AND ${member(sql`sp."workspaceId"`)}
        ${status ? sql`AND (ps.id = ${status} OR lower(ps.name) = lower(${status}))` : Prisma.empty}))`;
  if (!activity) return {
    identity, type, sourceKind, table: sql`"Issue"`, joins: Prisma.empty, eligible: sql`d."workspaceId" = ${workspaceId} ${dates}`, where,
    title: sql`d.title`, body: sql`coalesce(d.description, '')`,
    prefixTitle: sql`left(d.title, 8192)`, prefixBody: sql`left(coalesce(d.description, ''), 8192)`,
    overflow: sql`length(d.title) > 8192 OR length(d.description) > 8192`,
  };
  const parent = sql`JOIN "Issue" i ON i.id = d."issueId"`;
  // A comment's text, in full; the title is empty, as in the migration's expressions.
  if (kind === 'comment') return {
    // Comments have no workspace column: narrow candidates to the workspace's live issues before ranking.
    identity, type, sourceKind, table: sql`"IssueComment"`, joins: parent,
    eligible: sql`EXISTS (SELECT 1 FROM "Issue" p WHERE p.id = d."issueId" AND p."workspaceId" = ${workspaceId} AND p."deletedAt" IS NULL) ${dates}`,
    // A reply qualifies only under a comment of the same issue.
    where: sql`${where} AND i."workspaceId" = ${workspaceId} AND (d."parentId" IS NULL
      OR EXISTS (SELECT 1 FROM "IssueComment" pc WHERE pc.id = d."parentId" AND pc."issueId" = d."issueId"))`,
    title: sql`''`, body: sql`d.content`, prefixTitle: sql`''`, prefixBody: sql`left(d.content, 8192)`,
    overflow: sql`length(d.content) > 8192`,
  };
  if (kind === 'exitNote') return {
    identity, type, sourceKind, table: sql`"AgentRun"`, joins: parent,
    eligible: sql`d.state = 'finished' AND d."endedAt" IS NOT NULL AND d.note <> '' AND d."workspaceId" = ${workspaceId} ${dates}`,
    where: sql`${where} AND i."workspaceId" = ${workspaceId}`,
    title: sql`''`, body: sql`coalesce(d.note, '')`, prefixTitle: sql`''`, prefixBody: sql`left(coalesce(d.note, ''), 8192)`,
    overflow: sql`length(d.note) > 8192`,
  };
  return {
    // Comment pointers are read at their source instead.
    identity, type, sourceKind, table: sql`"BoardItemActivity"`, eligible: sql`d."workspaceId" = ${workspaceId} AND d."itemType" = 'ISSUE'
      AND d.action NOT IN (${Prisma.join([...MIRRORED_ACTIONS])}) ${dates}`,
    joins: sql`JOIN "Issue" i ON i.id = d."itemId" AND (d."projectId" IS NULL OR d."projectId" = i."projectId")`,
    where: sql`${where} AND i."workspaceId" = ${workspaceId}`,
    title: sql`concat_ws(' ', i."issueKey", d.action, d."fieldName")`,
    // The prefix candidates may still hold a copied note; ranking reads the event without it.
    body: sql`concat_ws(' ', CASE WHEN d.action = ${EXIT_NOTE_EVENT} THEN regexp_replace(d.details, ${COPIED_NOTE}, '"content":""', 'g')
      ELSE d.details END, d."oldValue", d."newValue")`,
    prefixTitle: sql`left(d.action, 8192) || ' ' || left(coalesce(d."fieldName", ''), 8192)`,
    prefixBody: sql`left(coalesce(d.details, ''), 8192) || ' ' || left(coalesce(d."oldValue", ''), 8192) || ' ' || left(coalesce(d."newValue", ''), 8192)`,
    overflow: sql`length(d.action) > 8192 OR length(d."fieldName") > 8192 OR length(d.details) > 8192
      OR length(d."oldValue") > 8192 OR length(d."newValue") > 8192`,
  };
}

export async function vectorScope(scope: SearchScope, limit: number) {
  const documents = union(scope.types.map(type => {
    const s = source(scope, type);
    const embedded = type === 'activity' ? sql`AND d.action NOT IN (${Prisma.join([...LEXICAL_ONLY_ACTIONS])})` : Prisma.empty;
    return sql`SELECT ${s.identity} FROM ${s.table} d ${s.joins} WHERE ${s.eligible} ${embedded} AND ${s.where}`;
  }));
  const [{ total }] = await prisma.$queryRaw<{ total: number }[]>(sql`SELECT count(*)::int AS total FROM (${documents}) candidates`);
  const rows = total && total <= limit
    ? await prisma.$queryRaw<SearchDocument[]>(sql`${documents} LIMIT ${limit + 1}`) : [];
  return { total, documents: rows };
}

const vector = (title: Prisma.Sql, body: Prisma.Sql) => sql`setweight(to_tsvector('simple', ${title}), 'A') ||
  setweight(to_tsvector('simple', ${body}), 'B')`;

// A match needs at least half of the distinct query trigrams. It must
// therefore contain one of any floor(N/2)+1 of them. Prefer interior grams
// for GIN and leave exact overlap scoring to PostgreSQL. For non-ASCII text
// PostgreSQL's locale determines word boundaries, so avoid JS tokenization.
function fuzzyCandidates(text: string) {
  if (/[^\x20-\x7e]/.test(text)) return () => sql`TRUE`;
  const grams = new Set<string>();
  for (const word of text.toLowerCase().match(/[a-z0-9_]+/g) ?? []) {
    const padded = '  ' + word + ' ';
    for (let i = 0; i <= word.length; i++) grams.add(padded.slice(i, i + 3));
  }
  const chosen = [...grams].sort((a, b) => Number(a.includes(' ')) - Number(b.includes(' ')))
    .slice(0, Math.floor(grams.size / 2) + 1);
  return (field: Prisma.Sql) => {
    if (!chosen.length) return sql`FALSE`;
    const patterns = chosen.map(gram => {
      const start = gram.startsWith(' ') ? '(^|[^[:alnum:]_])' : '';
      const end = gram.endsWith(' ') ? '($|[^[:alnum:]_])' : '';
      return sql`lower(${field}) ~ ${start + gram.trim() + end}`;
    });
    return Prisma.join(patterns, ' OR ');
  };
}

// Hyphenated words can also produce a phrase operator.
const mayHavePhrase = (text: string) => text.includes('"') || text.includes('-');

function keywordCandidates(tokens: Prisma.Sql, text: string) {
  const terms = sql`websearch_to_tsquery('simple', ${text})`;
  if (!mayHavePhrase(text)) return sql`(${tokens}) @@ ${terms}`;
  // Even a short prefix can lose positions. Require only the positive words
  // of each alternative in GIN. Relaxing adjacency inside a negation would
  // discard valid hits, so drop negations first. T means no required words.
  const positive = sql`querytree(${terms})`;
  return sql`${positive} = 'T' OR (${tokens}) @@ replace(${positive}, ' <-> ', ' & ')::tsquery`;
}

// A commit hash or a path typed whole. Issue keys and record IDs have their own columns.
function identifierPattern(text: string) {
  if (/\s/.test(text) || text.length > 256) return null;
  const hash = /^[0-9a-f]{7,64}$/i.test(text) && /[0-9]/.test(text) && /[a-f]/i.test(text);
  const path = /^[\w.~@+-]*\/[\w./~@+-]*[\w~@+-]$/.test(text) || /^[\w~@+-][\w.~@+-]*\.[a-z][a-z0-9]{0,9}$/i.test(text);
  if (!hash && !path) return null;
  // Whole: no identifier character on either side. A sentence's full stop may follow.
  return '(^|[^[:alnum:]_./-])' + text.replace(/\W/g, '\\$&') + '($|[^[:alnum:]_./-]|\\.($|[^[:alnum:]_]))';
}

// Typo ranking within hybrid reads the titles of issues and Notes only: short, indexed text, so it always completes
// and every page ranks the same way. Other sources join it by identifier only. Fuzzy mode reads whole sources.
const TITLED: LexicalSource[] = ['issue', 'note'];

function candidates(scope: SearchScope, kind: LexicalSource, query: SearchQuery, titlesOnly = false) {
  const s = source(scope, kind);
  const text = query.query;
  const identifier = sql`lower(d.id) = lower(${text}) ${kind === 'issue' ? sql`OR lower(d."issueKey") = lower(${text})` : Prisma.empty}`;
  // Read only on rows already found: a hash or path inside a source's text is complete when nothing extends it.
  const whole = identifierPattern(text);
  const complete = whole ? sql`OR concat_ws(' ', ${s.title}, ${s.body}) ~* ${whole}` : Prisma.empty;
  const fields = sql`d.id, ${s.type}::text AS type, ${s.sourceKind} AS "sourceKind",
    ((${identifier}) IS TRUE ${complete}) AS "exactIdentifier", ${s.title} AS title, ${titlesOnly ? sql`''` : s.body} AS body`;
  const from = sql`FROM ${s.table} d ${s.joins} WHERE ${s.eligible} AND ${s.where}`;
  if (query.mode === 'exact' && text.includes('\n')) return sql`SELECT ${fields} ${from}`;

  // Long queries otherwise build dozens of regex probes per title. Score scoped titles
  // directly past this threshold, keeping every trigram and the same overlap rule.
  if (titlesOnly && !whole && TITLED.includes(kind) && text.length > 40) return sql`SELECT ${fields} ${from}`;

  const pattern = '%' + text.replace(/[\\%_]/g, '\\$&') + '%';
  // concat_ws skips absent activity fields while the prefix index pads them.
  const prefixPattern = kind === 'activity' ? pattern.replaceAll(' ', '%') : pattern;
  const fuzzy = query.mode === 'fuzzy' ? fuzzyCandidates(text) : null;
  const match = fuzzy ? (titlesOnly ? fuzzy(s.prefixTitle) : sql`${fuzzy(s.prefixTitle)} OR ${fuzzy(s.prefixBody)}`)
    : query.mode === 'exact'
    ? sql`lower(${s.prefixTitle}) LIKE lower(${pattern}) OR lower(${s.prefixBody}) LIKE lower(${prefixPattern})`
    : keywordCandidates(vector(s.prefixTitle, s.prefixBody), text);
  // Keep the partial overflow scan separate: length() in the GIN disjunction
  // otherwise forces a table scan. Recheck the complete source before ranking.
  // A title-only typo ranking reaches untitled sources by their identifier alone, through its index.
  if (titlesOnly && !TITLED.includes(kind)) return sql`SELECT candidate.* FROM (SELECT d.id FROM ${s.table} d WHERE ${s.eligible} AND (${identifier})) hits
    CROSS JOIN LATERAL (SELECT ${fields} ${from} AND d.id = hits.id OFFSET 0) candidate`;
  const ids = sql`SELECT d.id FROM ${s.table} d WHERE ${s.eligible} AND (${identifier} OR ${match})
    UNION SELECT d.id FROM ${s.table} d WHERE ${s.eligible} AND (${s.overflow})`;
  // The mutable parent key is not in the activity expression index.
  const parent = kind !== 'activity' ? Prisma.empty : sql`UNION SELECT a.id FROM "BoardItemActivity" a
    JOIN "Issue" p ON p.id = a."itemId" WHERE p."workspaceId" = ${scope.workspaceId} AND p."deletedAt" IS NULL AND
    ${fuzzy ? sql`(${fuzzy(sql`p."issueKey"`)})` : query.mode === 'exact' ? sql`(lower(p."issueKey") LIKE lower(${pattern}) OR
      (strpos(${text}, ' ') > 0 AND right(lower(p."issueKey"), strpos(${text}, ' ') - 1) = lower(split_part(${text}, ' ', 1))))`
      : sql`tsvector_to_array(to_tsvector('simple', p."issueKey")) && tsvector_to_array(to_tsvector('simple', ${text}))`}`;
  // PostgreSQL overestimates the partial length predicates. Keep the primary
  // key lookup downstream of the union so a single hit cannot sort every body.
  return sql`SELECT candidate.* FROM (${ids} ${parent}) hits
    CROSS JOIN LATERAL (SELECT ${fields} ${from} AND d.id = hits.id OFFSET 0) candidate`;
}

// A single tsvector can exceed PostgreSQL's size or position limits. For
// affected documents evaluate each websearch clause across overlapping spans.
// A phrase must match together, an exclusion must hold over the entire row.
function longScore() {
  // Position the simple dictionary's lexemes before filtering. A phrase can
  // cross arbitrary amounts of whitespace, punctuation or the title boundary.
  // Keep only query lexemes in the vectors, preserving gaps and field weights.
  // Overlap by at least the number of query operands (bounded by numnode).
  return sql`(
    WITH words AS (
      SELECT row_number() OVER (ORDER BY weight, ordinality) - 1 AS pos, weight,
        array_to_tsvector(ts_lexize(mapdict, token))::text AS word
      FROM (VALUES ('A', title), ('B', body)) fields(weight, content),
        LATERAL ts_parse('default', content) WITH ORDINALITY
        JOIN pg_ts_config_map ON mapcfg = 'simple'::regconfig AND maptokentype = tokid
      WHERE octet_length(token) < 2048
    ), spans AS MATERIALIZED (
      SELECT string_agg(word || ':' || (pos - base + 1) || weight, ' ' ORDER BY pos)::tsvector AS tokens
      FROM words CROSS JOIN LATERAL generate_series(
        greatest(0, (pos - numnode(terms)) / 128) * 128, pos / 128 * 128, 128) base
      WHERE strpos(terms::text, word) > 0
      GROUP BY base
    ), clauses AS (
      SELECT pos, left(term, 1) = '!' AS excluded, ltrim(term, '!')::tsquery AS phrase
      FROM string_to_table(terms::text, ' | ') WITH ORDINALITY alternatives(clause, pos),
        LATERAL string_to_table(clause, ' & ') term
    )
    -- A repeated hit in the overlap must not inflate the score. Retain the
    -- best weighted occurrence of each required phrase, even across spans.
    SELECT max(relevance) FROM (
      SELECT sum(coalesce(best, 0)) AS relevance FROM clauses
      CROSS JOIN LATERAL (SELECT max(ts_rank_cd(tokens, phrase)) AS best FROM spans WHERE tokens @@ phrase) ranks
      GROUP BY pos HAVING bool_and(excluded = (best IS NULL))
    ) matches
  )`;
}

function fuzzyScore(text: string, titlesOnly: boolean) {
  // A padded title of length L contains at most L - 2 distinct trigrams.
  // Skip impossible title matches before counting overlaps on long queries.
  const possible = titlesOnly ? sql`WHERE "exactIdentifier" OR 2 * (char_length(ft) - 2) >= cardinality(grams)` : Prisma.empty;
  const overlap = (field: Prisma.Sql) => sql`(SELECT count(*)::float FROM unnest(grams) gram
    WHERE strpos(${field}, gram) > 0) / greatest(1, cardinality(grams))`;
  const padded = (field: Prisma.Sql) => sql`'  ' || regexp_replace(lower(${field}), '[^[:alnum:]_]+', '   ', 'g') || ' '`;
  return sql`normalized AS MATERIALIZED (SELECT id, type, "sourceKind", "exactIdentifier",
    ${padded(sql`title`)} AS ft, ${padded(sql`body`)} AS fb FROM documents),
    grams AS (SELECT ARRAY(SELECT DISTINCT substring('  ' || word || ' ' FROM n FOR 3)
      FROM regexp_split_to_table(lower(${text}), '[^[:alnum:]_]+') AS word
      CROSS JOIN LATERAL generate_series(1, char_length(word) + 1) AS n WHERE word <> '') AS grams),
    ranked AS MATERIALIZED (SELECT id, type, "sourceKind", "exactIdentifier",
      greatest(${overlap(sql`ft`)}, ${overlap(sql`fb`)}) AS score FROM normalized CROSS JOIN grams ${possible})`;
}

/** One ranking of the scope. `take` null returns every match unordered, for fusion. */
export function lexicalQuery(query: SearchQuery, scope: SearchScope, offset = query.offset, take: number | null = query.limit + 1,
  rankingInput: 'full' | 'titles' | 'noteLinks' = 'full') {
  const titlesOnly = rankingInput === 'titles';
  const text = query.query;
  const documents = union(scope.types.flatMap(type => LEXICAL_SOURCES[type]).map(kind => candidates(scope, kind, query, titlesOnly)));
  // PostgreSQL 17 can stop at 255 positions for one lexeme even below the
  // prefix limit. Recheck saturated vectors before trusting phrase matches
  // or exclusions.
  const checkPositions = mayHavePhrase(text);
  const saturated = checkPositions
    ? sql`OR EXISTS (SELECT 1 FROM unnest(tokens) WHERE cardinality(positions) >= 255)` : Prisma.empty;
  // Run context asks for words, so capped positions still preserve every matching lexeme.
  // Bound by bytes to keep ample space for positions and lexeme entries in a 1 MiB vector.
  // Larger Notes and phrase searches still use the overlapping spans below.
  const fitsVector = rankingInput === 'noteLinks' && !checkPositions
    ? sql`octet_length(title) + octet_length(body) <= 98304`
    : sql`length(title) + length(body) <= ${checkPositions ? 8192 : 30000}`;
  const ranking = query.mode === 'exact' ? sql`ranked AS (
    SELECT id, type, "sourceKind", "exactIdentifier", CASE WHEN lower(title) = lower(${text}) THEN 2 ELSE 1 END AS score
    FROM documents WHERE "exactIdentifier" OR strpos(lower(title || E'\\n' || body), lower(${text})) > 0)`
    : query.mode === 'fuzzy' ? fuzzyScore(text, titlesOnly)
      : sql`search AS MATERIALIZED (SELECT websearch_to_tsquery('simple', ${text}) AS terms),
        needles AS MATERIALIZED (
          SELECT terms, strpos(tree, '|') > 0 AS alternatives,
            CASE WHEN tree ~ '^[( ]*''[a-z0-9./@+-]+''([() ]*(&|[|]|<->)[() ]*''[a-z0-9./@+-]+'')*[) ]*$'
              THEN ARRAY(SELECT '%' || m[1] || '%' FROM regexp_matches(tree, '''([a-z0-9./@+-]+)''', 'g') m)
            END AS patterns
          FROM (SELECT terms, querytree(terms) AS tree FROM search) positive
        ),
        parsed AS MATERIALIZED (SELECT documents.*, terms,
          CASE WHEN ${fitsVector} THEN ${vector(sql`title`, sql`body`)} END AS tokens
          FROM documents CROSS JOIN needles
          -- The simple dictionary lowercases words without stemming. Reject
          -- impossible rows before parsing full revision histories. For OR,
          -- only one positive word is necessary. Unrecognized trees, including
          -- negative-only searches, always fall through to the full recheck.
          WHERE "exactIdentifier" OR patterns IS NULL OR CASE WHEN alternatives
            THEN lower(title || ' ' || body) LIKE ANY(patterns)
            ELSE lower(title || ' ' || body) LIKE ALL(patterns) END),
        ranked AS MATERIALIZED (SELECT id, type, "sourceKind", "exactIdentifier", CASE
          WHEN tokens IS NULL ${saturated} THEN ${longScore()}::float
          WHEN tokens @@ terms THEN ts_rank_cd(tokens, terms)::float END AS score FROM parsed)`;
  const matches = sql`WITH documents AS MATERIALIZED (${documents}), ${ranking}
    SELECT id, type, "sourceKind", coalesce(score, 0) AS score, "exactIdentifier" FROM ranked
    ${query.mode === 'fuzzy' ? sql`WHERE "exactIdentifier" OR score >= 0.5` : sql`WHERE "exactIdentifier" OR score IS NOT NULL`}`;
  return take === null ? matches : sql`${matches} ORDER BY ${RANK_ORDER} LIMIT ${take} OFFSET ${offset}`;
}

const RANK_ORDER = sql`"exactIdentifier" DESC, score DESC, type, "sourceKind", id`;

/**
 * Hybrid's lexical half: the keyword ranking and the typo ranking of titles fused by reciprocal rank,
 * 1 / (60 + one-based rank) from each list that holds a document, so a misspelling still finds its work. Fused here,
 * over every match, so any offset pages one stable order. Complete identifiers lead; ties keep type and source identity.
 */
export function hybridLexicalQuery(query: SearchQuery, scope: SearchScope, offset = query.offset, take = query.limit + 1) {
  const list = (method: 'keyword' | 'fuzzy') => sql`SELECT id, type, "sourceKind", "exactIdentifier", ${method}::text AS method,
    row_number() OVER (ORDER BY ${RANK_ORDER}) AS rank
    FROM (${lexicalQuery({ ...query, mode: method }, scope, 0, null, method === 'fuzzy' ? 'titles' : 'full')}) ${Prisma.raw(method)}_matches`;
  return sql`WITH lists AS (${list('keyword')} UNION ALL ${list('fuzzy')})
    SELECT id, type, "sourceKind", bool_or("exactIdentifier") AS "exactIdentifier", sum(1.0 / (60 + rank))::float AS score,
      array_agg(method ORDER BY method = 'fuzzy') AS methods
    FROM lists GROUP BY id, type, "sourceKind" ORDER BY ${RANK_ORDER} LIMIT ${take} OFFSET ${offset}`;
}

/** The lexical ranking for the query's mode. Hybrid fuses keyword and typo rankings; semantic mode reads keyword. */
export async function searchLexical(query: SearchQuery, scope: SearchScope, offset?: number, take?: number): Promise<RankedDocument[]> {
  // Otherwise compiling even unused overflow branches dominates selective searches.
  const [, rows] = await prisma.$transaction([
    prisma.$executeRaw`SET LOCAL jit = off`,
    prisma.$queryRaw<Array<Omit<RankedDocument, 'matchType'>>>(query.mode === 'hybrid'
      ? hybridLexicalQuery(query, scope, offset, take) : lexicalQuery(query, scope, offset, take)),
  ]);
  const single: SearchMethod = query.mode === 'exact' || query.mode === 'fuzzy' ? query.mode : 'keyword';
  return rows.map(row => {
    const methods = row.methods ?? [single];
    return { ...row, methods, matchType: row.exactIdentifier || single === 'exact' ? 'exact' : methods.includes('keyword') ? 'keyword' : 'fuzzy' };
  });
}

export type RankedNoteLink = { id: string; projectId: string | null; title: string; score: number };

// Run context supplies individual words joined by OR. Count whole-word hits with the
// same title/body weights without building vectors or positioning unrelated words in
// very long Notes. Keep websearch syntax and complete identifiers on the full path.
function relatedWordMatches(query: SearchQuery, scope: SearchScope, preferredProjectId?: string) {
  const text = query.query;
  if (!/^[\p{L}\p{N}]{4,}(?: or [\p{L}\p{N}]{4,})*$/u.test(text) || identifierPattern(text)) return null;
  // \m and \M need a word character at the edge, and under LC_CTYPE=C non-ASCII letters
  // are not, so `kaydı` would never match. Check the neighbours instead; like the
  // keyword parser, an underscore separates words.
  const words = text.split(' or ');
  const pattern = `(?<![[:alnum:]])(?:${words.join('|')})(?![[:alnum:]])`;
  const s = source(scope, 'note');
  // Keep the GIN lookup separate from the title and ID alternatives. The index
  // marks oversized bodies and tokens for recheck. In the C locale a non-ASCII
  // query word may split into several keys, so retain all visible Notes then.
  const candidates = /^[a-zA-Z0-9 ]+$/.test(text) ? sql`
    AND (d.title ~* ${pattern} OR lower(d.id) = lower(${text}) OR d.id IN (
      SELECT d.id FROM "Note" d WHERE ${s.eligible} AND ${s.where}
        AND wssearch_note_words(d.content) && (ARRAY['!overflow'] || ${words.map(word => word.toLowerCase())}::text[])
    ))` : Prisma.empty;
  const visible = sql`SELECT d.id, d.title, d.content, d."projectId" FROM "Note" d
    WHERE ${s.eligible} AND ${s.where} ${candidates}`;
  const matches = (where: Prisma.Sql) => sql`WITH scored AS MATERIALIZED (
    SELECT id, lower(id) = lower(${text}) AS "exactIdentifier",
      regexp_count(title, ${pattern}, 1, 'i') + 0.4::float *
      -- Stripping tags replaces non-word boundaries with spaces. A miss in the raw
      -- text cannot become a hit, so skip markup processing for those bodies.
      CASE WHEN d.content ~* ${pattern} THEN regexp_count(${s.body}, ${pattern}, 1, 'i') ELSE 0 END AS score
    FROM visible d ${where}
  ) SELECT * FROM scored WHERE "exactIdentifier" OR score > 0`;
  if (!preferredProjectId) return sql`WITH visible AS MATERIALIZED (${visible}) SELECT * FROM (${matches(Prisma.empty)}) hits`;
  // Project preference precedes every other sort key. Only confirmed matches
  // count toward the limit: overflow candidates can still score zero.
  return sql`WITH visible AS MATERIALIZED (${visible}),
    preferred AS MATERIALIZED (${matches(sql`WHERE d."projectId" = ${preferredProjectId}`)})
    SELECT * FROM preferred
    UNION ALL SELECT * FROM (${matches(sql`WHERE d."projectId" IS DISTINCT FROM ${preferredProjectId}
      AND (SELECT count(*) FROM preferred) < ${query.limit}`)}) others`;
}

/** Where the ranking leaves its IDs for `noteLinksRecheckQuery`: a transaction-local setting, gone at commit. */
const RANKED_NOTES = 'collab.ranked_notes';

/**
 * Prefer the issue's project before limiting, without filtering out other readable Notes or fetching excerpts. The
 * IDs are also kept in the transaction, so a later statement of the same batch can check them again (CLB-1716).
 */
export function rankedNoteLinksQuery(query: SearchQuery, scope: SearchScope, preferredProjectId?: string): Prisma.Sql {
  const matches = relatedWordMatches(query, scope, preferredProjectId) ?? lexicalQuery(query, scope, 0, null, 'noteLinks');
  return sql`WITH links AS MATERIALIZED (
    SELECT id, n."projectId", n.title, score FROM (${matches}) ranked JOIN "Note" n USING (id)
    ORDER BY (n."projectId" = ${preferredProjectId ?? null}) IS TRUE DESC, "exactIdentifier" DESC, score DESC, id
    LIMIT ${query.limit}
  ) SELECT * FROM links WHERE (SELECT set_config(${RANKED_NOTES}, coalesce(json_agg(id), '[]')::text, true) FROM links) IS NOT NULL`;
}

/** The Notes `rankedNoteLinksQuery` kept that the caller may still read, from a snapshot taken after the ranking. */
export function noteLinksRecheckQuery(scope: SearchScope): Prisma.Sql {
  const s = source(scope, 'note');
  return sql`SELECT d.id FROM "Note" d WHERE d.id IN (SELECT json_array_elements_text(current_setting(${RANKED_NOTES})::json))
    AND ${s.eligible} AND ${s.where}`;
}

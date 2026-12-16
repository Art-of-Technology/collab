# Agent search API

`GET /api/apps/auth/search?query=release+blockers` searches the installation's
current workspace by default. System apps can select an accessible workspace with
`workspace` (slug) or `workspaceId`; a nonempty `workspace` takes precedence.
The existing auth middleware authorizes these selectors before search validation;
non-system apps cannot use them. The API uses the existing app bearer token.
Issue and activity search require `issues:read`; Note search requires `context:read`. Searching all
types requires both. Existing workspace membership and record policies are checked
before retrieval and again before returning content.

## Modes

| `mode` | Behavior |
| --- | --- |
| `hybrid` (default) | Fuse keyword, fuzzy title (typo) and verified semantic rankings using reciprocal rank fusion; complete identifiers come first. |
| `exact` | Case-insensitive ID/key lookup and literal phrase matching in titles and content. |
| `keyword` | PostgreSQL full-text search with the `simple` dictionary. Supports quoted phrases, `OR` and excluded terms. Titles have more weight than body text. |
| `semantic` | Rank verified vectors by cosine similarity; prioritize exact IDs/keys. Returns `503 semantic_unavailable` if query embeddings or verified index entries are unavailable. |
| `fuzzy` | Rank by overlapping word trigrams, accepting at least half of the query's trigrams. Useful for misspellings. |

Hybrid returns `mode: "keyword"` and an explicit `metadata.fallback` reason when
semantic retrieval is unavailable. It never labels lexical or zero-vector results
as semantic. Exact, keyword and fuzzy modes make no embedding or Qdrant requests.

Complete identifiers rank first in every mode: a record ID, an issue key, and a
commit hash (7 to 64 hexadecimal characters with a digit and a letter) or a path
typed whole. A hash or path is complete in a title or body when no letter, digit,
`_`, `.`, `/` or `-` adjoins it; a sentence's full stop may follow. Their
`matchType` is `exact`.

Hybrid's lexical half fuses the keyword ranking with a fuzzy (typo) ranking of
issue and Note titles in PostgreSQL over every match, adding
`1 / (60 + one-based rank)` per ranking, so any offset pages one order. Ties keep
type, source kind and ID. Verified semantic results add their own rank term. The
typo ranking reads titles only: fuzzy ranking of whole sources reads every body
and took 15 to 27 seconds for some queries over the workspace fixture, while
titles are short and indexed, so every page completes and ranks the same way.
Fuzzy mode still reads whole sources, without a time limit.

| `metadata.fallback.reason` | Meaning |
| --- | --- |
| `not_configured` | `QDRANT_URL` or `EMBEDDING_API_URL` is not set. |
| `vector_scope_too_large` | The authorized scope exceeds the 1,024 records one search can verify. Never sampled. |
| `provider_timeout` | The provider did not answer within the 600 ms provider budget. |
| `provider_unavailable` | The provider failed. |
| others | Index state: `empty_scope`, `scope_changed`, `index_configuration_mismatch`, `invalid_embedding_configuration`, `no_verified_embeddings`, `coverage_check_time_limit`, `invalid_query_embedding`. |

## Filters and limits

`type` is `all`, `issue`, `note` or `activity`. Optional filters are `projectId`,
`status`, `assigneeId`, `after` and `before` (inclusive ISO timestamps).
`status` matches the current project status ID or case-insensitive name. Only when
that relation is absent does it match the case-sensitive legacy `statusValue`,
falling back to legacy `status` when `statusValue` is null or empty.
Dates refer to issue/Note `updatedAt` and activity `createdAt`; recent activity on
an older issue remains eligible. Status and assignee filter issues and their activity;
with either filter, an `all` search excludes Notes. Combining these filters with
`type=note` is rejected.

`limit` defaults to 20 and permits 1–50. `offset` defaults to zero. Follow
`pagination.nextOffset`; do not add `limit` yourself, because the budget can shorten
a page. Each request uses current records, so updates between requests can change
ranking. Pagination is not a saved snapshot.

`maxTokens` defaults to 8000 and permits 1024–64000. The entire serialized response
is capped using UTF-8 bytes as a conservative token upper bound for byte-based
model tokenizers. `metadata.budget` reports this estimator and truncation. An
insufficient budget returns `422 budget_too_small` instead of silently losing the
first result. Titles and excerpts are capped at 300 and 1200 characters; fetch the
source record for full content. Lexical search accepts scopes above 50,000
records. Follow the returned offset even when it exceeds 50,000.

Results contain source `id`, `type`, `projectId`, workspace-relative `url`,
`updatedAt`, `title`, `excerpt`, `matchType`, `methods` and `score`. Issues also include their
key, status and assignee; activity includes the parent issue ID. `methods` lists
each contributing ranking once, in the order `exact`, `keyword`, `fuzzy`,
`semantic`. `matchType` is `exact` for a complete identifier, `hybrid` when
semantic and another ranking contributed, and otherwise the single family that did.
Scores are mode-specific, not calibrated confidence probabilities.

`searchWork(caller, query, workspaceSlug)` in `src/lib/agent-search.ts` is the one
service for a verified session or a token caller; the route's
`searchProjectContent` is its token form. `relatedNoteCandidates` in
`src/lib/agent-search-related.ts` returns keyword Note candidates
`{id, projectId, title, url, score}` through the same service and access checks,
for run context (CLB-1567). It sends the workspace and seat reads and the ranking to
the database as one batch in one transaction, so a busy app is asked once rather than
between statements; the ranking statement applies the same access predicates at its
own snapshot, a last statement checks the ranked Notes again on a fresh snapshot, and
each statement gets what is left of the deadline; a lookup admitted after it never ranks.
At most four lookups wait for the database at once; another is refused as `busy` (CLB-1716).

Encrypted Notes, credential/environment/API-key Note types and personal/shared
scope Notes are excluded from this collection endpoint. Project-only Notes use
their project's workspace. Deleted, inaccessible and mismatched activity parents
are excluded, even though activity records have no Issue foreign key.

## Semantic readiness

Both `QDRANT_URL` and `EMBEDDING_API_URL` must be configured. The existing optional
API keys, collection, model and dimensions settings apply. A source default is
not proof of a configured or usable provider. Search does not create collections,
reindex content or mutate any provider configuration.

For the authorized candidate scope, search verifies the collection's cosine vector
dimensions, point identity/type, finite nonzero vectors, matching embedding model
and source timestamps. Issues and Notes use `updatedAt`; activity uses its event
`createdAt`, which does not detect edits to an existing event. Index producers
record `embeddingModel` only when an embedding service produced the vector.
Legacy points without model provenance need an owner-managed reindex before they
can count as verified.

`metadata.vectorCoverage` reports ready/partial/unavailable, the canonical scope
size (`total`), records checked and observed missing/stale/invalid/model-unverified
counts. Uninspected index counts are `null`, not zero. A partial audit searches only
the verified subset and explicitly reports incomplete coverage. All provider waits
of one search share a 600 ms budget: coverage scanning stops when 200 ms remain,
leaving them for the query embedding, and a call still pending at the deadline is
abandoned as `provider_timeout`. Hybrid ranks lexically while the provider answers.
Changed source records lose their stale semantic match before output.

The accepted application's read-only qualification on 8 October 2026 found no
configured Qdrant or embedding endpoint. Production semantic quality, coverage and
freshness are therefore unqualified. Local HTTP fixtures verify the retrieval
contract and ranking mechanics; they do not prove a deployed model's relevance.

## Verification

Run `npm run test:search` with PostgreSQL binaries (`pg_config`, `initdb`, `pg_ctl`)
installed. The tests create and close their own temporary socket-only database;
they do not use `DATABASE_URL`. They execute real PostgreSQL queries, real HTTP
clients against local fixtures, and the authenticated API with executable record
permission predicates. The PostgreSQL regressions cover 50,000 IDs per content
type and activity retrieval across 50,000 authorized parents, including global
ranking and pagination beyond Prisma's bind-parameter limit.
`npm run test:security` includes the search authorization and vector tests alongside
existing security regressions.

## Workspace contract

CLB-1561 freezes the first-release design and local workload before tuning.
The sections above describe the current endpoint. The release removes its 50,000
candidate rejection for lexical work. Semantic qualification remains separate.

### Sources and indexes

Use these row-local expressions in both the migration (CLB-1562) and parameterized
retrieval (CLB-500, CLB-1564). In the table, field names denote quoted columns,
`s(x) = coalesce(x, '')` and `a + b` means `a || ' ' || b`. Every row has
`lower(id)` as an exact lookup. Index `lower("issueKey")` separately on issues.

| Table | Title T | Body B | Time | Source kind |
| --- | --- | --- | --- | --- |
| Issue | title | s(description) | updatedAt | issue |
| Note | title | regexp_replace(content, '<[^>]*>', ' ', 'g') | updatedAt | note |
| BoardItemActivity | action + s(fieldName) | s(details) + s(oldValue) + s(newValue) | createdAt | activity |
| IssueComment | '' | content | updatedAt | comment or reply by parentId |
| AgentRun | '' | s(note) | endedAt | exitNote for finished runs with a nonempty note |

Use `lower(T)` and `lower(B)` for literal and pg_trgm candidates. For keyword
use `setweight(to_tsvector('simple', T), 'A') || setweight(to_tsvector('simple', B), 'B')`
with `websearch_to_tsquery('simple', $1)`. Keep quoted phrases, OR and exclusions.
Resolve a parent key via Issue at query time. Never bake a mutable parent into
a child index. Bound indexed inputs for large values. The migration must also
provide a route to matches beyond that bound (for example, indexed chunks with
boundary rechecks against the source). Verify oversized writes, tail matches
and plans for every eligible table. A prefix alone loses results.

Keep public types issue, note and activity. The last includes current comments,
replies and completed exit notes. Deduplicate by (sourceKind, sourceId) before
paging. Suppress activity copies of those sources even after edits or deletion.
Each child returns its issueId and links to the current parent issue. Notes link
to the current Note. Dates use the source time above. Apply status and assignee
to parents independently of parent update time. Retain the filters, byte budget
and shortened-page nextOffset rules above.

### Access matrix

CLB-1563 supplies userId, workspaceId, allowedProjects, scopes, filters,
authorized predicates and a recheck by type and source ID. Apply the intersection
before scoring or counting and again before display. A revoked row contributes
no content, link, ID or count. Deny unknown scopes.

| Caller or record | Allowed scope |
| --- | --- |
| Workspace token | Active member or owner in selected workspace, issues:read for issues and children, context:read for Notes, both for all. Missing scope or revoked workspace returns 403. |
| Project token or seat | Intersect token, current seat and project restrictions with the above. A filter can only narrow them. The p1 caller cannot see p2, p3 or foreign work. |
| Web All | Verified session and selected route workspace under current record policies. Isolate caches by session and workspace and reauthorize on reload. Keep posts, people and tags. |
| Issue and children | Current issue read policy, matching workspace and project, active parent. Reject orphan, Trash, foreign and mismatched events. Check reply ancestry and run workspace. |
| Note | Current Note policy including folder, expiry, restriction and share checks. Only WORKSPACE, PROJECT or PUBLIC within scope. Exclude personal, shared, encrypted, ENV_VARS, API_KEYS and CREDENTIALS even on a direct match. |
| Run context | Recheck issue before deriving terms from title and description. Intersect caller and seat rights for related Notes. Revocation must also remove suggestions. |

### Ranking and handoffs

CLB-1565 puts complete identifiers (IDs, issue keys, commit hashes and paths)
first. Fuse keyword, typo and available verified semantic rankings in hybrid
by summing `1 / (60 + one-based rank)` per contributing list. Break ties by
type and stable source identity. Preserve explicit modes and matchType, and
list each contributing method once. Bound provider waits within the page
target. An unverified large scope, missing provider, failure or timeout leaves
hybrid lexical results including typo recovery, with a specific fallback reason.
Semantic-only unavailability returns 503 semantic_unavailable. Never sample a
scope and report ready. Keep vectorCoverage under metadata.

Illustrative first page for a reply, with coverage and budget abbreviated:

```json
{
  "query": "Response", "requestedMode": "hybrid", "mode": "keyword",
  "results": [{
    "id": "c1001", "type": "activity", "sourceKind": "reply", "sourceId": "c1001",
    "issueId": "i1", "projectId": "p1", "url": "/w/issues/CLB-500",
    "title": "Reply", "excerpt": "Response", "updatedAt": "2026-01-01T00:00:00.000Z",
    "matchType": "keyword", "methods": ["keyword", "fuzzy"], "score": 0.032787
  }],
  "pagination": {"offset": 0, "nextOffset": 1, "hasMore": true},
  "metadata": {
    "fallback": {"from": "hybrid", "to": "keyword", "reason": "not_configured"},
    "vectorCoverage": {"status": "unavailable", "reason": "not_configured"},
    "budget": {"maxTokens": 8000, "truncated": false}
  }
}
```

CLB-1566 shows ranked work links, methods and fallback in All. CLB-1567 consumes
lexical Note candidates {id, projectId, title, url, score}, prefers the current
project and returns zero to five distinct titles and URLs. Cancel lookup at
250 ms and preserve instructions, acknowledgements, blockers and last exit
note on failure. Example added fields for a project-limited handoff:

```json
{
  "relatedNotes": [
    {"title": "Orbit decision", "url": "/w/notes/n1"},
    {"title": "Orbit decision", "url": "/w/notes/n4"}
  ],
  "relatedSearch": {"mode": "keyword", "fallback": true, "reason": "not_configured"}
}
```

CLB-1568 preserves the JSON including links, pagination, diagnostics and fallback
in the CLI. CLB-1569 repeats the workload, compares equal-access results across
surfaces, checks revocation, records deltas and coordinates release evidence.
Use per-change release requests and a separate approved pre-merge migration
window. Live model qualification and switching stay with CLB-388 and CLB-1298.

### Frozen local protocol

Run from the repository root with the dependencies and PostgreSQL binaries above.

```sh
node --test tests/search/workspace-benchmark.test.cjs
WORKSPACE_BENCHMARK=1 node --test --test-name-pattern='record local workspace' tests/search/workspace-benchmark.test.cjs
```

The first command proves repeatability and accounting. The second deliberately
runs thousands of requests. Use only the disposable socket-only PostgreSQL
cluster created by `seed()` in `tests/search/workspace-fixture.cjs`. Always call
`await db.stop()` in finally. No production load, backups or external providers.

- `recordCounts` covers 6,000 issues, 600 project Notes, 50,400 ordinary events,
  1,000 comments with 1,000 replies and 1,000 completed runs across three
  projects. Today's endpoint sees 57,000 of those 60,000 readable records.
  Activity new values alone contain about 206 MB before compression, mostly
  repeated synthetic prose. There are also 15 hidden controls matching
  hiddenprobe. See `accessMatrix` for the denial cases.
- `queryCases` and `expectedIds` pin STECH-907 (i2), CLB-500 (i1), a full
  synthetic hash (i3), a path (i4), zebralantern at activity 50,400 (a50400)
  and a miss. Require i10 through i14 in that order for both company pool
  and comapny pool. The seed test uses exact and fuzzy probes on a date
  slice. Release verification uses default search across the workspace.
  Orbit decision on i7 has six Note candidates n1 through n6, with n1 and
  n4 local to p1.
- `workload` fixes the CLB-500 phrase “Missing credentials version changelog”
  for exact, keyword, hybrid and semantic, and “comapny pool” for fuzzy.
  Request type all, limit 5, offset 0, default budget, no project restriction.
  The small control adds only after=2026-01-01T00:00:00Z (616 eligible
  records today). Provider configuration is empty. The extra timeout case
  uses a local collection mock that rejects after 50 ms on control hybrid.
- For each scope and mode, measure 100 first pages per phase at each
  `concurrency` (1 then 4). Start a wave together, await all before the next.
  Cold disconnects Prisma before each wave, including reconnect in latency.
  Warm immediately reuses the pool. PostgreSQL and OS caches stay intact.
  Time query validation through service completion with performance.now(),
  including authorization predicates, retrieval, hydration and budget checks.
  Session identity is a local fixture. Exclude HTTP, CLI,
  browser rendering and module load.
- Report nearest-rank p50 and p95 separately for successes and failures,
  counting every thrown error including 422 and request timeouts. Count wrong
  leading IDs, wrong fuzzy order and missing or incorrect hybrid fallback as
  failures. Report separate warm-up failures without dropping timed calls. A provider
  timeout that yields a valid labelled fallback is a successful page. Semantic
  unavailable is a diagnostic. For each supported whole-workspace lexical
  and fallback cell require 100 successes and **p95 < 1,000 ms** (`p95Ms`),
  plus correct results. A fast rejection or missing percentile cannot pass.
  Keep the one-second interactive goal because a rejection gives no estimate
  of retrieval time and the earlier project and Notes timings used different
  scopes. This is a release gate after tuning, never a baseline test assertion.

### Baseline before tuning

Measured 13 December 2026 with fixture revision `213e6d18` on application revision `ffd7924a`, Linux x86-64
KVM, Xeon Platinum 8280L at 2.70 GHz (16 visible CPUs, quota 12, 24 GiB
memory limit), Node 22.24.0, Prisma 6.19.3, PostgreSQL 17.12. The helper
creates the current schema, disables fsync and runs ANALYZE after seeding.
Synthetic repetition and local sockets limit comparisons with deployed latency.
These observations predate the per-call result assertions, warm-up error
reporting and switch from a plain-text fixture to the application HTML helper.
The timed hits were plain text. The regular tests check the control results
against the same data with the updated harness.

Each timing cell is p50 / p95 in ms for 100 calls. Errors and 422s are counts
**per cell**, with 422 included in errors. Where all 100 failed, times describe
rejection only and both success percentiles are absent. No request timed out.

| Scope | Mode | Cold 1 | Warm 1 | Cold 4 | Warm 4 | Errors | 422 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| control | exact | 258.4 / 303.1 | 127.1 / 147.2 | 340.0 / 408.6 | 186.9 / 243.4 | 0 | 0 |
| control | keyword | 283.1 / 336.8 | 139.8 / 162.9 | 346.6 / 393.6 | 191.3 / 228.6 | 0 | 0 |
| control | fuzzy | 272.8 / 314.8 | 140.2 / 165.7 | 364.0 / 419.2 | 211.7 / 273.0 | 0 | 0 |
| control | hybrid | 281.6 / 324.4 | 140.8 / 158.8 | 347.8 / 403.2 | 206.0 / 245.7 | 0 | 0 |
| control | semantic | 268.8 / 312.5 | 126.0 / 147.8 | 320.9 / 372.6 | 197.5 / 258.7 | 100 | 0 |
| workspace | exact | 870.9 / 1008.4 | 776.4 / 865.1 | 1561.5 / 1742.6 | 1387.2 / 1559.6 | 100 | 100 |
| workspace | keyword | 853.5 / 1005.0 | 718.8 / 788.1 | 1485.9 / 1634.0 | 1358.2 / 1476.5 | 100 | 100 |
| workspace | fuzzy | 826.3 / 960.4 | 716.8 / 836.3 | 1461.7 / 1643.9 | 1349.3 / 1466.3 | 100 | 100 |
| workspace | hybrid | 851.0 / 958.0 | 717.8 / 804.4 | 1455.2 / 1612.7 | 1303.5 / 1461.5 | 100 | 100 |
| workspace | semantic | 846.2 / 921.0 | 715.1 / 792.9 | 1461.6 / 1564.6 | 1324.2 / 1498.6 | 100 | 100 |

All 2,000 whole-workspace requests hit the scope limit before ranking.
The successful control covers the four lexical and fallback modes. Its
semantic-only failures are 503 semantic_unavailable with no configured provider.
No workspace cell meets the target. In particular, a sub-second keyword 422
says nothing about the speed of serving the requested results.

Separate warm measurements used one untimed call followed by 100 serial
calls each, with zero errors, 422s or request timeouts.

| Local operation | p50 ms | p95 ms | What ran |
| --- | --- | --- | --- |
| Web All | 8.9 | 13.2 | searchContent for the CLB-500 phrase, real posts, people and tags queries with no matches, fixed session and workspace |
| Run context | 27.7 | 35.1 | runContext for i7 with a previous finished run, no assigned seat and no related lookup |
| Hybrid provider timeout | 171.9 | 192.1 | Date control, injected collection timeout and labelled keyword fallback |

Web and run figures measure existing server work before adding ranked results
and related links. Repeat them with those features enabled to report added
cost. Browser, network and real provider timings require separate evidence.

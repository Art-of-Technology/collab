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

## Semantic index

`agent-search-scope.ts` applies the [access matrix](#access-matrix) rules for
Note scope, type and encryption to both keyword search and vector indexing.
Keyword access depends on the caller. Vector writers reject incompletely
classified Notes. Both writers and maintenance counts exclude restricted and
expired Notes, Notes in trashed folders and Notes without a direct workspace
match. Any linked project must belong to that workspace.

The legacy bulk API applies the same PostgreSQL filters to the `GET` count
(`postgresql.contexts`) and to `POST` before fetching Note bodies. `POST`
reads Notes in ascending `(createdAt, id)` order and resumes after the last
pair on each page. Making an earlier Note private cannot shift the next page.

On create and update, handlers look up the current row using the event's
Note ID and workspace. Single and bulk writers recheck eligibility and
compare the workspace, version, `updatedAt`, title and content with PostgreSQL
before embedding and before and after each upsert attempt. Writers skip
Notes that fail either check before the write.

Qdrant can store a point even if the reply never arrives. The writer runs
the same post-write check and scoped cleanup before retrying or reporting
an error. If this PostgreSQL check times out or returns a recognized
transient Prisma error, the writer retries only the read, retaining all
attempted write IDs for up to three read attempts in total. If the Note is
stale or ineligible, or the check cannot finish, the writer attempts
cleanup without resending the Note.

Qdrant skips a Note write if the point with the same ID has a later ISO
`updatedAt` timestamp, even in another workspace. Refreshing a legacy point
with a missing or empty `updatedAt` requires a workspace match.

Two edits can share a version and a timestamp. The point ID stays the same,
but each upsert request gets a random `writeId` independent of the text.
Before each upsert, the writer reads the stored identifiers and dates,
then rechecks the Note in PostgreSQL. Replacing a point with the same
timestamp requires both the same workspace and the observed write ID.

After Qdrant acknowledges an upsert, the writer reads back only identifiers
and dates for Notes that pass the post-write check. If a point is missing
or only its write ID differs, the writer rechecks the Note. If it is still
current, the writer retries once without embedding it again.
A failed Qdrant readback alone does not trigger deletion.

Bulk sync counts fetched Notes in `stats.contexts.total`. A Note counts
toward `stats.contexts.synced` only if the stored point ID, source ID,
workspace, update time and write ID match. Even a zero vector can count
as synced. Search checks [semantic readiness](#semantic-readiness) separately.
A skipped conditional write adds no error. A failed embedding or Qdrant
read adds one error to `stats.contexts.errors` per Note in that request.
If an upsert fails or its post-write check cannot complete, bulk sync
counts one error per submitted Note even when both fail. Each failed
removal adds one error separately.

On a deletion event or an update with no eligible row, cleanup reads the
stored `updatedAt` and `writeId`. Before an initial write, a missing eligible
row or a later `updatedAt` in PostgreSQL triggers the same check. Cleanup
stops if the point is missing or the Note is eligible in that workspace
at the stored timestamp.

Each Note deletion matches the point ID, `workspaceId`, `updatedAt` and
`writeId`. Fields missing on a legacy point must still be empty at deletion.

A single Note sync reuses its embedding and records each `writeId` at dispatch,
including contested retries. If the writer cannot read the point or recheck
the Note before a retry, it leaves the point in place while retries remain.
If it gives up at that step, it cleans up its unverified attempts.

For a stale, ineligible or unverified Note, single-write cleanup can
match any ID the call attempted, even if its last retry never reached Qdrant.
Bulk cleanup after a write matches only that upsert's `writeId`.

Qdrant checks the IDs at deletion even if the retry saw no point. This
can catch an earlier attempt that arrives between the read and the delete.
An independent replacement survives even if an edit during backoff kept
the same version and timestamp.

Removing an unverified point can leave an eligible Note out of semantic
results until the next sync. A failed deletion or a write that arrives
after the final deletion can leave an unverified point in the index.
The foreground sync schedules no background cleanup.

Skipping a stale Note succeeds if no request failed. After a single write
fails, a skipped retry preserves the original error. Only a retry that
confirms a current point clears it. If the post-write check cannot finish,
the single writer reports the original write error, or the read error if
no write failed. Cleanup retries a temporary deletion failure without
repeating the write. If cleanup also fails, the single writer preserves
the original error and logs `Qdrant Note cleanup failed` without Note data
or the provider's error message.

Moving a folder to Trash or reaching an expiry time emits no Note event, so
neither change alone triggers cleanup. CLB-393 retires these legacy handlers
and the bulk API before activation.

Single and bulk writes for issues, Notes and issue activity include only
identifiers (including issue keys), record type, embedding model and dates
in Qdrant point payloads. Eligible titles, descriptions, Note bodies and
activity details go to the configured embedding service and never enter the
payload. This change activates no services and runs no backfill. Historical
points may retain source text until a writer replaces or deletes them.
Agent search checks current access in PostgreSQL before returning a result.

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
node --test tests/search/workspace-benchmark.test.cjs tests/search/workspace-acceptance.test.cjs
WORKSPACE_BENCHMARK=1 node --test --test-name-pattern='Given the CLB-1561 workload' tests/search/workspace-acceptance.test.cjs
```

The first command proves repeatability and accounting. The second deliberately
runs thousands of requests. Use only the disposable socket-only PostgreSQL
cluster created by `seed()` in `tests/search/workspace-fixture.cjs`. Always call
`await db.stop()` in finally. No production load, backups or external providers.

- `recordCounts` covers 6,000 issues, 600 project Notes, 50,400 ordinary events,
  1,000 comments with 1,000 replies and 1,000 completed runs across three
  projects. The baseline endpoint saw 57,000 of those 60,000 readable records.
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
  records for vector coverage). Provider configuration is empty. The extra timeout case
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

## First release

**Signoff pending.** CLB-1569 covers the local release checks. Only Collab
Release can supply deployment and first-use evidence after separate approval.
Keep CLB-1298 open for live semantic qualification. No provider switch,
production load test or production data change is part of these checks.

### Reproduction and results

On 17 December 2026 the CLB-1561 protocol ran against application revision
`fb1519a9` on the same CPU model, quota, memory limit and software versions
as the baseline. Other local checks overlapped the timing run.
The acceptance suite applies the existing
`20261214000100_workspace_search` index migration to the disposable seed.
The 60,000 readable records now include comments, replies and completed run
notes in lexical ranking. The vector coverage count remains 57,000 because
those 3,000 additions are lexical only.

Run the two commands under [Frozen local protocol](#frozen-local-protocol).
The second enables the full timing gate. Without the environment variable,
the acceptance suite checks the requests and four surfaces once without
making a percentile claim. Use the emitted JSON for unrounded timings.

Each cell below gives p50 / p95 in milliseconds for 100 requests. Semantic
cells measure time to the expected 503 response only. No success percentile
exists for them.

| Scope | Mode | Cold 1 | Warm 1 | Cold 4 | Warm 4 | Errors per cell |
| --- | --- | --- | --- | --- | --- | --- |
| control | exact | 194.8 / 233.8 | 42.5 / 58.6 | 201.0 / 217.8 | 50.9 / 72.5 | 0 |
| control | keyword | 196.8 / 223.7 | 56.0 / 69.7 | 194.0 / 212.5 | 60.3 / 79.3 | 0 |
| control | fuzzy | 240.1 / 271.4 | 99.6 / 116.8 | 243.9 / 272.3 | 105.4 / 155.2 | 0 |
| control | hybrid | 259.2 / 295.3 | 84.3 / 111.6 | 268.0 / 307.9 | 93.0 / 130.2 | 0 |
| control | semantic | 125.3 / 152.4 | 6.2 / 8.1 | 124.2 / 140.3 | 7.8 / 14.0 | 100 |
| workspace | exact | 194.0 / 223.1 | 36.0 / 55.3 | 198.0 / 235.3 | 43.8 / 61.3 | 0 |
| workspace | keyword | 197.0 / 233.5 | 53.8 / 70.0 | 206.0 / 267.3 | 58.2 / 79.5 | 0 |
| workspace | fuzzy | 265.6 / 306.4 | 96.9 / 133.8 | 274.6 / 320.4 | 101.4 / 147.1 | 0 |
| workspace | hybrid | 416.0 / 458.5 | 272.3 / 355.3 | 436.9 / 536.5 | 320.7 / 458.2 | 0 |
| workspace | semantic | 127.3 / 169.1 | 6.2 / 8.3 | 129.2 / 151.7 | 6.8 / 13.1 | 100 |

All 3,200 supported requests passed, including 1,600 whole-workspace
requests that previously hit the scope limit. The slowest workspace p95
was 536.5 ms (hybrid, cold, concurrency 4), below 1,000 ms.
There were zero 422s or request timeouts. All 800 semantic requests
returned `503 semantic_unavailable` as expected. The baseline rejected all
2,000 workspace calls with 422, so there is no successful workspace latency
to subtract. Control keyword warm p95 at concurrency one went from 162.9
to 69.7 ms.

Separate warm serial measurements had no failed warm-ups, errors, 422s or
request timeouts. Deltas compare 100 calls per operation with the baseline.
The run measurement includes the overlapping note lookup.

| Operation | p50 / p95 (ms) | Change in p50 / p95 (ms) |
| --- | --- | --- |
| Web All with work | 287.8 / 373.9 | +278.9 / +360.7 |
| Run context with five links | 30.5 / 49.6 | +2.8 / +14.5 |
| Control provider timeout | 133.7 / 183.2 | -38.2 / -8.9 |

### Access and ranking

- With the same reader, all nine default-mode queries agreed on the first
  five IDs (or fewer), URLs, methods and `not_configured` fallback across
  Web All's server action, the search route and CLI JSON. The test runs the
  CLI against a loopback route with a fixed authenticated identity. The
  separate web suite renders All and reopens it with the same query cache.
- Both keys, the hash, path and late event led their respective queries.
  An issue key can also return its activities below the issue. Both spellings
  returned i10–i14 in order. The absent term and hidden controls had no hits.
- Restricting the six Orbit notes left just i7 on all three search surfaces,
  no next page, one web result and 56,994 vector-eligible rows. Run context
  went from five links to none. A p1 seat saw i10 and i13 for the phrase
  “company pool” and only n1 and n4 in the handoff. Missing scopes and
  revoked membership returned 403 from the search service.
- With a failing collection provider, hybrid reported `provider_unavailable`
  on a note query. Run context made no additional provider call. The keyword
  lookup returned five distinct authorized links within 250 ms with n1 and
  n4 first. A failed lookup returned no links and reported `unavailable`.
  The rest of the handoff matched, including the prior exit note.

### Plans and browser

Separate whole-workspace probes used the same seed and indexes. In a local
transaction with JIT off, run `EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)` on
the bound `lexicalQuery` or `hybridLexicalQuery` for each workload request
after resolving the reader's scope. These are single ranking statements,
excluding access resolution, hydration and vector counts.

| Mode | Plan / execute (ms) | Observed plan |
| --- | --- | --- |
| Exact | 25.0 / 14.6 | Activity title and body trigram indexes |
| Keyword | 16.4 / 18.4 | Full-text bitmap probes across all five source tables |
| Fuzzy | 24.9 / 79.4 | Issue and activity title and body trigram indexes |
| Hybrid | 33.2 / 119.3 | Full-text and title rankings combined with in-memory sorts |

All four plans used overflow indexes. In a separate headless Chromium
158.0.8127.0 probe, 100 fresh mounts after one warm-up of the production
React `SearchResults` component took 1.3 / 2.4 ms p50 / p95. The probe
supplied the local Web All response, stubbed navigation and links, flushed
React synchronously, forced layout and checked the CLB-500 link and fallback
text on each mount. This excludes stylesheet loading, network, hydration and
paint. There is no comparable browser baseline. Measure navigation to usable
links separately at first use.

### Rollout and first use

1. After approval, Collab Release checks that the approved search migration
   window is complete and the indexes are present before deploying readers.
   Confirm the merged service, API, web and run-context revisions with
   `collab live --commit <merge-sha>` for each release request. This evidence
   change adds no migration. Keep provider configuration unchanged.
2. Check the installed CLI against the deployed API. The local CLI was
   0.17.6. Check `collab schema` for search and run context. Existing JSON
   clients should tolerate extra fields and handle absent diagnostics on older
   servers. Upgrade clients that discard methods, pagination or related links
   before counting them as verified. No CLI publication is needed here.
3. Use one authorized reader with equal web and token access, existing
   non-sensitive examples and no project filter. Compare Web All, API
   `GET /api/apps/auth/search` and `collab search --query "<phrase>" --limit 5`
   in the same workspace. Record first-page latency, ordered top five links,
   methods and any fallback reason. Check an issue key, full commit hash
   and path lead, then compare a known phrase with a one-transposition typo.
   Confirm a labelled fallback where already available. Do not interrupt
   a provider to manufacture one.
4. Reopen the query after switching workspace and session with approved test
   accounts. Check the loading state and final links, counts and pagination
   for isolation. Use existing access differences only.
5. At one real assigned seat start, inspect `collab run context <issue-key>`.
   Check the previous handoff, keyword status, current-project preference and
   at most five distinct suggestions. Follow one permitted link and record
   whether the note helped the seat. A successful keyword lookup has no
   fallback even when hybrid search falls back. Record a missing link or
   timeout as incomplete first-use evidence.
6. Attach the approval, merge commits, UTC time, client version, per-surface
   results, timings and redacted first-use outcome to the release request.
   Keep signoff pending for any missing check. On an access or availability
   regression, stop rollout, revert the affected app version to the last
   verified build and repeat the safe checks. Leave the indexes in place.
   Any later removal requires a separate approved window.

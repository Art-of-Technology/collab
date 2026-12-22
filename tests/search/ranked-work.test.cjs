const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, statSync } = require('node:fs');
const { resolve } = require('node:path');
const { Prisma, PrismaClient } = require('@prisma/client');
const { seed, services, queryCases, expectedIds, p95Ms, controlAfter, related } = require('./workspace-fixture.cjs');
const { load } = require('../security/helpers.cjs');

// CLB-1565: complete identifiers lead, hybrid fuses keyword and typo rankings with each contributor named once,
// and a missing, slow or failing provider leaves labelled keyword results.
const context = { user: { id: 'reader' }, workspace: { id: 'w', slug: 'w' }, token: { scopes: ['issues:read', 'context:read'] } };

// The search service with a configured provider whose collection call behaves as `getCollection` says.
function withProvider(raw, getCollection) {
  const prisma = raw.$extends(load('src/lib/issue-visibility.ts').issueVisibilityExtension(Prisma.dmmf.datamodel.models));
  const deps = { '@/lib/prisma': { prisma }, zod: require('zod') };
  const query = load('src/lib/agent-search-query.ts', deps, { Buffer });
  const vectors = load('src/lib/agent-search-vectors.ts', {
    '@qdrant/js-client-rest': { QdrantClient: class { getCollection() { return getCollection(); } } },
    './embedding': { createEmbeddingService: () => ({ dimensions: 2, model: 'fixture-model' }) },
    './qdrant-sync': { cuidToUuid: id => id }, './agent-search-query': query,
  }, { process: { env: { QDRANT_URL: 'mock', EMBEDDING_API_URL: 'mock' } }, setTimeout, clearTimeout });
  const service = load('src/lib/agent-search.ts', {
    ...deps, '@/lib/oauth-scopes': load('src/lib/oauth-scopes.ts'), '@/lib/html-sanitizer': load('src/lib/html-sanitizer.ts'),
    './agent-search-query': query, './agent-search-lexical': load('src/lib/agent-search-lexical.ts', deps), './agent-search-vectors': vectors,
  }, { Buffer, setTimeout, clearTimeout });
  return { service, query, search: request => service.searchProjectContent(context, query.searchQuerySchema.parse(request)) };
}

const ids = page => Array.from(page.results, row => row.id);
let db, search, provider;
before(async () => {
  db = await seed();
  // The search indexes production has, so the plans under test are the ones it runs.
  db.psql(readFileSync(resolve('prisma/migrations/20261214000100_workspace_search/migration.sql'), 'utf8'));
  db.psql(readFileSync(resolve('prisma/migrations/20261222000100_note_body_words/migration.sql'), 'utf8'));
  search = services(db.prisma).search;
  provider = getCollection => withProvider(db.prisma, getCollection);
});
after(async () => { await db?.stop(); });

test('Given STECH-907, a fixture commit hash or a path, when searching each, then its exact record ranks first', async () => {
  for (const name of ['key', 'hash', 'path']) {
    for (const mode of [undefined, 'keyword', 'exact']) {
      const page = await search({ query: queryCases[name], ...(mode && { mode }) });
      assert.equal(page.results[0]?.id, expectedIds[name][0], `${name} in ${mode ?? 'default'} mode`);
      assert.equal(page.results[0].matchType, 'exact', `${name} in ${mode ?? 'default'} mode explains the exact match`);
    }
  }
  // Part of an identifier is not the identifier: a prefix of the hash or of the path is an ordinary match.
  for (const partial of [queryCases.hash.slice(0, 20), 'agent-search.t']) {
    const page = await search({ query: partial });
    assert.ok(page.results.every(row => row.matchType !== 'exact'), partial);
  }
});

test('Given comapny pool and company pool, when using default search, then the same five IDs lead in the same order', async () => {
  const correct = await search({ query: queryCases.correct });
  const typo = await search({ query: queryCases.typo });
  assert.deepEqual(ids(correct).slice(0, 5), expectedIds.correct);
  assert.deepEqual(ids(typo).slice(0, 5), expectedIds.typo);
  for (const page of [correct, typo]) {
    assert.equal(page.requestedMode, 'hybrid');
    assert.equal(page.mode, 'keyword');
    assert.equal(page.metadata.fallback.reason, 'not_configured');
  }
  // The misspelling is found by typo recovery alone, and says so.
  for (const row of typo.results.slice(0, 5)) assert.deepEqual(Array.from(row.methods), ['fuzzy']);
  for (const row of typo.results.slice(0, 5)) assert.equal(row.matchType, 'fuzzy');
  // One ranking for every page: following nextOffset one result at a time gives the same order, once each.
  for (const query of [queryCases.correct, queryCases.typo]) {
    const seen = [];
    let offset = 0;
    while (offset !== null && seen.length < 5) {
      const page = await search({ query, limit: 1, offset });
      seen.push(...ids(page));
      offset = page.pagination.nextOffset;
    }
    assert.deepEqual(seen, expectedIds.correct, query);
  }
});

test('Given a long plain-language query, default search returns a whole-workspace page within the target', async t => {
  const query = 'please find the issue where we discussed the company pool migration and the release checklist for the new search ranking with typo recovery and provider budget limits';
  // Keep one typo-only hit so dropping the ranking for long queries cannot pass.
  const where = { id: 'i6000' };
  const original = await db.prisma.issue.findUniqueOrThrow({ where, select: { title: true, updatedAt: true } });
  await db.prisma.issue.update({ where, data: { title: query.replace('company', 'comapny') } });
  t.after(() => db.prisma.issue.update({ where, data: original }));
  const started = performance.now();
  const page = await search({ query });
  const elapsed = performance.now() - started;
  assert.ok(elapsed < p95Ms, `long hybrid query took ${elapsed.toFixed(1)} ms`);
  assert.equal(page.requestedMode, 'hybrid');
  assert.equal(page.metadata.fallback.reason, 'not_configured');
  assert.deepEqual(ids(page), ['i6000']);
  assert.deepEqual(Array.from(page.results[0].methods), ['fuzzy']);
});

test('Given multiple matching methods, when fusing rankings, then each result lists all contributors once', async () => {
  const page = await search({ query: queryCases.correct });
  for (const row of page.results.slice(0, 5)) {
    assert.deepEqual(Array.from(row.methods), ['keyword', 'fuzzy'], row.id);
    assert.equal(row.matchType, 'keyword');
  }
  // Ranks, not raw scores, decide: two first places outrank one first place, whatever the scores.
  const { fuseSearchResults } = provider(() => {}).query;
  const lexical = [
    { id: 'both', type: 'issue', score: 2 / 61, exactIdentifier: false, matchType: 'keyword', methods: ['keyword', 'fuzzy'] },
    { id: 'typo', type: 'issue', score: 1 / 62, exactIdentifier: false, matchType: 'fuzzy', methods: ['fuzzy', 'fuzzy'] },
  ];
  const semantic = [
    { id: 'typo', type: 'issue', score: 0.99, exactIdentifier: false, matchType: 'semantic' },
    { id: 'both', type: 'issue', score: 0.2, exactIdentifier: false, matchType: 'semantic' },
    { id: 'meaning', type: 'note', score: 0.1, exactIdentifier: false, matchType: 'semantic' },
  ];
  const fused = fuseSearchResults(lexical, semantic, true);
  assert.deepEqual(Array.from(fused, r => r.id), ['both', 'typo', 'meaning']);
  assert.deepEqual(Array.from(fused, r => [...r.methods]), [['keyword', 'fuzzy', 'semantic'], ['fuzzy', 'semantic'], ['semantic']]);
  assert.deepEqual(Array.from(fused, r => r.matchType), ['hybrid', 'hybrid', 'semantic']);
  assert.ok(Math.abs(fused[0].score - (2 / 61 + 1 / 62)) < 1e-12);
  // Equal sums keep a stable order: type, then source identity.
  const tied = fuseSearchResults([{ id: 'b', type: 'note', score: 1, exactIdentifier: false, matchType: 'keyword' }],
    [{ id: 'a', type: 'note', score: 1, exactIdentifier: false, matchType: 'semantic' }]);
  assert.deepEqual(Array.from(tied, r => r.id), ['a', 'b']);
});

test('Given no provider, timeout or failure, when requesting hybrid, then return lexical results with mode keyword and a specific fallback reason', { timeout: 30000 }, async () => {
  const request = { query: queryCases.phrase, after: controlAfter };
  const timeout = () => Promise.reject(Object.assign(new Error('timed out'), { name: 'QdrantClientTimeoutError' }));
  const cases = [
    ['not_configured', request => search(request)],
    ['provider_timeout', request => search(request, 'timeout')],
    ['provider_timeout', provider(timeout).search],
    ['provider_unavailable', provider(() => Promise.reject(new Error('connection refused'))).search],
  ];
  for (const [reason, run] of cases) {
    const page = await run(request);
    assert.equal(page.requestedMode, 'hybrid');
    assert.equal(page.mode, 'keyword', reason);
    assert.deepEqual({ ...page.metadata.fallback }, { from: 'hybrid', to: 'keyword', reason });
    assert.equal(page.metadata.vectorCoverage.status, 'unavailable');
    assert.equal(page.results[0].id, expectedIds.phrase[0], reason);
    assert.ok(page.results.every(row => !row.methods.includes('semantic')), reason);
  }
  // A provider that never answers is cut off within the page target, and typo recovery still runs.
  const started = Date.now();
  const stalled = await provider(() => new Promise(() => {})).search({ query: queryCases.typo, after: controlAfter });
  assert.ok(Date.now() - started < 1000, `stalled provider took ${Date.now() - started} ms`);
  assert.equal(stalled.metadata.fallback.reason, 'provider_timeout');
  assert.deepEqual(ids(stalled).slice(0, 5), expectedIds.typo);
  // The whole workspace is too large to verify: never sampled, and said so. Typo ranking reads titles only, so the
  // page keeps to its target even here.
  const wide = Date.now();
  const large = await provider(() => { throw new Error('the scope was never checked'); }).search({ query: queryCases.phrase });
  assert.ok(Date.now() - wide < 1500, `whole-workspace hybrid took ${Date.now() - wide} ms`);
  assert.equal(large.metadata.fallback.reason, 'vector_scope_too_large');
  assert.equal(large.results[0].id, expectedIds.phrase[0]);
  assert.deepEqual(Array.from(large.results[0].methods), ['keyword', 'fuzzy']);
});

test('Given unavailable vectors, when requesting semantic only, then return 503 semantic_unavailable', async () => {
  for (const run of [request => search(request), provider(() => Promise.reject(new Error('down'))).search]) {
    await assert.rejects(run({ query: queryCases.phrase, mode: 'semantic', after: controlAfter }), { status: 503, code: 'semantic_unavailable' });
  }
});

test('Given no matches, when searching, then return an empty page with no next offset', async () => {
  for (const mode of [undefined, 'exact', 'keyword', 'fuzzy']) {
    const page = await search({ query: queryCases.absent, ...(mode && { mode }) });
    assert.deepEqual(ids(page), []);
    assert.deepEqual({ ...page.pagination }, { offset: 0, nextOffset: null, hasMore: false });
  }
});

test('Given Orbit decision, when a verified session or a run asks for related Notes, then scoped candidates carry id, project, title, link and score', async () => {
  const { service, query } = provider(() => {});
  const relatedNotes = load('src/lib/agent-search-related.ts', { './agent-search': service, './agent-search-query': query });
  const session = { kind: 'session', userId: 'reader', workspaceId: 'w' };
  const candidates = await relatedNotes.relatedNoteCandidates(session, related.query, { workspaceSlug: 'w' });
  assert.deepEqual(candidates.map(c => c.id).sort(), related.ids);
  for (const candidate of candidates) {
    assert.deepEqual(Object.keys(candidate).sort(), ['id', 'projectId', 'score', 'title', 'url']);
    assert.equal(candidate.title, related.query);
    assert.equal(candidate.url, `/w/notes/${candidate.id}`);
    assert.ok(candidate.score > 0);
  }
  const local = await relatedNotes.relatedNoteCandidates(session, related.query, { workspaceSlug: 'w', projectId: 'p1' });
  assert.deepEqual(local.map(c => c.id).sort(), related.local);
  // A session search is the same service as a token search: same pages for the same access.
  const page = await service.searchWork(session, query.searchQuerySchema.parse({ query: queryCases.typo }), 'w');
  assert.deepEqual(ids(page).slice(0, 5), expectedIds.typo);
  const revoked = { kind: 'session', userId: 'stranger', workspaceId: 'w' };
  await assert.rejects(relatedNotes.relatedNoteCandidates(revoked, related.query), { status: 403 });
});

// Keep the blocking lock until the original backend is reusable with its prior settings.
async function blockedLookup(t, delayWorkspace) {
  const client = new PrismaClient({ datasourceUrl: db.url + '&connection_limit=1' });
  t.after(() => client.$disconnect());
  const { service, query } = withProvider(client, () => {});
  const notes = load('src/lib/agent-search-related.ts', { './agent-search': service, './agent-search-query': query });
  const session = { kind: 'session', userId: 'reader', workspaceId: 'w' };
  const settings = () => client.$queryRaw`SELECT pg_backend_pid() AS pid, current_setting('statement_timeout') AS timeout`;
  const before = await settings();
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  await db.prisma.$transaction(async tx => {
    const waiting = () => tx.$queryRaw`SELECT relation::regclass::text AS name FROM pg_locks
      WHERE pid = ${before[0].pid} AND NOT granted`;
    async function observe(name) {
      const end = Date.now() + 1000;
      let blocked;
      do {
        await sleep(5);
        blocked = await waiting();
      } while (!blocked.length && Date.now() < end);
      assert.deepEqual(blocked, [{ name: '"' + name + '"' }]);
    }
    if (delayWorkspace) {
      await tx.$executeRaw`LOCK TABLE "AgentSeat" IN ACCESS EXCLUSIVE MODE`;
      await tx.$executeRaw`SAVEPOINT seat_locked`;
      await tx.$executeRaw`LOCK TABLE "Workspace" IN ACCESS EXCLUSIVE MODE`;
    } else {
      await tx.$executeRaw`LOCK TABLE "Note" IN ACCESS EXCLUSIVE MODE`;
    }
    // Give the two-lock case extra time to distinguish a shared deadline from a fresh timeout per read.
    const deadline = Date.now() + (delayWorkspace ? 700 : 250);
    const lookup = notes.relatedNoteCandidates(session, related.query, { deadline })
      .then(() => 'completed', error => error.code);
    if (delayWorkspace) {
      await observe('Workspace');
      await sleep(450);
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT seat_locked`;
    }
    await observe(delayWorkspace ? 'AgentSeat' : 'Note');
    assert.equal(await Promise.race([lookup, sleep(1500)]), 'timeout');
    assert.deepEqual(await waiting(), []);
    assert.deepEqual(await settings(), before);
    assert.ok(Date.now() < deadline + 250, 'connection held past the shared deadline');
  });
}

test('A blocked related Note ranking times out in PostgreSQL and releases the only connection', t => blockedLookup(t, false));
test('Related Note workspace and seat checks share one deadline', t => blockedLookup(t, true));

test('An expired related Note lookup cannot start a fresh search', async () => {
  const { service, query } = provider(() => {});
  const notes = load('src/lib/agent-search-related.ts', { './agent-search': service, './agent-search-query': query });
  const session = { kind: 'session', userId: 'reader', workspaceId: 'w' };
  await assert.rejects(notes.relatedNoteCandidates(session, related.query, { deadline: Date.now() - 1 }), { code: 'timeout' });
});

test('Related Notes prefer the issue project before limiting and do not spend the page budget on excerpts', async () => {
  const { service, query } = provider(() => {});
  const notes = load('src/lib/agent-search-related.ts', { './agent-search': service, './agent-search-query': query });
  const session = { kind: 'session', userId: 'reader', workspaceId: 'w' };
  // More than a page of higher-scoring hits, with long excerpts. The local match is beyond the indexed prefix.
  await db.prisma.note.createMany({ data: Array.from({ length: 12 }, (_, i) => ({
    id: 'handoff' + i, title: 'Memo', content: i ? 'starboard '.repeat(5) + '文 '.repeat(800) : 'filler '.repeat(1300) + 'starboard',
    authorId: 'owner', workspaceId: 'w', projectId: i ? 'p2' : 'p1', scope: 'PROJECT',
  })) });
  const found = await notes.relatedNoteCandidates(session, 'starboard', { preferredProjectId: 'p1', limit: 5 });
  assert.deepEqual(Array.from(found, n => n.id), ['handoff0', 'handoff1', 'handoff10', 'handoff11', 'handoff2']);
});

test('Related keyword lookup finds tail matches in long Notes', async t => {
  const { service, query } = provider(() => {});
  const notes = load('src/lib/agent-search-related.ts', { './agent-search': service, './agent-search-query': query });
  const session = { kind: 'session', userId: 'reader', workspaceId: 'w' };
  await db.prisma.note.createMany({ data: Array.from({ length: 12 }, (_, i) => ({
    id: 'memo' + i, title: 'Memo', content: 'some words for testing the body length. '.repeat(1000) + 'tailprobe',
    authorId: 'owner', workspaceId: 'w', projectId: 'p1', scope: 'PROJECT',
  })) });
  const text = 'tailprobe or readable or verdict or issue or handoff or budget or project or timeout or search or lookup or keyword or related';
  const times = [];
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    const found = await notes.relatedNoteCandidates(session, text, { preferredProjectId: 'p1', limit: 5 });
    times.push(Math.round(performance.now() - start));
    assert.equal(found.length, 5);
    assert.ok(found.every(n => n.id.startsWith('memo')));
  }
  t.diagnostic(`Related Note lookup in ms: ${times.join(', ')}`);
  if (process.env.WORKSPACE_BENCHMARK === '1') {
    assert.ok(times.filter(ms => ms < 250).length >= 3, `Related Note lookup in ms: ${times.join(', ')}`);
  }
});

test('Related words find a decision at the end of a million-character Note within the handoff budget', async t => {
  const { service, query } = provider(() => {});
  const notes = load('src/lib/agent-search-related.ts', { './agent-search': service, './agent-search-query': query });
  const session = { kind: 'session', userId: 'reader', workspaceId: 'w' };
  const data = [
    ['tail', 'Memo', 'ordinary paragraph. '.repeat(50000) + '<p>Ballast</p>'],
    ['title', 'Keelhaul', 'Memo'],
    ['unrelated', 'Memo', '<p class="ballast">ballasting</p>'],
  ].map(([id, title, content]) => ({ id, title, content, authorId: 'owner', workspaceId: 'w', projectId: 'p1', scope: 'PROJECT' }));
  await db.prisma.note.createMany({ data });
  const text = 'keelhaul or ballast or seaward or windward or rigging or mizzen or leeward or anchors or rudder or sails or bridge or chart';
  const times = [];
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    const found = await notes.relatedNoteCandidates(session, text, { preferredProjectId: 'p1', limit: 5 });
    times.push(Math.round(performance.now() - start));
    assert.deepEqual(Array.from(found, n => n.id), ['title', 'tail']);
  }
  t.diagnostic(`Million-character Note lookup in ms: ${times.join(', ')}`);
  if (process.env.WORKSPACE_BENCHMARK === '1') {
    assert.ok(times.filter(ms => ms < 250).length >= 3, `Million-character Note lookup in ms: ${times.join(', ')}`);
  }
});

test('Related words match whole words that begin or end with a non-ASCII letter or touch an underscore', async () => {
  const { service, query } = provider(() => {});
  const notes = load('src/lib/agent-search-related.ts', { './agent-search': service, './agent-search-query': query });
  const session = { kind: 'session', userId: 'reader', workspaceId: 'w' };
  const data = [
    ['turkish-title', 'Çözüm kaydı', '<p>sonuç</p>'],
    ['turkish-body', 'Memo', '<p>ölçüm sonucu</p>'],
    ['snake', 'Memo', '<p>bilge_pump</p>'],
    ['longer', 'Memo', '<p>ölçümler kaydıyla bilges</p>'],
  ].map(([id, title, content]) => ({ id, title, content, authorId: 'owner', workspaceId: 'w', projectId: 'p1', scope: 'PROJECT' }));
  await db.prisma.note.createMany({ data });
  const find = async text => Array.from(await notes.relatedNoteCandidates(session, text, { preferredProjectId: 'p1', limit: 5 }), n => n.id);
  const found = [await find('kaydı or windward'), await find('ölçüm or windward'), await find('bilge or windward')];
  assert.deepEqual(found, [['turkish-title'], ['turkish-body'], ['snake']]);
});

// CLB-1716: production's app runs at its one-core limit, so each turn of the app between two statements costs
// 30 to 90 ms. A lookup that needs the app between its reads cannot finish in the budget there.
test('A related Note lookup finishes within 250 ms while the app takes 30 ms to answer each turn', async () => {
  const { service, query } = provider(() => {});
  const notes = load('src/lib/agent-search-related.ts', { './agent-search': service, './agent-search-query': query });
  const session = { kind: 'session', userId: 'reader', workspaceId: 'w' };
  const lookup = () => notes.relatedNoteCandidates(session, related.query, { preferredProjectId: 'p1', limit: 5, deadline: Date.now() + 250 });
  assert.equal((await lookup()).length, 5);
  // Every timer turn holds the app for 30 ms, so every answer from the database waits for one.
  const busy = setInterval(() => { const until = Date.now() + 30; while (Date.now() < until); }, 0);
  try {
    const outcomes = [];
    for (let i = 0; i < 5; i++) outcomes.push(await lookup().then(found => found.length, error => error.code));
    assert.ok(outcomes.filter(found => found === 5).length >= 4, `outcomes: ${outcomes.join(', ')}`);
  } finally {
    clearInterval(busy);
  }
});

test('Related Note lookups waiting for a busy pool time out near their deadline, stay bounded, and never rank once expired', async t => {
  // PostgreSQL's own statement log says what each connection ran; the cluster writes it beside its socket directory.
  const log = resolve(new URL(db.url).searchParams.get('host'), 'server.log');
  db.psql("ALTER SYSTEM SET log_statement = 'all'; SELECT pg_reload_conf();");
  t.after(() => db.psql('ALTER SYSTEM RESET log_statement; SELECT pg_reload_conf();'));
  const client = new PrismaClient({ datasourceUrl: db.url + '&connection_limit=1' });
  t.after(() => client.$disconnect());
  const { service, query } = withProvider(client, () => {});
  const notes = load('src/lib/agent-search-related.ts', { './agent-search': service, './agent-search-query': query });
  const session = { kind: 'session', userId: 'reader', workspaceId: 'w' };
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  await sleep(100);
  const from = statSync(log).size;
  // The only connection is taken before any lookup asks for one.
  let taken;
  const holding = new Promise(resolve => { taken = resolve; });
  const held = client.$transaction(async tx => { await tx.$queryRaw`SELECT 1`; taken(); await sleep(800); }, { timeout: 5000 });
  await holding;
  const started = Date.now();
  const outcomes = await Promise.all(Array.from({ length: 6 }, () => notes.relatedNoteCandidates(session, related.query, { deadline: started + 250 })
    .then(() => 'completed', error => `${error.code} after ${Date.now() - started >= 450 ? 'too long' : 'the deadline'}`)));
  // Four wait for a connection and give up near the deadline; the rest are refused at once rather than queued.
  assert.deepEqual(outcomes.sort(), [...Array(2).fill('busy after the deadline'), ...Array(4).fill('timeout after the deadline')]);
  await held;
  // Each of the four reaches the database late, stops at its first statement and releases the connection.
  const written = () => readFileSync(log, 'utf8').slice(from);
  for (let waited = 0; (written().match(/outside the valid range for parameter "statement_timeout"/g) ?? []).length < 4 && waited < 3000; waited += 50) await sleep(50);
  assert.equal((written().match(/outside the valid range for parameter "statement_timeout"/g) ?? []).length, 4, written());
  assert.ok(!/WITH links AS MATERIALIZED|"public"\."Workspace"/.test(written()), 'an expired lookup read or ranked');
  // With the expired ones settled, a fresh lookup is admitted and answered.
  assert.ok((await notes.relatedNoteCandidates(session, related.query, { deadline: Date.now() + 1000 })).length > 0);
});

test('A related Note whose expiry has passed stays hidden from a reader who did not write it, whatever the database session time zone', async t => {
  // Prisma stores UTC in timestamp columns; a session west of UTC must not see an expired Note as current.
  const client = new PrismaClient({ datasourceUrl: db.url + '&options=' + encodeURIComponent('-c TimeZone=America/Los_Angeles') });
  t.after(() => client.$disconnect());
  assert.deepEqual(await client.$queryRaw`SELECT current_setting('TimeZone') AS zone`, [{ zone: 'America/Los_Angeles' }]);
  const { service, query } = withProvider(client, () => {});
  const notes = load('src/lib/agent-search-related.ts', { './agent-search': service, './agent-search-query': query });
  const session = { kind: 'session', userId: 'reader', workspaceId: 'w' };
  const hour = 60 * 60 * 1000;
  await db.prisma.note.createMany({ data: [
    { id: 'lapsed', title: 'Gangway lapsed', content: 'gangway', authorId: 'owner', workspaceId: 'w', projectId: 'p1', scope: 'PROJECT', expiresAt: new Date(Date.now() - 2 * hour) },
    { id: 'current', title: 'Gangway current', content: 'gangway', authorId: 'owner', workspaceId: 'w', projectId: 'p1', scope: 'PROJECT', expiresAt: new Date(Date.now() + 2 * hour) },
  ] });
  t.after(() => db.prisma.note.deleteMany({ where: { id: { in: ['lapsed', 'current'] } } }));
  const found = await notes.relatedNoteCandidates(session, 'gangway', { preferredProjectId: 'p1', limit: 5 });
  assert.deepEqual(found.map(n => n.id), ['current']);
  // The author still sees their own expired Note, as before.
  const own = await notes.relatedNoteCandidates({ kind: 'session', userId: 'owner', workspaceId: 'w' }, 'gangway', { preferredProjectId: 'p1', limit: 5 });
  assert.deepEqual(own.map(n => n.id).sort(), ['current', 'lapsed']);
});

function relatedRanking(text) {
  const lexical = load('src/lib/agent-search-lexical.ts', { '@/lib/prisma': { prisma: db.prisma } });
  const scope = { workspaceId: 'w', userId: 'reader', filters: {} };
  return {
    rank: lexical.rankedNoteLinksQuery({ query: text, limit: 5 }, scope, 'p1'),
    recheck: lexical.noteLinksRecheckQuery(scope),
  };
}

test('Indexed candidates preserve readable matches', async () => {
  const { service, query } = provider(() => {});
  const notes = load('src/lib/agent-search-related.ts', { './agent-search': service, './agent-search-query': query });
  const session = { kind: 'session', userId: 'reader', workspaceId: 'w' };
  const data = [
    ['mooring', 'Memo', 'Exact ID only'],
    ['both', 'Mooring', '<p>MOORING-line deck_mooring</p>'],
    ['late', 'Memo', 'ordinary '.repeat(2000) + '<b>mooring</b>'],
    ['token', 'Memo', 'x'.repeat(10000) + ' mooring'],
    ['overflow', 'Memo', 'x'.repeat(1048577) + ' mooring'],
    ['near', 'Memo', '<p class="mooring">moorings</p>' + 'x'.repeat(3000)],
    ['accent', 'Memo', '<p>ölçümden</p>'],
    ['private', 'Mooring mooring', 'mooring'],
  ].map(([id, title, content]) => ({ id, title, content, authorId: 'owner', workspaceId: 'w',
    projectId: 'p1', scope: 'PROJECT', isRestricted: id === 'private' }));
  await db.prisma.note.createMany({ data });
  const find = async text => Array.from(await notes.relatedNoteCandidates(session, text), n => [n.id, n.score]);
  // Pin the full matcher's order and weights, including a title and body on the same Note.
  const hits = [['both', 1.8], ['late', 0.4], ['overflow', 0.4], ['token', 0.4]];
  assert.deepEqual(await find('Mooring'), [['mooring', 0], ...hits]);
  assert.deepEqual(await find('mooring or ölçümden'), [hits[0], ['accent', 0.4], ...hits.slice(1)]);

  db.psql('ANALYZE "Note"');
  const { rank, recheck } = relatedRanking('mooring');
  await db.prisma.$transaction(async tx => {
    assert.deepEqual((await tx.$queryRaw(rank)).map(n => n.id), ['mooring', 'both', 'late', 'overflow', 'token']);
    await tx.note.update({ where: { id: 'both' }, data: { isRestricted: true } });
    assert.deepEqual((await tx.$queryRaw(recheck)).map(n => n.id).sort(), ['late', 'mooring', 'overflow', 'token']);
    // Even on this small table, the ASCII ranking must have an indexed body path.
    await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off');
    const plan = await tx.$queryRaw(Prisma.sql`EXPLAIN (COSTS OFF) ${rank}`);
    assert.ok(plan.some(row => row['QUERY PLAN'].includes('wssearch_note_body_words')), 'expected indexed body candidates');
  });
});

test('Long Note lookup meets budget', async t => {
  // CLB-1748: 1,000 readable Notes, 65% long, with the production indexes. ANALYZE only.
  db.psql(`DELETE FROM "Note";
    INSERT INTO "Note" (id,title,content,"authorId","workspaceId","projectId",scope,"updatedAt")
    SELECT 'shape'||n, 'Routine memo '||n,
      (SELECT string_agg('<p>ordinary paragraph '||md5(n||'-'||k)||' about routine operations.</p>', '')
       FROM generate_series(1, CASE WHEN n % 20 < 13 THEN 280 + (n * 37) % 290 ELSE 30 + (n * 37) % 85 END) k),
      'owner','w','p'||(1+n%3),'PROJECT',now()
    FROM generate_series(1,1000) n;
    INSERT INTO "Note" (id,title,content,"authorId","workspaceId","projectId",scope,"updatedAt") VALUES
      ('hawser-title','Hawser decision','<p>Memo</p>','owner','w','p2','PROJECT',now()),
      ('hawser-body','Memo','<p>We chose the <b>capstan</b> route.</p>','owner','w','p1','PROJECT',now()),
      ('hawser-tail','Memo',repeat('<p>ordinary paragraph.</p>',1500)||'<p>Bollard</p>','owner','w','p3','PROJECT',now()),
      ('hawser-near','Memo','<p>capstans and bollards</p>','owner','w','p1','PROJECT',now());
    ANALYZE "Note";`);
  const { service, query } = provider(() => {});
  const notes = load('src/lib/agent-search-related.ts', { './agent-search': service, './agent-search-query': query });
  const session = { kind: 'session', userId: 'reader', workspaceId: 'w' };
  const text = 'hawser or capstan or bollard or gunwale or bowsprit or halyard or forestay or yardarm or transom or scupper or taffrail or binnacle';
  const times = [];
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    const found = await notes.relatedNoteCandidates(session, text, { preferredProjectId: 'p1', limit: 5 });
    times.push(Math.round(performance.now() - start));
    assert.deepEqual(Array.from(found, n => [n.id, n.score]), [['hawser-body', 0.4], ['hawser-title', 1], ['hawser-tail', 0.4]]);
  }
  const { rank } = relatedRanking(text);
  const rows = await db.prisma.$queryRaw(Prisma.sql`EXPLAIN (ANALYZE, COSTS OFF) ${rank}`);
  const plan = rows.map(row => row['QUERY PLAN']).join('\n');
  t.diagnostic(`Long Note lookup in ms: ${times.join(', ')}\n${plan}`);
  if (process.env.WORKSPACE_BENCHMARK === '1') assert.ok(times.filter(ms => ms < 100).length >= 3);
  assert.match(plan, /Bitmap Index Scan on wssearch_note_body_words/);
});

test('Only readable preferred matches fill the page before projectless and other Notes', async () => {
  const data = [
    ['pref', 'p1', 'Memo', 'skipper'],
    // Five readable candidates, but only one actual match in the preferred project.
    ...Array.from({ length: 4 }, (_, i) => ['zero' + i, 'p1', 'Memo', 'x'.repeat(3000)]),
    ['hidden', 'p1', 'Skipper skipper', 'skipper'],
    ['workspace', null, 'Skipper skipper', 'skipper'],
    ['other', 'p2', 'Skipper', ''],
    ['skipper', 'p3', 'Memo', ''],
  ].map(([id, projectId, title, content]) => ({ id, projectId, title, content, workspaceId: 'w', authorId: 'owner',
    scope: projectId ? 'PROJECT' : 'WORKSPACE', isRestricted: id === 'hidden' }));
  await db.prisma.note.createMany({ data });
  const { rank, recheck } = relatedRanking('skipper');
  await db.prisma.$transaction(async tx => {
    const ranked = await tx.$queryRaw(rank);
    assert.deepEqual(ranked.map(n => [n.id, n.score]), [['pref', 0.4], ['skipper', 0], ['workspace', 2.4], ['other', 1]]);
    await tx.note.updateMany({ where: { id: { in: ['pref', 'workspace'] } }, data: { isRestricted: true } });
    assert.deepEqual((await tx.$queryRaw(recheck)).map(n => n.id).sort(), ['other', 'skipper']);
  });
});

test('Broad long Note matches in other projects do not exhaust the related lookup deadline', async t => {
  // CLB-1750 aggregate shape: 22 long Notes of 76 preferred, 694 of 1,020 elsewhere.
  // A less common term hits 200 bodies and the common one hits every body.
  db.psql(`DELETE FROM "Note";
    INSERT INTO "Note" (id,title,content,"authorId","workspaceId","projectId",scope,"updatedAt")
    SELECT 'dense'||n, 'Memo '||n,
      (SELECT string_agg('<p>ordinary paragraph '||md5(n||'-'||k)||' about routine operations.</p>', '')
       FROM generate_series(1, CASE WHEN n <= 22 OR n BETWEEN 77 AND 770 THEN 420 ELSE 125 END) k)
       || CASE WHEN n <= 200 THEN '<p>shipping</p>' ELSE '' END || repeat(' cargo', 1+n%10),
      'owner','w',CASE WHEN n <= 76 THEN 'p1' ELSE 'p'||(2+n%2) END,'PROJECT',now()
    FROM generate_series(1,1096) n;
    ANALYZE "Note";`);
  const { service, query } = provider(() => {});
  const notes = load('src/lib/agent-search-related.ts', { './agent-search': service, './agent-search-query': query });
  const session = { kind: 'session', userId: 'reader', workspaceId: 'w' };
  for (const word of ['shipping', 'cargo']) await t.test(word, async t => {
    const text = word + ' or capstan or bollard or gunwale or bowsprit or halyard or forestay or yardarm or transom or scupper or taffrail or binnacle';
    const { rank } = relatedRanking(text);
    const rows = await db.prisma.$queryRaw(Prisma.sql`EXPLAIN (ANALYZE, COSTS OFF) ${rank}`);
    const plan = rows.map(row => row['QUERY PLAN']).join('\n');
    t.diagnostic(`${word}\n${plan}`);
    const expected = word === 'shipping' ? [1, 10, 11, 12, 13] : [19, 29, 39, 49, 59];
    const times = [];
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      const found = await notes.relatedNoteCandidates(session, text, { preferredProjectId: 'p1', limit: 5, deadline: Date.now() + 250 })
        .catch(error => { if (error.code !== 'timeout') throw error; });
      times.push(found ? Math.round(performance.now() - start) : 'timeout');
      if (found) assert.deepEqual(Array.from(found, n => [n.id, n.score]), expected.map(n => ['dense' + n, word === 'shipping' ? 0.4 : 4]));
    }
    t.diagnostic(`Lookup with access recheck in ms: ${times.join(', ')}`);
    assert.ok(times.filter(Number.isFinite).length >= 3, times.join(', '));
  });
});

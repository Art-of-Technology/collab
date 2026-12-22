const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const { seed, services, related, queryCases, expectedIds, recordCounts, accessMatrix,
  workload, checkedSearch, measure, measureWarm, controlAfter, concurrency } = require('./workspace-fixture.cjs');

const { Prisma } = require('@prisma/client');
const { load } = require('../security/helpers.cjs');
const { mkdtempSync, rmSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createServer } = require('node:http');
const { once } = require('node:events');
const execFile = require('node:util').promisify(require('node:child_process').execFile);

async function integrated(raw) {
  const baseline = services(raw);
  const prisma = raw.$extends(load('src/lib/issue-visibility.ts').issueVisibilityExtension(Prisma.dmmf.datamodel.models));
  const deps = { '@/lib/prisma': { prisma }, zod: require('zod') };
  const context = { user: { id: 'reader' }, workspace: { id: 'w', slug: 'w' }, token: { scopes: ['issues:read', 'context:read'] } };
  const query = load('src/lib/agent-search-query.ts', deps, { Buffer });
  let attempts = 0;
  const build = configured => load('src/lib/agent-search.ts', {
    ...deps, '@/lib/oauth-scopes': load('src/lib/oauth-scopes.ts'), '@/lib/html-sanitizer': load('src/lib/html-sanitizer.ts'),
    './agent-search-query': query, './agent-search-lexical': load('src/lib/agent-search-lexical.ts', deps),
    './agent-search-vectors': load('src/lib/agent-search-vectors.ts', {
      '@qdrant/js-client-rest': { QdrantClient: class {
        async getCollection() { attempts++; throw new Error('offline'); }
      } },
      './embedding': { createEmbeddingService: () => ({ dimensions: 2 }) },
      './qdrant-sync': {}, './agent-search-query': query,
    }, { process: { env: configured ? { QDRANT_URL: 'mock', EMBEDDING_API_URL: 'mock' } : {} }, setTimeout, clearTimeout }),
  }, { Buffer, setTimeout, clearTimeout });
  const service = build(false);
  const offline = build(true);
  const relatedSearch = load('src/lib/agent-search-related.ts', { './agent-search': service, './agent-search-query': query });
  const runs = notes => load('src/lib/agent-runs.ts', {
    ...deps, '@/lib/agent-seats': {}, '@/lib/permissions': {}, '@/lib/agent-tokens': {}, '@/lib/agent-search-related': notes,
  }, { Date, setTimeout, clearTimeout });
  const normal = runs(relatedSearch);
  const offlineNotes = load('src/lib/agent-search-related.ts', { './agent-search': offline, './agent-search-query': query });
  let lookupMs;
  const offlineRun = runs({
    async relatedNoteCandidates(caller, text, options) {
      const start = performance.now();
      const remaining = options.deadline - Date.now();
      assert.ok(remaining > 0 && remaining <= 250);
      const links = await offlineNotes.relatedNoteCandidates(caller, text, options);
      lookupMs = performance.now() - start;
      return links;
    },
  });

  // Match the fixture session at the auth boundary. The route still validates the CLI query.
  const { GET } = load('src/app/api/apps/auth/search/route.ts', {
    'next/server': { NextResponse: Response }, '@/lib/apps/auth-middleware': { withAppAuth: handler => handler },
    '@/lib/agent-search-query': query, '@/lib/agent-search': service,
  }, { URL, console });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/api/apps/auth/search') return res.writeHead(404).end();
    const response = await GET({ url: url.href }, context);
    res.writeHead(response.status, { 'Content-Type': 'application/json' });
    res.end(await response.text());
  });
  const directory = mkdtempSync(join(tmpdir(), 'search-cli-'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  return {
    ...baseline,
    api: async query => {
      const response = await fetch(origin + '/api/apps/auth/search?' + new URLSearchParams({ query, limit: 5 }));
      assert.equal(response.status, 200);
      return response.json();
    },
    cli: async query => {
      const { stdout } = await execFile(process.execPath, ['packages/cli/bin/collab.mjs', 'search', '--query', query, '--limit', '5', '--workspace', 'w'],
        { env: { COLLAB_CONFIG_DIR: directory, COLLAB_URL: origin, COLLAB_TOKEN: 'synthetic-token' } });
      return JSON.parse(stdout);
    },
    run: () => normal.runContext(context, related.issueId),
    offlineRun: () => offlineRun.runContext(context, related.issueId),
    withoutScopes: () => service.searchProjectContent({ ...context, token: { scopes: [] } },
      query.searchQuerySchema.parse({ query: related.query })),
    failedRun: () => runs({ relatedNoteCandidates: async () => { throw new Error('offline'); } }).runContext(context, related.issueId),
    failProvider: async () => {
      const page = await offline.searchProjectContent(context, query.searchQuerySchema.parse({ query: related.query, type: 'note' }));
      assert.equal(page.metadata.fallback.reason, 'provider_unavailable');
      assert.equal(attempts, 1);
    },
    attempts: () => attempts,
    lookupMs: () => lookupMs,
    close() {
      server.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

let db, app;
before(async () => {
  db = await seed();
  db.psql(readFileSync('prisma/migrations/20261214000100_workspace_search/migration.sql', 'utf8'));
  db.psql(readFileSync('prisma/migrations/20261222000100_note_body_words/migration.sql', 'utf8'));
  app = await integrated(db.prisma);
});
after(async () => { app?.close(); await db?.stop(); });

// Comments, replies and exit notes are lexical only.
const vectorTotal = recordCounts.issue + recordCounts.note + recordCounts.issueActivity;
const ids = page => Array.from(page.results, row => row.id);
const noteUrl = id => '/w/notes/' + id;

test('Given the CLB-1561 workload, each mode, Web All and run context return the expected first response', async () => {
  for (const request of workload) {
    if (request.mode === 'semantic') {
      await assert.rejects(app.search(request), { status: 503, code: 'semantic_unavailable' });
    } else {
      await checkedSearch(app.search, request);
    }
  }
  assert.equal((await app.run()).relatedNotes.length, 5);
  assert.equal((await app.web()).work.results[0].id, 'i1');
});

test('Given the CLB-1561 workload, when repeating all measured cases, then supported lexical and fallback pages meet the frozen p95 target with no scope errors (1)', {
  skip: process.env.WORKSPACE_BENCHMARK !== '1' && 'Set WORKSPACE_BENCHMARK=1 to measure all 100 samples per cell',
}, async () => {
  const reset = () => db.prisma.$disconnect();
  const failures = [];
  for (const scope of ['control', 'workspace']) {
    for (const request of workload) {
      const page = scope === 'control' ? { ...request, after: controlAfter } : request;
      for (const width of concurrency) for (const phase of ['cold', 'warm']) {
        let unavailable = 0;
        const stats = await measure(width, phase, reset, async () => {
          try { await checkedSearch(app.search, page); }
          catch (error) {
            if (error.status === 503 && error.code === 'semantic_unavailable') unavailable++;
            throw error;
          }
        });
        const cell = { scope, mode: request.mode, width, phase, unavailable, ...stats };
        console.log(JSON.stringify(cell));
        if (request.mode === 'semantic' ? unavailable !== 100 : !stats.meetsTarget) failures.push(cell);
      }
    }
  }
  for (const [mode, request] of Object.entries({
    web: async () => assert.equal((await app.web()).work.results[0].id, 'i1'),
    run: async () => assert.equal((await app.run()).relatedNotes.length, 5),
    providerTimeout: () => checkedSearch(app.search, {
      ...workload.find(w => w.mode === 'hybrid'), after: controlAfter,
    }, 'timeout'),
  })) {
    const cell = { mode, width: 1, phase: 'warm', ...await measureWarm(request) };
    console.log(JSON.stringify(cell));
    if (cell.warmupFailed || cell.errors) failures.push(cell);
  }
  assert.deepEqual(failures, []);
});

test('Given equal access, when comparing web, API and CLI, then top five IDs and fallback reasons agree (2)', async () => {
  for (const [name, query] of Object.entries(queryCases)) {
    const web = await app.searchContent(query, 'all', 'w');
    const api = await app.api(query);
    const cli = await app.cli(query);
    // A complete identifier leads, then the workspace may also return its activity.
    const expected = expectedIds[name];
    if (expected.length === 1) assert.equal(api.results[0]?.id, expected[0], name);
    else assert.deepEqual(ids(api), expected, name);
    assert.ok(api.results.length <= 5);
    for (const page of [api, web.work, cli]) {
      assert.deepEqual(ids(page), ids(api), name);
      assert.deepEqual(Array.from(page.results, row => row.url), api.results.map(row => row.url));
      assert.deepEqual(Array.from(page.results, row => Array.from(row.methods)), api.results.map(row => row.methods));
      assert.equal(page.requestedMode, 'hybrid');
      assert.equal(page.mode, 'keyword');
      assert.equal(page.metadata.fallback.reason, 'not_configured');
      assert.equal(page.metadata.vectorCoverage.total, vectorTotal);
    }
  }
});

test('Given a revocation, when refreshing all four surfaces, then no forbidden link or count appears (3)', async t => {
  const refresh = async () => {
    const web = await app.searchContent(related.query, 'all', 'w');
    return { web, pages: [web.work, await app.api(related.query), await app.cli(related.query)], run: await app.run() };
  };
  const before = await refresh();
  for (const page of before.pages) assert.ok(page.results.some(row => row.type === 'note'));
  assert.equal(before.run.relatedNotes.length, 5);
  const restrict = isRestricted => db.prisma.note.updateMany({ where: { id: { in: related.ids } }, data: { isRestricted } });
  await restrict(true);
  t.after(() => restrict(false));
  const current = await refresh();
  assert.equal(current.web.totalResults, 1);
  for (const page of current.pages) {
    assert.deepEqual(ids(page), [related.issueId]);
    assert.equal(page.metadata.vectorCoverage.total, vectorTotal - related.ids.length);
    assert.equal(page.pagination.hasMore, false);
    assert.equal(page.pagination.nextOffset, null);
  }
  assert.equal(current.run.relatedNotes.length, 0);
  assert.equal(current.run.relatedSearch.reason, null);
  assert.doesNotMatch(JSON.stringify(current), /\/notes\//);
});

test('Given provider failure, when opening a run, then preserve handoff and show zero to five authorized links within the lookup budget (4)', async () => {
  await app.failProvider();
  const { relatedNotes, relatedSearch, ...handoff } = await app.failedRun();
  assert.equal(relatedNotes.length, 0);
  assert.equal(relatedSearch.reason, 'unavailable');
  const run = await app.offlineRun();
  assert.ok(app.lookupMs() < 250, `lookup took ${app.lookupMs()} ms`);
  assert.equal(app.attempts(), 1, 'keyword handoff never waits on the offline provider');
  const { relatedNotes: notes, relatedSearch: search, ...rest } = run;
  assert.deepEqual(structuredClone(rest), structuredClone(handoff));
  assert.equal(search.fallback, false);
  assert.equal(search.mode, 'keyword');
  assert.equal(notes.length, 5);
  assert.equal(run.lastExitNote, 'Handoff complete');
  assert.equal(search.reason, null);
  const links = Array.from(notes, row => row.url);
  assert.equal(new Set(links).size, 5);
  assert.deepEqual(links.slice(0, 2).sort(), related.local.map(noteUrl));
  assert.ok(links.every(url => related.ids.map(noteUrl).includes(url)));
});

test('The workspace access matrix excludes hidden sources and narrows a reader to their current seat', async t => {
  const policy = caller => accessMatrix.find(row => row.caller === caller);
  const hidden = await app.api('hiddenprobe');
  assert.deepEqual(ids(hidden), []);
  assert.equal(hidden.metadata.vectorCoverage.total, vectorTotal);
  await assert.rejects(app.withoutScopes(), { status: policy('missing scope').status });
  const [projectId] = policy('project').projects;
  const { prisma } = db;
  const seat = await prisma.agentSeat.create({ data: {
    name: 'Reader', userId: 'reader', workspaceId: 'w', projectId, role: 'developer',
  } });
  t.after(() => prisma.agentSeat.delete({ where: { id: seat.id } }));
  const page = await app.api(queryCases.correct);
  assert.deepEqual(ids(page), ['i10', 'i13']);
  assert.ok(page.results.every(row => row.projectId === projectId));
  assert.deepEqual(Array.from((await app.run()).relatedNotes, row => row.url).sort(), related.local.map(noteUrl));
  const member = status => prisma.workspaceMember.updateMany({ where: { userId: 'reader' }, data: { status } });
  await member(false);
  t.after(() => member(true));
  await assert.rejects(app.search({ query: related.query }), { status: policy('revoked').status });
  assert.equal(await app.web(), null);
});

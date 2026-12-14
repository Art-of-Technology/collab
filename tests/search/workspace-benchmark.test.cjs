const { test } = require('node:test');
const assert = require('node:assert/strict');
const { seed, recordCounts, expectedIds, queryCases, accessMatrix, services, measure, workload, concurrency, p95Ms, controlAfter, related, checkedSearch, measureWarm } = require('./workspace-fixture.cjs');

test('Given 60000 synthetic readable records plus hidden controls across three projects, when seeded twice, then counts, expected IDs and ranks reproduce', async () => {
  assert.equal(Object.values(recordCounts).reduce((a, b) => a + b), 60000);
  for (let pass = 0; pass < 2; pass++) {
    const db = await seed();
    try {
      const { prisma } = db;
      const { search } = services(prisma);
      const parent = { workspaceId: 'w', deletedAt: null, project: { workspaceId: 'w' } };
      assert.equal(await prisma.issue.count({ where: parent }), recordCounts.issue);
      assert.equal(await prisma.issueComment.count({ where: { issue: parent } }), recordCounts.issueComment);
      assert.equal(await prisma.issueComment.count({ where: { issue: parent, parentId: { not: null } } }), 1000);
      assert.equal(await prisma.agentRun.count({ where: { issue: parent, workspaceId: 'w', state: 'finished', note: { not: null } } }), recordCounts.agentRun);
      const [events] = await prisma.$queryRaw`
        SELECT count(*)::int AS n FROM "BoardItemActivity" a
        JOIN "Issue" i ON i.id = a."itemId" AND i."projectId" = a."projectId" AND i."workspaceId" = a."workspaceId"
        WHERE i."deletedAt" IS NULL AND i."workspaceId" = 'w' AND a."itemType" = 'ISSUE'`;
      assert.equal(events.n, recordCounts.issueActivity);
      const notes = new Set();
      let offset = 0;
      do {
        const page = await search({ query: 'Review pending', type: 'note', mode: 'exact', limit: 50, offset, maxTokens: 64000 });
        for (const note of page.results) notes.add(note.id);
        assert.equal(notes.size, offset + page.results.length);
        offset = page.pagination.nextOffset;
        assert.ok(offset === null || offset === notes.size && page.results.length > 0);
      } while (offset !== null);
      assert.equal(notes.size, recordCounts.note);
      const hidden = [];
      for (const model of Object.keys(recordCounts)) {
        const rows = await prisma[model].findMany({ where: { id: { startsWith: 'hidden-' } }, select: { id: true } });
        hidden.push(...rows.map(row => row.id));
      }
      assert.deepEqual(hidden.sort(), accessMatrix.flatMap(row => row.denied || []).map(id => 'hidden-' + id).sort());
      assert.equal(await prisma.project.count({ where: { workspaceId: 'w' } }), 3);
      assert.equal(await prisma.issueActivity.count({ where: { id: { lt: expectedIds.late[0] } } }), 50399);
      const candidates = await search({ query: related.query, type: 'note', mode: 'exact' });
      assert.deepEqual(Array.from(candidates.results, r => r.id), related.ids);
      assert.deepEqual(Array.from(candidates.results.filter(r => r.projectId === 'p1'), r => r.id), related.local);
      for (const [name, query] of Object.entries(queryCases)) {
        // Isolate the relevance probes from today's workspace limit.
        const mode = name === 'typo' ? 'fuzzy' : 'exact';
        const page = await search({ query, mode, limit: 5, after: controlAfter });
        assert.deepEqual(Array.from(page.results, r => r.id), expectedIds[name], name);
      }
      for (const row of accessMatrix.filter(row => row.type)) {
        const page = await search({ query: 'hiddenprobe', type: row.type, mode: 'exact', after: controlAfter });
        assert.deepEqual(Array.from(page.results), []);
      }
    } finally { await db.stop(); }
  }
});

test('Given 100 first pages per mode at concurrency 1 and 4, when timing cold and warm runs, then record p50, p95, errors and 422 counts separately', async () => {
  assert.deepEqual(concurrency, [1, 4]);
  assert.deepEqual(workload.map(w => w.mode), ['exact', 'keyword', 'fuzzy', 'hybrid', 'semantic']);
  for (const request of workload) for (const width of concurrency) for (const phase of ['cold', 'warm']) {
    let active = 0, peak = 0, resets = 0, calls = 0;
    const result = await measure(width, phase, () => { resets++; }, async () => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      if (++calls <= 2) throw Object.assign(new Error(request.mode), { status: 422 });
    });
    assert.equal(peak, width);
    assert.equal(resets, phase === 'cold' ? 100 / width : 0);
    assert.equal(result.samples, 100);
    assert.equal(result.errors, 2);
    assert.equal(result.status422, 2);
    assert.ok(Number.isFinite(result.p50Ms) && result.p95Ms >= result.p50Ms);
    assert.ok(Number.isFinite(result.errorP50Ms) && result.errorP95Ms >= result.errorP50Ms);
    assert.equal(result.meetsTarget, false);
  }
});

test('100 successful pages meet the target only when nearest-rank p95 is below 1000 ms', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  for (const [p95, expected] of [[999, true], [1000, false], [1500, false]]) {
    let calls = 0;
    const stats = await measure(1, 'warm', null, async () => {
      calls++;
      // Put the boundary sample at rank 95 between fast pages and five outliers.
      now += calls < 95 ? 10 : calls === 95 ? p95 : 2000;
    });
    assert.equal(stats.samples, 100);
    assert.equal(stats.errors, 0);
    assert.equal(stats.p95Ms, p95);
    assert.equal(stats.meetsTarget, expected, `p95 of ${p95} ms`);
  }
});

test('Given a simulated timeout and the CLB-500 phrase, when recording results, then failed requests cannot improve the target', async () => {
  assert.equal(p95Ms, 1000);
  for (const mode of ['keyword', 'hybrid']) {
    assert.deepEqual(workload.find(r => r.mode === mode), { mode, query: 'Missing credentials version changelog', limit: 5 });
  }
  let calls = 0;
  const result = await measure(1, 'warm', null, async () => {
    if (++calls === 1) throw new DOMException('timeout', 'TimeoutError');
  });
  assert.equal(result.errors, 1);
  assert.equal(result.timeouts, 1);
  assert.equal(result.meetsTarget, false);
  const rejected = await measure(4, 'warm', null, async () => {
    throw Object.assign(new Error('scope_too_large'), { status: 422 });
  });
  assert.equal(rejected.status422, 100);
  assert.equal(rejected.p95Ms, null);
  assert.equal(rejected.meetsTarget, false);
  const db = await seed();
  try {
    const { search } = services(db.prisma);
    const request = { ...workload.find(r => r.mode === 'hybrid'), after: controlAfter };
    for (const probe of workload.filter(w => w.mode !== 'semantic')) {
      await checkedSearch(search, { ...probe, after: controlAfter });
    }
    const page = await checkedSearch(search, request, 'timeout');
    assert.equal(page.mode, 'keyword');
    assert.equal(page.metadata.fallback.reason, 'provider_unavailable');
    assert.equal(page.results[0].id, 'i1');
    await assert.rejects(search({ ...request, mode: 'semantic' }), { status: 503, code: 'semantic_unavailable' });
    const fallback = await search(request);
    assert.equal(fallback.metadata.fallback.reason, 'not_configured');
    assert.equal(fallback.results[0].id, 'i1');
  } finally { await db.stop(); }
});

test('fast empty, misranked and unlabelled pages cannot pass the workspace target', async () => {
  for (const [mode, ids] of [['keyword', []], ['exact', ['wrong']], ['fuzzy', [...expectedIds.typo].reverse()], ['hybrid', ['i1']]]) {
    const request = workload.find(w => w.mode === mode);
    const search = async () => ({ requestedMode: mode, mode: mode === 'hybrid' ? 'keyword' : mode,
      results: ids.map(id => ({ id })), metadata: {} });
    const stats = await measure(1, 'warm', null, () => checkedSearch(search, request));
    assert.equal(stats.errors, 100, mode);
    assert.equal(stats.p95Ms, null);
    assert.equal(stats.meetsTarget, false);
  }
});

test('failed warm-up leaves both the timed samples and later measurements intact', async () => {
  let calls = 0;
  const first = await measureWarm(async () => {
    if (++calls === 1) throw new Error('warm-up failed');
  });
  const second = await measureWarm(async () => { calls++; });
  assert.equal(first.warmupFailed, true);
  assert.equal(second.warmupFailed, false);
  assert.equal(calls, 202);
  for (const stats of [first, second]) {
    assert.equal(stats.samples, 100);
    assert.equal(stats.errors, 0);
  }
});

// Opt in to the full local timing run. CI exercises the protocol without thousands of large scans.
if (process.env.WORKSPACE_BENCHMARK === '1') test('record local workspace baseline', async () => {
  const db = await seed();
  try {
    const { search, web, run } = services(db.prisma);
    const reset = () => db.prisma.$disconnect();
    for (const [mode, request] of Object.entries({ web, run, providerTimeout: () => checkedSearch(search, {
      ...workload.find(w => w.mode === 'hybrid'), after: controlAfter,
    }, 'timeout') })) {
      console.log(JSON.stringify({ mode, width: 1, phase: 'warm', ...await measureWarm(request) }));
    }
    for (const scope of ['control', 'workspace']) {
      for (const request of workload) {
        const page = scope === 'control' ? { ...request, after: controlAfter } : request;
        for (const width of concurrency) for (const phase of ['cold', 'warm']) {
          const stats = await measure(width, phase, reset, () => checkedSearch(search, page));
          console.log(JSON.stringify({ scope, mode: request.mode, width, phase, ...stats }));
        }
      }
    }
  } finally { await db.stop(); }
});

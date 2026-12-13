const { test } = require('node:test');
const assert = require('node:assert/strict');
const fixture = () => require('./workspace-fixture.cjs');

test('Given 60000 synthetic readable records plus hidden controls across three projects, when seeded twice, then counts, expected IDs and ranks reproduce', async () => {
  const { seed, recordCounts, expectedIds, queryCases, accessMatrix, services } = fixture();
  assert.equal(Object.values(recordCounts).reduce((a, b) => a + b), 60000);
  for (let pass = 0; pass < 2; pass++) {
    const db = await seed();
    try {
      const { prisma } = db;
      const { search } = services(prisma);
      for (const [model, count] of Object.entries(recordCounts)) {
        assert.equal(await prisma[model].count({ where: { NOT: { id: { startsWith: 'hidden-' } } } }), count);
      }
      assert.equal(await prisma.project.count({ where: { workspaceId: 'w' } }), 3);
      assert.equal(await prisma.issueActivity.count({ where: { id: { lt: expectedIds.late[0] } } }), 50399);
      assert.equal(await prisma.note.count({ where: { title: 'Orbit decision' } }), 6);
      for (const [name, query] of Object.entries(queryCases)) {
        // Isolate the relevance probes from today's workspace limit.
        const mode = name === 'typo' ? 'fuzzy' : 'exact';
        const page = await search({ query, mode, limit: 5, after: '2026-01-01T00:00:00Z' });
        assert.deepEqual(Array.from(page.results, r => r.id), expectedIds[name], name);
      }
      for (const row of accessMatrix.filter(row => row.type)) {
        const page = await search({ query: 'hiddenprobe', type: row.type, mode: 'exact', after: '2026-01-01T00:00:00Z' });
        assert.deepEqual(Array.from(page.results), []);
      }
    } finally { await db.stop(); }
  }
});

test('Given 100 first pages per mode at concurrency 1 and 4, when timing cold and warm runs, then record p50, p95, errors and 422 counts separately', async () => {
  const { measure, workload, concurrency } = fixture();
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
    assert.ok(result.p50Ms >= 0 && result.p95Ms >= result.p50Ms);
  }
});

test('Given a simulated timeout and the CLB-500 phrase, when recording results, then failed requests cannot improve the target', async () => {
  const { measure, workload, p95Ms, seed, services } = fixture();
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
  const db = await seed();
  try {
    const { search } = services(db.prisma);
    const request = { ...workload.find(r => r.mode === 'hybrid'), after: '2026-01-01T00:00:00Z' };
    const page = await search(request, 'timeout');
    assert.equal(page.mode, 'keyword');
    assert.ok(page.metadata.fallback.reason);
    assert.equal(page.results[0].id, 'i1');
  } finally { await db.stop(); }
});

const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const { seed, services, related, queryCases, expectedIds, workload, checkedSearch } = require('./workspace-fixture.cjs');

let db, app;
before(async () => {
  db = await seed();
  db.psql(require('node:fs').readFileSync('prisma/migrations/20261214000100_workspace_search/migration.sql', 'utf8'));
  app = services(db.prisma);
});
after(async () => db?.stop());

const ids = page => Array.from(page.results, row => row.id);
const noteUrl = id => '/w/notes/' + id;

test('Given the CLB-1561 workload, when repeating all measured cases, then supported lexical and fallback pages meet the frozen p95 target with no scope errors (1)', async () => {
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

test('Given equal access, when comparing web, API and CLI, then top five IDs and fallback reasons agree (2)', async () => {
  for (const [name, query] of Object.entries(queryCases)) {
    const web = await app.searchContent(query, 'all', 'w');
    const api = await app.api(query);
    const cli = await app.cli(query);
    assert.deepEqual(ids(api), expectedIds[name], name);
    for (const page of [api, web.work, cli]) {
      assert.deepEqual(ids(page), ids(api), name);
      assert.deepEqual(Array.from(page.results, row => row.url), api.results.map(row => row.url));
      assert.equal(page.requestedMode, 'hybrid');
      assert.equal(page.mode, 'keyword');
      assert.equal(page.metadata.fallback.reason, 'not_configured');
      assert.equal(page.metadata.vectorCoverage.total, 57000);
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
    assert.equal(page.metadata.vectorCoverage.total, 57000 - related.ids.length);
    assert.equal(page.pagination.hasMore, false);
    assert.equal(page.pagination.nextOffset, null);
  }
  assert.equal(current.run.relatedNotes.length, 0);
  assert.equal(current.run.relatedSearch.reason, null);
  assert.doesNotMatch(JSON.stringify(current), /\/notes\//);
});

test('Given provider failure, when opening a run, then preserve handoff and show zero to five authorized links within the lookup budget (4)', async () => {
  const run = await app.run();
  assert.equal(run.lastExitNote, 'Handoff complete');
  assert.equal(run.relatedSearch.reason, null);
  const links = Array.from(run.relatedNotes, row => row.url);
  assert.equal(new Set(links).size, 5);
  assert.deepEqual(links.slice(0, 2).sort(), related.local.map(noteUrl));
  assert.ok(links.every(url => related.ids.map(noteUrl).includes(url)));
});

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { Prisma } = require('@prisma/client');
const { seed, services, expectedIds, queryCases } = require('./workspace-fixture.cjs');
const { load } = require('../security/helpers.cjs');

// Search with a vector provider. Like the producer (qdrant-sync.ts), it embeds an event with its whole details, so an
// event whose details hold the query's word stands for a stored vector that matches it.
function withProvider(raw) {
  const prisma = raw.$extends(load('src/lib/issue-visibility.ts').issueVisibilityExtension(Prisma.dmmf.datamodel.models));
  const deps = { '@/lib/prisma': { prisma }, zod: require('zod') };
  const query = load('src/lib/agent-search-query.ts', deps, { Buffer });
  const vectors = {
    vectorLimit: () => 4 * 256,
    async searchVectors(text, documents, total = documents.length) {
      if (!documents.length || documents.length !== total) throw new Error(`vector scope of ${total} was not checked: narrow the window`);
      const events = await raw.issueActivity.findMany({ select: { id: true, details: true },
        where: { id: { in: documents.filter(d => (d.sourceKind ?? d.type) === 'activity').map(d => d.id) } } });
      const embedded = new Set(events.filter(e => (e.details ?? '').includes(text)).map(e => e.id));
      const results = documents.filter(d => embedded.has(d.id)).map(d => ({ id: d.id, type: d.type, score: 0.9, exactIdentifier: false, matchType: 'semantic' }));
      return { results, coverage: { status: 'ready', reason: null, total, checked: total, ready: total, missing: 0, stale: 0, invalid: 0,
        modelUnverified: 0, checkedAt: new Date().toISOString() } };
    },
  };
  const search = load('src/lib/agent-search.ts', {
    ...deps, '@/lib/oauth-scopes': load('src/lib/oauth-scopes.ts'), '@/lib/html-sanitizer': load('src/lib/html-sanitizer.ts'),
    './agent-search-query': query, './agent-search-lexical': load('src/lib/agent-search-lexical.ts', deps), './agent-search-vectors': vectors,
  }, { Buffer });
  const context = { user: { id: 'reader' }, workspace: { id: 'w', slug: 'w' }, token: { scopes: ['issues:read', 'context:read'] } };
  // The fixture's bulk records are older than this window, so the vector scope stays within the provider's limit.
  return async request => {
    const page = await search.searchProjectContent(context, query.searchQuerySchema.parse({ after: '2026-02-15T00:00:00Z', ...request }));
    assert.equal(page.metadata.vectorCoverage?.status, 'ready', 'the provider ranked this search');
    return page;
  };
}

// CLB-1564: comments, replies and exit notes are found at their own source, under their parent's current access,
// and an activity copy of one of them never stands in for it.
let db, prisma, search, semantic;
before(async () => {
  db = await seed();
  // The search indexes production has, so the plans under test are the ones it runs.
  db.psql(readFileSync(resolve('prisma/migrations/20261214000100_workspace_search/migration.sql'), 'utf8'));
  prisma = db.prisma;
  search = services(prisma).search;
  semantic = withProvider(prisma);
  const at = new Date('2026-03-01T00:00:00Z');
  await prisma.issueComment.createMany({ data: [
    { id: 'src-comment', issueId: 'i5', authorId: 'owner', content: 'Decision quasarcomment', updatedAt: at },
    { id: 'src-reply', issueId: 'i5', authorId: 'owner', parentId: 'src-comment', content: 'Answer quasarreply', updatedAt: at },
    { id: 'src-edited', issueId: 'i5', authorId: 'owner', parentId: 'src-comment', content: 'stalereplyword', updatedAt: at },
    { id: 'src-deleted', issueId: 'i5', authorId: 'owner', parentId: 'src-comment', content: 'vanishedreplyword', updatedAt: at },
  ] });
  await prisma.agentRun.createMany({ data: [
    { id: 'run-mirror', issueId: 'i8', userId: 'reader', workspaceId: 'w', runner: 'local', generation: 'mirror', state: 'finished',
      note: 'nebulahandoff "quoted" outcome', startedAt: at, endedAt: at },
    { id: 'run-revoke', issueId: 'i9', userId: 'reader', workspaceId: 'w', runner: 'local', generation: 'revoke', state: 'finished',
      note: 'cometrevoke outcome', startedAt: at, endedAt: at },
  ] });
  // The activity copies the application writes beside each source, as older entries carried the text.
  const copy = (id, itemId, projectId, action, details) => ({ id, itemId, itemType: 'ISSUE', workspaceId: 'w', projectId, userId: 'owner',
    action, details: JSON.stringify(details), createdAt: at });
  await prisma.issueActivity.createMany({ data: [
    copy('copy-mirror', 'i8', 'p2', 'AGENT_RUN_FINISHED', { runId: 'run-mirror', outcome: 'done', content: 'nebulahandoff "quoted" outcome', headCommit: 'feedfacefeedfacefeedfacefeedfacefeedface' }),
    copy('copy-edited', 'i5', 'p2', 'COMMENTED', { commentId: 'src-edited', content: 'stalereplyword' }),
    copy('copy-deleted', 'i5', 'p2', 'COMMENTED', { commentId: 'src-deleted', content: 'vanishedreplyword' }),
    // An ordinary event in the same window, embedded like any other.
    copy('plain-event', 'i8', 'p2', 'UPDATED', { field: 'priority' }),
  ] });
});
after(async () => { await db?.stop(); });

const key = async id => (await prisma.issue.findUnique({ where: { id }, select: { issueKey: true } })).issueKey;
const sources = page => Array.from(page.results, r => ({ id: r.id, type: r.type, sourceKind: r.sourceKind, sourceId: r.sourceId, issueId: r.issueId, url: r.url }));
// Hybrid adds typo recovery (CLB-1565): rows only it found are labelled fuzzy, follow the keyword hits and are real
// sources, never activity copies. These checks are about the keyword hits.
const keywordHits = page => {
  const first = page.requestedMode === 'hybrid' ? page.results.findIndex(r => r.matchType === 'fuzzy') : -1;
  if (first < 0) return page;
  assert.ok(page.results.slice(first).every(r => r.matchType === 'fuzzy' && !r.id.startsWith('copy-')), 'typo-only rows follow keyword hits');
  return { ...page, results: page.results.slice(0, first) };
};

test('Given a comment and reply, when searching their distinct terms, then each links to its issue and identifies the matching source (1)', async () => {
  const url = `/w/issues/${await key('i5')}`;
  for (const type of ['all', 'activity']) for (const mode of ['keyword', 'exact', 'hybrid']) {
    assert.deepEqual(sources(keywordHits(await search({ query: 'quasarcomment', type, mode }))),
      [{ id: 'src-comment', type: 'activity', sourceKind: 'comment', sourceId: 'src-comment', issueId: 'i5', url }], `${type} ${mode}`);
    assert.deepEqual(sources(keywordHits(await search({ query: 'quasarreply', type, mode }))),
      [{ id: 'src-reply', type: 'activity', sourceKind: 'reply', sourceId: 'src-reply', issueId: 'i5', url }], `${type} ${mode}`);
  }
  // The source's own time is its date, and the parent filter applies to the parent.
  assert.deepEqual(sources(await search({ query: 'quasarreply', after: '2026-03-02T00:00:00Z' })), []);
  assert.deepEqual(sources(await search({ query: 'quasarreply', projectId: 'p1' })), []);
  assert.equal(keywordHits(await search({ query: 'quasarreply', projectId: 'p2' })).results.length, 1);
});

test('Given a run note mirrored in activity, when both match, then return one canonical result (2)', async () => {
  const url = `/w/issues/${await key('i8')}`;
  for (const type of ['all', 'activity']) for (const mode of ['keyword', 'exact', 'fuzzy', 'hybrid']) {
    assert.deepEqual(sources(await search({ query: 'nebulahandoff', type, mode })),
      [{ id: 'run-mirror', type: 'activity', sourceKind: 'exitNote', sourceId: 'run-mirror', issueId: 'i8', url }], `${type} ${mode}`);
  }
  assert.deepEqual(sources(await search({ query: 'nebulahandoff', before: '2026-02-01T00:00:00Z' })), []);
  // What only the event carries (the commit, the pull request, the ask) stays findable there, without the copied note.
  for (const mode of ['keyword', 'exact']) {
    const page = await search({ query: 'feedfacefeedfacefeedfacefeedfacefeedface', mode });
    assert.deepEqual(sources(page), [{ id: 'copy-mirror', type: 'activity', sourceKind: 'activity', sourceId: 'copy-mirror', issueId: 'i8', url }], mode);
    assert.equal(page.results[0].excerpt.includes('nebulahandoff'), false, mode);
  }
  // Excluding the copied note's words excludes nothing the event itself says.
  assert.deepEqual(Array.from((await search({ query: 'feedfacefeedfacefeedfacefeedfacefeedface -nebulahandoff', mode: 'keyword' })).results, r => r.id),
    ['copy-mirror'], 'keyword with an exclusion');
  // The event's stored vector still holds the copied note, so it never ranks semantically: the note is found at the run only.
  for (const type of ['all', 'activity']) for (const mode of ['hybrid', 'semantic']) {
    assert.deepEqual(sources(await semantic({ query: 'nebulahandoff', type, mode })),
      [{ id: 'run-mirror', type: 'activity', sourceKind: 'exitNote', sourceId: 'run-mirror', issueId: 'i8', url }], `${type} ${mode} with vectors`);
  }
  assert.deepEqual(sources(await semantic({ query: 'feedfacefeedfacefeedfacefeedfacefeedface', mode: 'hybrid' })),
    [{ id: 'copy-mirror', type: 'activity', sourceKind: 'activity', sourceId: 'copy-mirror', issueId: 'i8', url }], 'hybrid with vectors');
});

test('Given ordinary readable activity, when matching its text, then return its parent link (3)', async () => {
  const [late] = expectedIds.late;
  const event = await prisma.issueActivity.findUnique({ where: { id: late }, select: { itemId: true } });
  const page = await search({ query: queryCases.late, mode: 'keyword' });
  assert.deepEqual(sources(page), [{ id: late, type: 'activity', sourceKind: 'activity', sourceId: late, issueId: event.itemId,
    url: `/w/issues/${await key(event.itemId)}` }]);
});

test('Given an edited or deleted reply, when searching old text, then no stale event copy matches (4)', async () => {
  for (const mode of ['keyword', 'exact', 'hybrid']) {
    // Before the edit the reply itself matches, and only the reply.
    assert.deepEqual(Array.from(keywordHits(await search({ query: 'stalereplyword', mode })).results, r => r.id), ['src-edited'], mode);
  }
  await prisma.issueComment.update({ where: { id: 'src-edited' }, data: { content: 'freshreplyword' } });
  await prisma.issueComment.delete({ where: { id: 'src-deleted' } });
  for (const mode of ['keyword', 'exact', 'hybrid']) {
    assert.deepEqual(sources(keywordHits(await search({ query: 'stalereplyword', mode }))), [], mode);
    assert.deepEqual(sources(keywordHits(await search({ query: 'vanishedreplyword', mode }))), [], mode);
    assert.deepEqual(Array.from((await search({ query: 'freshreplyword', mode })).results, r => [r.id, r.sourceKind]), [['src-edited', 'reply']], mode);
  }
});

test('Given revoked parent access, when searching a run note, then return no trace (5)', async () => {
  assert.deepEqual(Array.from((await search({ query: 'cometrevoke' })).results, r => [r.id, r.sourceKind]), [['run-revoke', 'exitNote']]);
  await prisma.issue.update({ where: { id: 'i9' }, data: { deletedAt: new Date() } });
  try {
    for (const type of ['all', 'activity']) for (const mode of ['keyword', 'exact', 'fuzzy', 'hybrid']) {
      const page = await search({ query: 'cometrevoke', type, mode });
      assert.deepEqual(page.results, [], `${type} ${mode}`);
      assert.equal(page.pagination.hasMore, false);
      const text = JSON.stringify(page.results) + JSON.stringify(page.pagination);
      for (const trace of ['run-revoke', 'i9', 'cometrevoke outcome']) assert.equal(text.includes(trace), false, trace);
    }
    for (const mode of ['hybrid', 'semantic']) {
      const page = await semantic({ query: 'cometrevoke', mode });
      assert.deepEqual(page.results, [], `${mode} with vectors`);
      assert.equal(JSON.stringify(page).includes('run-revoke'), false, `${mode} with vectors`);
    }
  } finally {
    await prisma.issue.update({ where: { id: 'i9' }, data: { deletedAt: null } });
  }
});

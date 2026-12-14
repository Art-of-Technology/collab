const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { seed, services, expectedIds, queryCases } = require('./workspace-fixture.cjs');

// CLB-1564: comments, replies and exit notes are found at their own source, under their parent's current access,
// and an activity copy of one of them never stands in for it.
let db, prisma, search;
before(async () => {
  db = await seed();
  // The search indexes production has, so the plans under test are the ones it runs.
  db.psql(readFileSync(resolve('prisma/migrations/20261214000100_workspace_search/migration.sql'), 'utf8'));
  prisma = db.prisma;
  search = services(prisma).search;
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
  ] });
});
after(async () => { await db?.stop(); });

const key = async id => (await prisma.issue.findUnique({ where: { id }, select: { issueKey: true } })).issueKey;
const sources = page => Array.from(page.results, r => ({ id: r.id, type: r.type, sourceKind: r.sourceKind, sourceId: r.sourceId, issueId: r.issueId, url: r.url }));

test('Given a comment and reply, when searching their distinct terms, then each links to its issue and identifies the matching source (1)', async () => {
  const url = `/w/issues/${await key('i5')}`;
  for (const type of ['all', 'activity']) for (const mode of ['keyword', 'exact', 'hybrid']) {
    assert.deepEqual(sources(await search({ query: 'quasarcomment', type, mode })),
      [{ id: 'src-comment', type: 'activity', sourceKind: 'comment', sourceId: 'src-comment', issueId: 'i5', url }], `${type} ${mode}`);
    assert.deepEqual(sources(await search({ query: 'quasarreply', type, mode })),
      [{ id: 'src-reply', type: 'activity', sourceKind: 'reply', sourceId: 'src-reply', issueId: 'i5', url }], `${type} ${mode}`);
  }
  // The source's own time is its date, and the parent filter applies to the parent.
  assert.deepEqual(sources(await search({ query: 'quasarreply', after: '2026-03-02T00:00:00Z' })), []);
  assert.deepEqual(sources(await search({ query: 'quasarreply', projectId: 'p1' })), []);
  assert.equal((await search({ query: 'quasarreply', projectId: 'p2' })).results.length, 1);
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
    assert.deepEqual(Array.from((await search({ query: 'stalereplyword', mode })).results, r => r.id), ['src-edited'], mode);
  }
  await prisma.issueComment.update({ where: { id: 'src-edited' }, data: { content: 'freshreplyword' } });
  await prisma.issueComment.delete({ where: { id: 'src-deleted' } });
  for (const mode of ['keyword', 'exact', 'hybrid']) {
    assert.deepEqual(sources(await search({ query: 'stalereplyword', mode })), [], mode);
    assert.deepEqual(sources(await search({ query: 'vanishedreplyword', mode })), [], mode);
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
  } finally {
    await prisma.issue.update({ where: { id: 'i9' }, data: { deletedAt: null } });
  }
});

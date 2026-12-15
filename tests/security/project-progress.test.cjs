const { assert, test, load } = require('./helpers.cjs');
const { Prisma } = require('@prisma/client');
const { databaseFromSchema } = require('../agents/seats-db.cjs');

let db;
const comment = load('src/lib/comment-html.ts', {
  'isomorphic-dompurify': { default: require('isomorphic-dompurify') }, marked: require('marked'),
});
test.before(async () => {
  db = await databaseFromSchema(({ psql, schema }) => psql(schema));
  const p = db.prisma;
  for (const id of ['viewer', 'outside']) {
    await p.user.create({ data: { id, email: id + '@example.test' } });
    await p.workspace.create({ data: { id, name: id, slug: id, ownerId: id } });
  }
  for (const id of ['studio', 'other', 'outside']) {
    await p.project.create({ data: { id, name: id, slug: id, issuePrefix: id, workspaceId: id === 'outside' ? id : 'viewer' } });
  }
  await p.projectStatus.createMany({ data: [
    { id: 'finished', projectId: 'studio', name: 'done', displayName: 'Shipped', isFinal: true },
    { id: 'cancel', projectId: 'studio', name: 'cancelled', displayName: 'Dropped', isFinal: true },
    { id: 'private', projectId: 'outside', name: 'done', displayName: 'Private status', isFinal: true },
  ] });
  const issue = (id, fields = {}) => ({ id, issueKey: id, title: id, projectId: 'studio', workspaceId: 'viewer', ...fields });
  await p.issue.createMany({ data: [
    issue('epic', { type: 'EPIC' }), issue('another', { type: 'EPIC', projectId: 'other' }),
    issue('checks', { type: 'EPIC' }),
    issue('rendered', { parentId: 'checks', description: comment.commentHtml('## Work card\n- Kind: release\n- Wave: 0\n\n## Release checks\n- [x] Smoke test\n- [ ] Sign off') }),
    issue('plan', { parentId: 'checks', description: '## Work card\n- Kind: release\n\n## What\nCheck after deploy:\n1. Verified in production\n2. Done' }),
    issue('both', { parentId: 'epic', statusId: 'finished' }), issue('relation', { statusId: 'cancel' }),
    issue('legacy', { parentId: 'epic', status: 'canceled' }),
    issue('release', { parentId: 'epic', description: '## Work card\n- Kind: release\n- Wave: 3 of DEMO-1\n\n## Release checks\n- [x] Smoke test\n- [ ] Sign off' }),
    issue('nested', { parentId: 'both' }), issue('external', { projectId: 'other' }),
    issue('hidden-status', { parentId: 'epic', statusId: 'private' }),
    issue('hidden-deleted', { parentId: 'epic', deletedAt: new Date() }),
    issue('hidden-request', { parentId: 'epic', agentRequestRole: 'reviewer' }),
    issue('hidden-milestone', { parentId: 'epic', type: 'MILESTONE' }),
    issue('hidden-project', { parentId: 'epic', projectId: 'other' }),
    issue('hidden-space', { parentId: 'epic', projectId: 'outside', workspaceId: 'outside' }),
  ] });
  await p.issueRelation.createMany({ data: [
    ['both', 'PARENT', 'epic'], ['relation', 'PARENT', 'epic'], ['hidden-space', 'PARENT', 'epic'],
    ['both', 'BLOCKS', 'release'], ['release', 'BLOCKED_BY', 'both'], ['release', 'BLOCKED_BY', 'external'],
    ['hidden-space', 'BLOCKS', 'release'], ['release', 'BLOCKS', 'hidden-status'], ['hidden-request', 'BLOCKS', 'both'],
    ['hidden-deleted', 'BLOCKED_BY', 'release'],
  ].map(([sourceIssueId, relationType, targetIssueId]) => ({ sourceIssueId, relationType, targetIssueId })) });
  for (const id of ['studio', 'other']) {
    await p.repository.create({ data: { id, projectId: id, githubRepoId: id, owner: 'demo', name: id, fullName: 'demo/' + id, webhookSecret: 'fixture' } });
    await p.pullRequest.create({ data: { repositoryId: id, githubPrId: id === 'studio' ? 7 : 999, issueId: 'both',
      title: 'Change', state: 'MERGED', checks: { create: { name: 'Build', status: 'SUCCESS' } } } });
  }
});
test.after(() => db?.stop());

function read(epicId = 'epic', actor = 'viewer', projectId = 'studio') {
  const prisma = db.prisma.$extends(load('src/lib/issue-visibility.ts').issueVisibilityExtension(Prisma.dmmf.datamodel.models));
  const deps = {
    'next/server': { NextResponse: Response }, '@/lib/prisma': { prisma },
    '@/lib/session': { getCurrentUser: async () => actor ? { id: actor } : null },
    '@/lib/post-access': load('src/lib/post-access.ts'),
    '@/lib/issue-finder': load('src/lib/issue-finder.ts', { '@/lib/prisma': { prisma } }),
    '@/lib/html-sanitizer': load('src/lib/html-sanitizer.ts'),
    '@/lib/comment-html': comment,
  };
  deps['@/lib/github/access'] = load('src/lib/github/access.ts', deps);
  const { GET } = load('src/app/api/projects/[projectId]/progress/route.ts', deps, { console, URL });
  return GET(new Request('https://example.test/progress?epicId=' + epicId), { params: Promise.resolve({ projectId }) });
}

test('limits every count, link and dependency to what the viewer can read', async () => {
  assert.equal((await read('epic', null)).status, 401);
  assert.equal((await read('epic', 'outside')).status, 404);
  assert.equal((await read('another')).status, 404);
  assert.equal((await read('both')).status, 404);
  assert.equal((await read('')).status, 400);
  const response = await read();
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
  const result = await response.json();
  assert.doesNotMatch(JSON.stringify(result), /hidden-|Private status|999|demo\/other/);
  const both = result.cards.find(row => row.id === 'both');
  assert.deepEqual(both.blocks.map(item => item.id), ['release']);
  assert.deepEqual(both.pulls, [{ number: 7, url: 'https://github.com/demo/studio/pull/7', state: 'MERGED', checks: 1, passed: 1 }]);
  const release = result.cards.find(row => row.id === 'release');
  assert.deepEqual(release.dependsOn.map(item => item.id).sort(), ['both', 'external']);
});

test('counts direct children once and distinguishes cancellations', async () => {
  const { cards } = await (await read()).json();
  assert.deepEqual(cards.map(row => row.id).sort(), ['both', 'legacy', 'relation', 'release']);
  assert.deepEqual(cards.filter(row => row.group === 'done').map(row => row.id), ['both']);
  assert.deepEqual(cards.filter(row => row.group === 'cancelled').map(row => row.id).sort(), ['legacy', 'relation']);
  const release = cards.find(row => row.id === 'release');
  assert.equal(release.wave, 3);
  assert.deepEqual(release.releaseChecks, [{ text: 'Smoke test', checked: true }, { text: 'Sign off', checked: false }]);
});

test('reads rendered release checkboxes without treating planned steps as proof', async () => {
  const { cards } = await (await read('checks')).json();
  const rendered = cards.find(row => row.id === 'rendered');
  assert.equal(rendered.wave, 0);
  assert.deepEqual(rendered.releaseChecks, [{ text: 'Smoke test', checked: true }, { text: 'Sign off', checked: false }]);
  assert.deepEqual(cards.find(row => row.id === 'plan').releaseChecks.map(item => item.checked), [null, null]);
});

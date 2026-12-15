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
  for (const id of ['studio', 'other', 'sole', 'outside']) {
    await p.project.create({ data: { id, name: id, slug: id, issuePrefix: id, workspaceId: id === 'outside' ? id : 'viewer' } });
  }
  await p.workspace.create({ data: { id: 'second', name: 'Second', slug: 'second', ownerId: 'viewer' } });
  await p.project.create({ data: { id: 'second', name: 'Second', slug: 'second', issuePrefix: 'SECOND', workspaceId: 'second' } });
  await p.projectStatus.createMany({ data: [
    { id: 'finished', projectId: 'studio', name: 'done', displayName: 'Shipped', isFinal: true },
    { id: 'cancel', projectId: 'studio', name: 'cancelled', displayName: 'Dropped', isFinal: true },
    { id: 'abandoned', projectId: 'studio', name: 'withdrawn', displayName: '  CaNcElEd  ', isFinal: true },
    { id: 'open', projectId: 'studio', name: 'deprecated', displayName: 'Deprecated', isFinal: false },
    { id: 'delivered', projectId: 'other', name: 'done', displayName: 'Delivered', isFinal: true },
    { id: 'staged', projectId: 'other', name: 'complete', displayName: 'Staged', isFinal: false },
    { id: 'withdrawn', projectId: 'sole', name: 'cancelled', displayName: 'Called off', isFinal: true },
    { id: 'unassigned', projectId: 'sole', name: 'blocked', displayName: 'Blocked' },
    { id: 'review', projectId: 'sole', name: 'code_review', displayName: 'Review' },
    { id: 'paused', projectId: 'sole', name: 'paused', displayName: 'Paused', category: 'blocked' },
    { id: 'complete', projectId: 'sole', name: 'approved', displayName: 'Approved', category: 'done' },
    { id: 'private', projectId: 'outside', name: 'done', displayName: 'Private status', isFinal: true },
  ] });
  const issue = (id, fields = {}) => ({ id, issueKey: id, title: id, projectId: 'studio', workspaceId: 'viewer', ...fields });
  const bug = '## Summary\nBuild &mdash; verify **the form**.\n\n## Steps to reproduce\n1. Open it.';
  const headings = '## (Work   card):\n- Kind: release\n- Wave: 4\n- [x] Deploy\n\n## What:\nShip it.\nCheck  after  deploy :\n1. Inspect logs\n\n## Done   when:\n1. Verify production\n\n## Check after deploy:\n1. Notify support';
  const scope = '## Work card\n- Kind: release\n- Wave: &#50;\n- [ ] Prepare\n\n## Check after deploy\n1. Compare &amp; confirm\n2. [x] Smoke test\n\n## Done when\n1. Announce\n\n- [ ] Sign off\n\n## Release checks\n- [x] Deploy\n\n### Notes\n- [x] Example\n\n## Examples\n- [x] Sample';
  await p.issue.createMany({ data: [
    issue('epic', { type: 'EPIC' }), issue('another', { type: 'EPIC', projectId: 'other' }),
    issue('checks', { type: 'EPIC', description: '### Release checks\n- [x] First trial\n\n## Notes\n- [x] Example' }),
    issue('ordinary', { parentId: 'checks', description: '## Work card\n- Wave: 2 of 5\n\n## What\nTrack **new** items.\n\n## Done when\n1. Ships.' }),
    issue('example', { parentId: 'checks', description: '## Release checks\n\n```md\n- [x] Example only\n```\n\n<div hidden><ul><li><input type="checkbox" checked>Hidden</li></ul></div>' }),
    issue('direct', { parentId: 'checks', description: '## Work card\n- Kind: release\n- [ ] Wait\n- [x] Verify' }),
    issue('rendered', { parentId: 'checks', description: comment.commentHtml('## Work card\n- Kind: release\n- Wave: 0\n\n## Release checks\n- [x] Smoke test\n- [ ] Sign off') }),
    issue('plan', { parentId: 'checks', description: '## Work card\n- Kind: release\n\n## What\nCheck after deploy:\n1. Verified in production\n2. Done' }),
    issue('inline-plan', { parentId: 'checks', description: '## Work card\n- Kind: release\n\n## What\nDeploy `form`.\nCheck after deploy:\n1. Check the form' }),
    issue('headings', { parentId: 'checks', description: headings }),
    issue('headings-html', { parentId: 'checks', description: comment.commentHtml(headings) }),
    issue('examples', { type: 'EPIC', description: '## Examples:\n### Work card\n- Kind: release\n- Wave: 9\n\n### Release checks\n- [x] Deploy\n\n#### Goal\nSample goal\n\n## Goal:\nReal goal\n\n## Done when\n1. Ordinary task' }),
    issue('sample-plan', { parentId: 'examples', description: '## Example: staging\n### Work card\n- Kind: release\n- Wave: 8\n\n### Release checks\n- [x] Trial\n\n## Done when\n1. Ordinary task' }),
    issue('boxes', { parentId: 'examples', description: `<h3>Example</h3><h4>Release checks</h4><p><input type="checkbox" checked>Sample</p>
      <h3>Examples — staging</h3><h4>Release checks</h4><p><input type="checkbox" checked>Trial</p>
      <h2>Release   checks:</h2><ul><li><span><input type="checkbox" checked></span>Deploy <input type="checkbox">Smoke test</li></ul>
      <p class="invisible"><input type="checkbox" checked>Hidden row</p>
      <label><input class="opacity-0" type="checkbox" checked>Hidden control</label>
      <div class="sr-only"><input type="checkbox" checked>Hidden result</div>
      <p><input type="checkbox">Verify <code>logs</code></p><label><input type="checkbox" checked>Notify support</label>
      <details><summary>Sample</summary><ul><li><input type="checkbox" checked>Hidden</li></ul><h2>Notes</h2></details>
      <details open><summary>Checklist</summary><ol><li>Confirm rollout<ul><li><input type="checkbox">Sign off</li></ul></li></ol></details>
      <h2>Notes</h2><label><input type="checkbox" checked>Unrelated</label>` }),
    issue('numbered', { type: 'EPIC', description: `<h2>Release checks</h2>
      <ol><li><p>Verify on a phone</p><p><input type="checkbox" checked>Verify on a desktop</p></li>
      <li><p><input type="checkbox">Verify on a tablet</p><p>3. Review support requests</p></li></ol>
      <p>4. Save the report</p>
      <ul><li><label><input type="checkbox" checked></label><div><p>5. Share the report</p></div></li></ul>
      <h2>Notes</h2><p>1. Ignore this note</p>` }),
    issue('planned', { parentId: 'numbered', description: `<h2>Work card</h2><ul><li>Kind: release</li></ul>
      <h2>Done when</h2><ol><li><p>Verify production</p><p><input type="checkbox" checked>Deploy</p></li></ol>
      <p>2) Check <code>logs</code></p><p>Build 2.1 is available.</p><p>3.14 seconds</p><p><code>3. Sample</code></p>
      <h2>Check after deploy</h2><p>1. Inspect metrics</p><p>2. Notify support</p>
      <ol><li><p>Review alerts</p><p><label><input type="checkbox" checked>Smoke test</label></p>
      <ul><li><input type="checkbox">Sign off</li></ul></li></ol>` }),
    issue('goal', { type: 'EPIC', description: '## Goal\n- Keep &mdash; going\n- Later' }),
    issue('bug', { parentId: 'goal', type: 'BUG', description: bug }),
    issue('bug-html', { parentId: 'goal', type: 'BUG', description: comment.commentHtml(bug) }),
    issue('bug-task', { parentId: 'goal', type: 'BUG', description: bug + '\n\n- [ ] Extra' }),
    issue('goal-html', { parentId: 'goal', description: '<h2>Goal</h2><ul><li hidden>Secret</li><li>Keep &mdash; going</li></ul>' }),
    issue('scope', { parentId: 'checks', description: scope }),
    issue('scope-html', { parentId: 'checks', description: comment.commentHtml(scope) }),
    issue('samples', { parentId: 'checks', description: `<h2>Work card</h2><ul><li>Kind: release</li></ul>
      <h2>Release checks</h2><ul>
      <li data-type="taskItem" data-checked="true">Attribute only</li>
      <li data-type="taskItem" data-checked="true"><input type="checkbox" hidden checked>Hidden input</li>
      <li><code><input type="checkbox" checked>Code</code></li>
      <li style="display:none"><input type="checkbox" checked>Hidden row</li>
      <li><input type="checkbox" checked>Real</li></ul>
      <blockquote><ul><li><input type="checkbox" checked>Quote</li></ul></blockquote>
      <h3>What</h3><p><code>Check after deploy:</code></p><ul><li><input type="checkbox" checked>Sample</li></ul>
      <h3>Notes</h3><p>Check after deploy:</p><ul><li><input type="checkbox" checked>Notes</li></ul>` }),
    issue('status-epic', { type: 'EPIC', projectId: 'sole', statusValue: 'completed' }),
    issue('cancel-epic', { type: 'EPIC', statusId: 'abandoned' }),
    issue('linked-cancel', { parentId: 'cancel-epic', statusId: 'abandoned' }),
    issue('legacy-cancel', { parentId: 'cancel-epic', status: 'withdrawn' }),
    issue('completed', { parentId: 'status-epic', projectId: 'sole', status: 'completed' }),
    issue('called-off', { parentId: 'status-epic', projectId: 'sole', status: 'Called off' }),
    issue('uncategorized', { parentId: 'status-epic', projectId: 'sole', statusId: 'unassigned' }),
    issue('review', { parentId: 'status-epic', projectId: 'sole', status: 'Review' }),
    issue('paused', { parentId: 'status-epic', projectId: 'sole', statusId: 'paused' }),
    issue('approved', { parentId: 'status-epic', projectId: 'sole', statusId: 'complete' }),
    issue('withdrawal', { projectId: 'other', status: 'canceled' }),
    issue('both', { parentId: 'epic', statusId: 'finished' }), issue('relation', { statusId: 'cancel' }),
    issue('legacy', { parentId: 'epic', status: 'canceled' }),
    issue('renamed', { parentId: 'epic', status: 'Dropped' }),
    issue('old', { parentId: 'epic', status: 'Deprecated' }),
    issue('release', { parentId: 'epic', description: '## Work card\n- Kind: release\n- Wave: 3 of DEMO-1\n\n## Release checks\n- [x] Smoke test\n- [ ] Sign off' }),
    issue('nested', { parentId: 'both' }),
    issue('external', { projectId: 'other', status: 'Delivered' }),
    issue('staging', { projectId: 'other', status: 'complete' }),
    issue('milestone', { type: 'MILESTONE', parentId: 'epic' }),
    issue('hidden-status', { parentId: 'epic', statusId: 'private' }),
    issue('hidden-deleted', { parentId: 'epic', deletedAt: new Date() }),
    issue('hidden-request', { parentId: 'epic', agentRequestRole: 'reviewer' }),
    issue('hidden-milestone', { parentId: 'epic', type: 'MILESTONE' }),
    issue('hidden-project', { parentId: 'epic', projectId: 'other' }),
    issue('hidden-space', { parentId: 'epic', projectId: 'outside', workspaceId: 'outside' }),
    issue('hidden-readable', { projectId: 'second', workspaceId: 'second' }),
    issue('hidden-mismatch', { type: 'EPIC', workspaceId: 'second' }),
  ] });
  await p.issueRelation.createMany({ data: [
    ['both', 'PARENT', 'epic'], ['relation', 'PARENT', 'epic'], ['hidden-space', 'PARENT', 'epic'],
    ['linked-cancel', 'BLOCKS', 'cancel-epic'], ['legacy-cancel', 'BLOCKED_BY', 'cancel-epic'],
    ['both', 'BLOCKS', 'release'], ['release', 'BLOCKED_BY', 'both'], ['release', 'BLOCKED_BY', 'external'],
    ['milestone', 'BLOCKS', 'release'], ['staging', 'BLOCKED_BY', 'release'],
    ['hidden-space', 'BLOCKS', 'release'], ['release', 'BLOCKS', 'hidden-status'], ['hidden-request', 'BLOCKS', 'both'],
    ['hidden-deleted', 'BLOCKED_BY', 'release'],
    ['staging', 'BLOCKS', 'epic'], ['epic', 'BLOCKED_BY', 'staging'], ['epic', 'BLOCKED_BY', 'milestone'],
    ['completed', 'BLOCKS', 'epic'], ['withdrawal', 'BLOCKS', 'epic'], ['uncategorized', 'BLOCKS', 'epic'],
    ['epic', 'BLOCKS', 'external'], ['external', 'BLOCKED_BY', 'epic'], ['called-off', 'BLOCKED_BY', 'epic'],
    ['hidden-space', 'BLOCKS', 'epic'], ['epic', 'BLOCKED_BY', 'hidden-request'], ['epic', 'BLOCKS', 'hidden-deleted'],
    ['hidden-status', 'BLOCKED_BY', 'epic'],
    ['epic', 'BLOCKED_BY', 'hidden-readable'], ['hidden-mismatch', 'BLOCKS', 'epic'],
  ].map(([sourceIssueId, relationType, targetIssueId]) => ({ sourceIssueId, relationType, targetIssueId })) });
  for (const id of ['studio', 'other']) {
    await p.repository.create({ data: { id, projectId: id, githubRepoId: id, owner: 'demo', name: id, fullName: 'demo/' + id, webhookSecret: 'fixture' } });
    await p.pullRequest.create({ data: { repositoryId: id, githubPrId: id === 'studio' ? 7 : 999, issueId: 'both',
      title: 'Change', state: 'MERGED', checks: { create: [
        { name: 'Build', status: 'SUCCESS', conclusion: 'success' },
        { name: 'Tests', status: 'SUCCESS', conclusion: 'failure' },
        { name: 'Skipped', status: 'SUCCESS', conclusion: 'skipped' },
        { name: 'Unknown', status: 'SUCCESS' },
        { name: 'Running', status: 'PENDING' },
      ] } } });
  }
  await p.pullRequest.create({ data: { repositoryId: 'studio', githubPrId: 8, issueId: 'epic', title: 'Epic only', state: 'MERGED' } });
});
test.after(() => db?.stop());

function read(epicId = 'epic', actor = 'viewer', projectId = 'studio') {
  const prisma = db.prisma.$extends(load('src/lib/issue-visibility.ts').issueVisibilityExtension(Prisma.dmmf.datamodel.models));
  const deps = {
    'next/server': { NextResponse: Response }, '@/lib/prisma': { prisma },
    '@/lib/session': { getCurrentUser: async () => actor ? { id: actor } : null },
    '@/lib/post-access': load('src/lib/post-access.ts'),
    '@/lib/issue-finder': load('src/lib/issue-finder.ts', { '@/lib/prisma': { prisma } }),
    'isomorphic-dompurify': { default: require('isomorphic-dompurify') },
    '@/lib/comment-html': comment, marked: require('marked'),
  };
  deps['@/lib/github/access'] = load('src/lib/github/access.ts', deps);
  const { GET } = load('src/app/api/projects/[projectId]/progress/route.ts', deps, { console, URL });
  return GET(new Request('https://example.test/progress?epicId=' + epicId), { params: Promise.resolve({ projectId }) });
}

test('limits every count, link and dependency to what the viewer can read', async () => {
  assert.equal((await read('epic', null)).status, 401);
  assert.equal((await read('epic', 'outside')).status, 404);
  assert.equal((await read('another')).status, 404);
  assert.equal((await read('hidden-mismatch')).status, 404);
  assert.equal((await read('both')).status, 404);
  assert.equal((await read('')).status, 400);
  const response = await read();
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
  const result = await response.json();
  assert.doesNotMatch(JSON.stringify(result), /hidden-|Private status|999|demo\/other/);
  const both = result.cards.find(row => row.id === 'both');
  assert.deepEqual(both.blocks.map(item => item.id), ['release']);
  assert.deepEqual(both.pulls, [{ number: 7, url: 'https://github.com/demo/studio/pull/7', state: 'MERGED', checks: 5, passed: 1, unverified: 1 }]);
  const release = result.cards.find(row => row.id === 'release');
  assert.deepEqual(release.dependsOn.map(item => item.id).sort(), ['both', 'external', 'milestone']);
  assert.equal(release.dependsOn.find(item => item.id === 'external').group, 'done');
  assert.equal(release.blocks.find(item => item.id === 'staging').group, 'todo');
});

test('counts direct children once and distinguishes cancellations', async () => {
  const { cards } = await (await read()).json();
  assert.deepEqual(cards.map(row => row.id).sort(), ['both', 'legacy', 'old', 'relation', 'release', 'renamed']);
  assert.deepEqual(cards.filter(row => row.group === 'done').map(row => row.id), ['both']);
  assert.deepEqual(cards.filter(row => row.group === 'cancelled').map(row => row.id).sort(), ['legacy', 'relation', 'renamed']);
  assert.equal(cards.find(row => row.id === 'old').group, 'todo');
  const release = cards.find(row => row.id === 'release');
  assert.equal(release.wave, 3);
  assert.deepEqual(release.releaseChecks, [{ text: 'Smoke test', checked: true }, { text: 'Sign off', checked: false }]);
});

test('projects readable epic relations once per direction with project-specific statuses', async () => {
  const { epic, cards } = await (await read()).json();
  const groups = rows => Object.fromEntries(rows.map(row => [row.id, row.group]));
  assert.equal(epic.dependsOn.length, 5);
  assert.deepEqual(groups(epic.dependsOn), {
    staging: 'todo', milestone: 'todo', completed: 'done', withdrawal: 'cancelled', uncategorized: 'todo',
  });
  assert.equal(epic.dependsOn.find(row => row.id === 'completed').status, 'completed');
  assert.doesNotMatch(epic.dependsOn.find(row => row.id === 'withdrawal').status, /Delivered/);
  assert.equal(epic.blocks.length, 2);
  assert.deepEqual(groups(epic.blocks), { external: 'done', 'called-off': 'cancelled' });
  assert.equal(epic.pulls, undefined);
  assert.equal(cards.length, 6);
  assert.equal(cards.flatMap(row => row.pulls).length, 1);
});

test('uses configured categories and keeps legacy completion separate from a sole cancelled final status', async () => {
  const { epic, cards } = await (await read('status-epic', 'viewer', 'sole')).json();
  assert.equal(epic.group, 'done');
  assert.equal(epic.status, 'completed');
  assert.deepEqual(Object.fromEntries(cards.map(row => [row.id, row.group])), {
    completed: 'done', 'called-off': 'cancelled', uncategorized: 'todo', review: 'todo', paused: 'blocked', approved: 'done',
  });
  assert.equal(cards.find(row => row.id === 'completed').status, 'completed');
  assert.equal(cards.find(row => row.id === 'called-off').status, 'Called off');
});

test('a cancellation display name closes linked and legacy work without marking it done', async () => {
  const { epic, cards } = await (await read('cancel-epic')).json();
  assert.equal(epic.group, 'cancelled');
  assert.deepEqual(cards.map(row => row.group), ['cancelled', 'cancelled']);
  assert.equal(epic.dependsOn[0].group, 'cancelled');
  assert.equal(epic.blocks[0].group, 'cancelled');
});

test('shows the first visible Goal item and Bug Summary consistently in Markdown and editor HTML', async () => {
  const { epic, cards } = await (await read('goal')).json();
  assert.equal(epic.brief, 'Keep — going');
  assert.equal(cards.find(row => row.id === 'goal-html').brief, 'Keep — going');
  for (const id of ['bug', 'bug-html', 'bug-task']) {
    assert.equal(cards.find(row => row.id === id).brief, 'Build — verify the form.');
  }
});

test('matches Collab template headings without dropping planned steps beside a checked deployment', async () => {
  const { cards } = await (await read('checks')).json();
  for (const id of ['headings', 'headings-html']) {
    const row = cards.find(card => card.id === id);
    assert.equal(row.brief, 'Ship it.');
    assert.equal(row.wave, 4);
    assert.deepEqual(row.releaseChecks, [
      { text: 'Deploy', checked: true }, { text: 'Inspect logs', checked: null },
      { text: 'Verify production', checked: null }, { text: 'Notify support', checked: null },
    ]);
  }
});

test('skips labeled examples, hidden utilities and closed details while keeping visible checks', async () => {
  const { epic, cards } = await (await read('examples')).json();
  assert.equal(epic.wave, null);
  assert.equal(epic.releaseChecks, null);
  assert.equal(epic.brief, 'Real goal');
  const example = cards.find(row => row.id === 'sample-plan');
  assert.equal(example.releaseChecks, null);
  assert.equal(example.wave, null);
  assert.deepEqual(cards.find(row => row.id === 'boxes').releaseChecks, [
    { text: 'Deploy', checked: true }, { text: 'Smoke test', checked: false },
    { text: 'Verify logs', checked: false }, { text: 'Notify support', checked: true },
    { text: 'Confirm rollout', checked: null }, { text: 'Sign off', checked: false },
  ]);
});

test('keeps numbered steps unverified alongside separate checkbox paragraphs in every release section', async () => {
  const { epic, cards } = await (await read('numbered')).json();
  assert.deepEqual(epic.releaseChecks, [
    { text: 'Verify on a phone', checked: null }, { text: 'Verify on a desktop', checked: true },
    { text: 'Verify on a tablet', checked: false }, { text: 'Review support requests', checked: null },
    { text: 'Save the report', checked: null }, { text: '5. Share the report', checked: true },
  ]);
  assert.deepEqual(cards.find(row => row.id === 'planned').releaseChecks, [
    { text: 'Verify production', checked: null }, { text: 'Deploy', checked: true },
    { text: 'Check logs', checked: null }, { text: 'Inspect metrics', checked: null },
    { text: 'Notify support', checked: null }, { text: 'Review alerts', checked: null },
    { text: 'Smoke test', checked: true }, { text: 'Sign off', checked: false },
  ]);
});

test('reads rendered release checkboxes without treating planned steps as proof', async () => {
  const { cards, epic } = await (await read('checks')).json();
  const ordinary = cards.find(row => row.id === 'ordinary');
  assert.equal(ordinary.wave, 2);
  assert.equal(ordinary.brief, 'Track new items.');
  assert.equal(ordinary.releaseChecks, null);
  assert.deepEqual(epic.releaseChecks, [{ text: 'First trial', checked: true }]);
  assert.deepEqual(cards.find(row => row.id === 'example').releaseChecks, []);
  assert.deepEqual(cards.find(row => row.id === 'direct').releaseChecks, [{ text: 'Wait', checked: false }, { text: 'Verify', checked: true }]);
  const rendered = cards.find(row => row.id === 'rendered');
  assert.equal(rendered.wave, 0);
  assert.deepEqual(rendered.releaseChecks, [{ text: 'Smoke test', checked: true }, { text: 'Sign off', checked: false }]);
  assert.deepEqual(cards.find(row => row.id === 'plan').releaseChecks.map(item => item.checked), [null, null]);
  const inline = cards.find(row => row.id === 'inline-plan');
  assert.equal(inline.brief, 'Deploy form.');
  assert.deepEqual(inline.releaseChecks, [{ text: 'Check the form', checked: null }]);
  assert.deepEqual(cards.find(row => row.id === 'samples').releaseChecks, [{ text: 'Real', checked: true }]);
  for (const id of ['scope', 'scope-html']) {
    const row = cards.find(card => card.id === id);
    assert.equal(row.wave, 2);
    assert.deepEqual(row.releaseChecks, [
      { text: 'Prepare', checked: false }, { text: 'Compare & confirm', checked: null },
      { text: 'Smoke test', checked: true }, { text: 'Announce', checked: null },
      { text: 'Sign off', checked: false }, { text: 'Deploy', checked: true },
    ]);
  }
});

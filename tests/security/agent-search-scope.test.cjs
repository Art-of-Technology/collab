const { before, after } = require('node:test');
const { Prisma } = require('@prisma/client');
const { assert, test, load } = require('./helpers.cjs');
const { seatsDatabase } = require('../agents/seats-db.cjs');

// The search scope (CLB-1563) against a real PostgreSQL: who may search what, before ranking and again before display.
// Workspace w has projects p1, p2 and p3; foreign has p4. Every row whose id starts with "hidden" must never qualify.
let db, raw, scopeModule, finder, access;
const all = ['issues:read', 'context:read'];
const token = (userId, scopes = all) => ({ kind: 'token', userId, workspaceId: 'w', scopes });
const session = userId => ({ kind: 'session', userId, workspaceId: 'w' });

before(async () => {
  db = await seatsDatabase();
  raw = db.prisma;
  await raw.user.createMany({ data: ['owner', 'reader', 'seat1', 'wseat', 'retired', 'outsider', 'leaver'].map(id => ({ id, name: id, email: `${id}@example.test` })) });
  for (const [id, ownerId] of [['w', 'owner'], ['foreign', 'outsider']]) await raw.workspace.create({ data: { id, name: id, slug: id, ownerId } });
  await raw.workspaceMember.createMany({ data: ['reader', 'seat1', 'wseat', 'retired', 'leaver'].map(userId => ({ workspaceId: 'w', userId })) });
  await raw.project.createMany({ data: ['p1', 'p2', 'p3', 'p4'].map((id, i) => ({ id, workspaceId: i === 3 ? 'foreign' : 'w', name: id, slug: id, issuePrefix: id.toUpperCase() })) });
  await raw.agentSeat.createMany({ data: [
    { id: 's1', workspaceId: 'w', projectId: 'p1', role: 'developer', userId: 'seat1', name: 'Seat one' },
    { id: 'sw', workspaceId: 'w', projectId: null, role: 'developer', userId: 'wseat', name: 'Workspace seat' },
    { id: 'sr', workspaceId: 'w', projectId: 'p1', role: 'developer', userId: 'retired', name: 'Retired', retiredAt: new Date('2026-01-01') },
  ] });
  const issue = (id, projectId, workspaceId = 'w', extra = {}) => ({ id, projectId, workspaceId, title: id, issueKey: id.toUpperCase(), updatedAt: new Date('2026-01-01'), ...extra });
  await raw.issue.createMany({ data: [
    issue('i1', 'p1'), issue('i1b', 'p1'), issue('i2', 'p2'), issue('i3', 'p3'),
    issue('hidden-foreign', 'p4', 'foreign'), issue('hidden-trash', 'p1', 'w', { deletedAt: new Date('2026-01-02') }),
  ] });
  const activity = (id, itemId, projectId) => ({ id, itemId, projectId, workspaceId: 'w', userId: 'owner', action: 'UPDATED' });
  await raw.issueActivity.createMany({ data: [
    activity('a1', 'i1', 'p1'), activity('a1null', 'i1', null), activity('a2', 'i2', 'p2'), activity('a3', 'i3', 'p3'),
    activity('hidden-orphan', 'missing', 'p1'), activity('hidden-mismatch', 'i1', 'p2'), activity('hidden-deleted', 'hidden-trash', 'p1'),
    { ...activity('hidden-foreign-activity', 'hidden-foreign', 'p4'), workspaceId: 'foreign' },
  ] });
  const comment = (id, issueId, parentId = null) => ({ id, issueId, parentId, authorId: 'owner', content: id });
  await raw.issueComment.createMany({ data: [comment('c1', 'i1'), comment('c2', 'i2'), comment('c3', 'i3'), comment('hidden-comment', 'hidden-trash')] });
  await raw.issueComment.createMany({ data: [comment('r1', 'i1', 'c1'), comment('hidden-reply-across', 'i1', 'c2'), comment('hidden-reply-trash', 'hidden-trash', 'hidden-comment')] });
  const run = (id, issueId, extra = {}) => ({ id, issueId, workspaceId: 'w', userId: 'reader', runner: 'local', generation: id,
    state: 'finished', note: 'Handoff', startedAt: new Date('2026-01-02'), endedAt: new Date('2026-01-03'), ...extra });
  await raw.agentRun.createMany({ data: [
    run('run1', 'i1'), run('run2', 'i2'), run('hidden-run', 'hidden-trash'), run('hidden-run-workspace', 'i1', { workspaceId: 'foreign' }),
    run('hidden-run-open', 'i1', { state: 'running', endedAt: null }), run('hidden-run-empty', 'i1', { note: '' }),
  ] });
  await raw.contextFolder.create({ data: { id: 'trashed-folder', name: 'Trash', workspaceId: 'w', createdById: 'owner', deletedAt: new Date('2026-01-02') } });
  const note = (id, extra) => ({ id, title: id, content: '<p>body</p>', authorId: 'owner', workspaceId: 'w', scope: 'PROJECT', ...extra });
  await raw.note.createMany({ data: [
    note('n1', { projectId: 'p1' }), note('n2', { projectId: 'p2' }), note('n3', { projectId: 'p3' }), note('nw', { scope: 'WORKSPACE' }),
    note('hidden-restricted', { projectId: 'p1', isRestricted: true }), note('hidden-expired', { projectId: 'p1', expiresAt: new Date('2020-01-01') }),
    note('hidden-encrypted', { projectId: 'p1', isEncrypted: true }), note('hidden-personal', { scope: 'PERSONAL' }),
    note('hidden-shared', { scope: 'SHARED' }), note('hidden-credentials', { projectId: 'p1', type: 'CREDENTIALS' }),
    note('hidden-api_keys', { projectId: 'p1', type: 'API_KEYS' }), note('hidden-env_vars', { projectId: 'p1', type: 'ENV_VARS' }),
    note('hidden-folder', { projectId: 'p1', folderId: 'trashed-folder' }),
    note('hidden-foreign-note', { workspaceId: 'foreign', projectId: 'p4', authorId: 'outsider' }),
  ] });
  // The personal and shared Notes are shared with the reader, so the canonical reader lets the reader open them.
  await raw.noteShare.createMany({ data: ['hidden-personal', 'hidden-shared'].map(noteId => ({ noteId, userId: 'reader', permission: 'READ', sharedBy: 'owner' })) });
  const prisma = raw.$extends(load('src/lib/issue-visibility.ts').issueVisibilityExtension(Prisma.dmmf.datamodel.models));
  const deps = { '@/lib/prisma': { prisma } };
  finder = load('src/lib/issue-finder.ts', deps, { Date });
  access = load('src/lib/secrets/access.ts', { ...deps, '@/lib/issue-finder': finder }, { Date });
  scopeModule = load('src/lib/agent-search-scope.ts', {
    ...deps, '@/lib/issue-finder': finder, '@/lib/secrets/access': access, '@/lib/oauth-scopes': load('src/lib/oauth-scopes.ts'),
    './agent-search-query': load('src/lib/agent-search-query.ts', { zod: require('zod') }, { Buffer }),
  }, { Date });
  db.app = prisma;
});

after(async () => { await db?.stop(); });

const ids = rows => rows.map(row => row.id).sort();
const scopeFor = (caller, request = {}) => scopeModule.resolveSearchScope(db.app, caller, { type: 'all', ...request });

// Every candidate a scope lets ranking see, by source kind; activity is checked against its authorized parents.
async function candidates(scope) {
  const app = db.app;
  const parents = scope.where.parent ? await app.issue.findMany({ where: scope.where.parent, select: { id: true, projectId: true } }) : [];
  const [issue, note, activity, comment, exitNote] = await Promise.all([
    scope.where.issue ? app.issue.findMany({ where: scope.where.issue, select: { id: true } }) : [],
    scope.where.note ? app.note.findMany({ where: scope.where.note, select: { id: true } }) : [],
    scope.where.parent ? app.issueActivity.findMany({ where: scope.activityWhere(parents), select: { id: true } }) : [],
    scope.where.comment ? app.issueComment.findMany({ where: scope.where.comment, select: { id: true } }) : [],
    scope.where.exitNote ? app.agentRun.findMany({ where: scope.where.exitNote, select: { id: true } }) : [],
  ]);
  return { issue: ids(issue), note: ids(note), activity: ids(activity), comment: ids(comment), exitNote: ids(exitNote) };
}

const everything = () => Promise.all([
  db.app.issue.findMany({ select: { id: true } }).then(rows => rows.map(r => ({ type: 'issue', id: r.id }))),
  raw.note.findMany({ select: { id: true } }).then(rows => rows.map(r => ({ type: 'note', id: r.id }))),
  raw.issueActivity.findMany({ select: { id: true } }).then(rows => rows.map(r => ({ type: 'activity', id: r.id }))),
  raw.issueComment.findMany({ select: { id: true } }).then(rows => rows.map(r => ({ type: 'comment', id: r.id }))),
  raw.agentRun.findMany({ select: { id: true } }).then(rows => rows.map(r => ({ type: 'exitNote', id: r.id }))),
  // A trashed issue is invisible through the application client, so ask for it by id as a direct match would.
  [{ type: 'issue', id: 'hidden-trash' }],
]).then(lists => lists.flat());

test('Given a project token, when another project or workspace matches, then no ID, count, excerpt or URL escapes (1)', async () => {
  const project = await scopeFor(token('seat1'));
  assert.equal(project.userId, 'seat1');
  assert.equal(project.workspaceId, 'w');
  assert.deepEqual([...project.allowedProjects], ['p1']);
  assert.deepEqual(await candidates(project), {
    issue: ['i1', 'i1b'], note: ['n1'], activity: ['a1', 'a1null'], comment: ['c1', 'r1'], exitNote: ['run1'],
  });
  assert.equal(await db.app.issue.count({ where: project.where.issue }), 2, 'counts see only the project');
  // The display recheck passes nothing outside p1, even when asked for it by id.
  const shown = await project.recheck(await everything());
  assert.deepEqual([...shown].sort(), ['activity:a1', 'activity:a1null', 'comment:c1', 'comment:r1', 'exitNote:run1', 'issue:i1', 'issue:i1b', 'note:n1']);
  // A filter can only narrow: another project, or one of another workspace, is not found.
  for (const projectId of ['p2', 'p4', 'missing']) {
    await assert.rejects(scopeFor(token('seat1'), { projectId }), { status: 404, code: 'project_not_found' });
  }
  await assert.rejects(scopeFor(token('reader'), { projectId: 'p4' }), { status: 404, code: 'project_not_found' });

  // A token of the whole workspace and a seat of the whole workspace see p1 to p3, never p4.
  for (const caller of [token('reader'), token('wseat'), session('reader')]) {
    const scope = await scopeFor(caller);
    assert.equal(scope.allowedProjects, null);
    assert.deepEqual(await candidates(scope), {
      issue: ['i1', 'i1b', 'i2', 'i3'], note: ['n1', 'n2', 'n3', 'nw'], activity: ['a1', 'a1null', 'a2', 'a3'],
      comment: ['c1', 'c2', 'c3', 'r1'], exitNote: ['run1', 'run2'],
    });
  }
  // Parity with the canonical issue reader: every issue the scope admits, findIssueByIdOrKey returns, and no other.
  const scope = await scopeFor(token('reader'));
  const admitted = new Set((await candidates(scope)).issue);
  for (const id of ['i1', 'i1b', 'i2', 'i3', 'hidden-foreign', 'hidden-trash']) {
    const canonical = await finder.findIssueByIdOrKey(id, { userId: 'reader', workspaceId: 'w', select: { id: true } });
    assert.equal(admitted.has(id), !!canonical, id);
  }
  // A filter narrows a workspace token to the project it names.
  assert.deepEqual((await candidates(await scopeFor(token('reader'), { projectId: 'p2' }))).issue, ['i2']);
  // A user from another workspace, and a retired seat, get nothing at all.
  await assert.rejects(scopeFor(token('outsider')), { status: 403, code: 'workspace_access_denied' });
  await assert.rejects(scopeFor(token('retired')), { status: 403, code: 'seat_retired' });
});

test('Given a personal, shared, encrypted or secret note, when searching all types, then every excluded note stays absent (2)', async () => {
  const hidden = (await raw.note.findMany({ where: { id: { startsWith: 'hidden' } }, select: { id: true } })).map(n => ({ type: 'note', id: n.id }));
  assert.equal(hidden.length, 10);
  for (const caller of [token('reader'), session('reader'), token('seat1'), token('owner'), session('owner')]) {
    // The author keeps their own restricted and expired Notes under the current Note policy; nobody else sees them.
    const own = caller.userId === 'owner' ? ['hidden-expired', 'hidden-restricted'] : [];
    const scope = await scopeFor(caller);
    const { note } = await candidates(scope);
    assert.deepEqual(note.filter(id => id.startsWith('hidden')), own, `${caller.kind} ${caller.userId}`);
    assert.deepEqual([...await scope.recheck(hidden)].sort(), own.map(id => `note:${id}`), 'a direct match stays absent');
    for (const id of own) assert.equal((await access.canAccessNote(caller.userId, id)).canAccess, true, id);
  }
  // The reader may open the shared personal and shared Notes elsewhere; search still leaves them out.
  for (const id of ['hidden-personal', 'hidden-shared']) assert.equal((await access.canAccessNote('reader', id)).canAccess, true, id);
  // Parity with the canonical Note reader: every Note the scope admits, canAccessNote opens.
  const scope = await scopeFor(token('reader'));
  for (const id of (await candidates(scope)).note) assert.equal((await access.canAccessNote('reader', id)).canAccess, true, id);
  // Note-only requests are refused the issue filters.
  await assert.rejects(scopeFor(token('reader'), { type: 'note', status: 'Done' }), { status: 400, code: 'invalid_filter' });
  // With an issue filter, a search of all types leaves Notes out.
  const filtered = await scopeFor(token('reader'), { assigneeId: 'nobody' });
  assert.deepEqual([...filtered.types], ['issue', 'activity']);
  assert.equal(filtered.where.note, null);
});

test('Given missing token scopes, when requesting all types, then return 403 (4)', async () => {
  for (const scopes of [['issues:read'], ['context:read'], [], ['issues:write', 'context:write'], ['issues:*']]) {
    await assert.rejects(scopeFor(token('reader', scopes)), { status: 403, code: 'insufficient_scope' }, scopes.join(',') || 'none');
  }
  await assert.rejects(scopeFor(token('reader', ['context:read']), { type: 'activity' }), { status: 403, code: 'insufficient_scope' });
  await assert.rejects(scopeFor(token('reader', ['issues:read']), { type: 'note' }), { status: 403, code: 'insufficient_scope' });
  // A type or caller the scope does not know is denied, never searched with no rule.
  await assert.rejects(scopeFor(token('reader'), { type: 'post' }), { status: 403, code: 'unknown_scope' });
  await assert.rejects(scopeFor({ kind: 'service', userId: 'reader', workspaceId: 'w', scopes: all }), { status: 403, code: 'unknown_scope' });
  // The scope a single type needs is enough for it.
  assert.deepEqual((await scopeFor(token('reader', ['issues:read']), { type: 'issue' })).types.join(), 'issue');
  assert.deepEqual((await scopeFor(token('reader', ['context:read']), { type: 'note' })).types.join(), 'note');
  // An issue-only scope gives no way to rank activity, even with the issues passed as parents.
  const issueOnly = await scopeFor(token('reader', ['issues:read']), { type: 'issue' });
  assert.equal(issueOnly.where.parent, null);
  assert.equal(issueOnly.where.comment, null);
  assert.equal(issueOnly.where.exitNote, null);
  const issues = await db.app.issue.findMany({ where: issueOnly.where.issue, select: { id: true, projectId: true } });
  assert.equal(issues.length, 4);
  assert.equal(await db.app.issueActivity.count({ where: issueOnly.activityWhere(issues) }), 0);
  // An app context maps to a token caller with its own scopes.
  const caller = scopeModule.searchCallerFromAppContext({ user: { id: 'reader' }, workspace: { id: 'w' }, token: { scopes: ['issues:read'] } });
  assert.equal(JSON.stringify(caller), JSON.stringify({ kind: 'token', userId: 'reader', workspaceId: 'w', scopes: ['issues:read'] }));
});

test('Given a deleted or mismatched parent, when evaluating children, then no child qualifies (5)', async () => {
  const scope = await scopeFor(token('reader'));
  const found = await candidates(scope);
  for (const kind of Object.keys(found)) assert.deepEqual(found[kind].filter(id => id.startsWith('hidden')), [], kind);
  const children = [
    'hidden-orphan', 'hidden-mismatch', 'hidden-deleted', 'hidden-foreign-activity',
  ].map(id => ({ type: 'activity', id })).concat(
    ['hidden-comment', 'hidden-reply-across', 'hidden-reply-trash'].map(id => ({ type: 'comment', id })),
    ['hidden-run', 'hidden-run-workspace', 'hidden-run-open', 'hidden-run-empty'].map(id => ({ type: 'exitNote', id })),
  );
  assert.deepEqual([...await scope.recheck(children)], []);
  // Their valid siblings do qualify, so the rejections above are about the parent.
  assert.deepEqual([...await scope.recheck([{ type: 'activity', id: 'a1' }, { type: 'comment', id: 'r1' }, { type: 'exitNote', id: 'run1' }])].sort(),
    ['activity:a1', 'comment:r1', 'exitNote:run1']);
  // A date filter applies to the child's own time, not to its parent.
  const dated = await scopeFor(token('reader'), { after: '2026-01-02T12:00:00Z' });
  assert.deepEqual((await candidates(dated)).exitNote, ['run1', 'run2']);
  assert.deepEqual((await candidates(dated)).issue, []);
});

test('Given revocation between ranking and display, when rechecking access, then the affected record disappears (3)', async () => {
  const ranked = [
    { type: 'issue', id: 'i1' }, { type: 'issue', id: 'i1b' }, { type: 'issue', id: 'i2' }, { type: 'note', id: 'n1' }, { type: 'note', id: 'n2' },
    { type: 'activity', id: 'a2' }, { type: 'comment', id: 'c2' }, { type: 'exitNote', id: 'run2' },
  ];
  const scope = await scopeFor(token('reader'));
  assert.equal((await scope.recheck(ranked)).size, ranked.length);
  // After ranking: i2 moves to the foreign workspace's project, i1b goes to Trash and n1 becomes restricted.
  await raw.issue.update({ where: { id: 'i2' }, data: { workspaceId: 'foreign', projectId: 'p4' } });
  await raw.issue.update({ where: { id: 'i1b' }, data: { deletedAt: new Date() } });
  await raw.note.update({ where: { id: 'n1' }, data: { isRestricted: true } });
  try {
    assert.deepEqual([...await scope.recheck(ranked)].sort(), ['issue:i1', 'note:n2']);
  } finally {
    await raw.issue.update({ where: { id: 'i2' }, data: { workspaceId: 'w', projectId: 'p2' } });
    await raw.issue.update({ where: { id: 'i1b' }, data: { deletedAt: null } });
    await raw.note.update({ where: { id: 'n1' }, data: { isRestricted: false } });
  }
  // A seat moved to another project after ranking loses the first project's records and sees only the new project's.
  const seat = await scopeFor(token('seat1'));
  await raw.agentSeat.update({ where: { id: 's1' }, data: { projectId: 'p2' } });
  try {
    assert.deepEqual([...await seat.recheck(ranked)].sort(), ['activity:a2', 'comment:c2', 'exitNote:run2', 'issue:i2', 'note:n2']);
  } finally {
    await raw.agentSeat.update({ where: { id: 's1' }, data: { projectId: 'p1' } });
  }
  // A seat retired, or a member removed, after ranking sees nothing at display.
  const retiring = await scopeFor(token('seat1'));
  await raw.agentSeat.update({ where: { id: 's1' }, data: { retiredAt: new Date() } });
  try {
    await assert.rejects(retiring.recheck(ranked), { status: 403, code: 'seat_retired' });
  } finally {
    await raw.agentSeat.update({ where: { id: 's1' }, data: { retiredAt: null } });
  }
  const leaving = await scopeFor(token('leaver'));
  assert.equal((await leaving.recheck(ranked)).size, ranked.length);
  await raw.workspaceMember.updateMany({ where: { userId: 'leaver' }, data: { status: false } });
  await assert.rejects(leaving.recheck(ranked), { status: 403, code: 'workspace_access_denied' });
  await assert.rejects(scopeFor(token('leaver')), { status: 403, code: 'workspace_access_denied' });
});

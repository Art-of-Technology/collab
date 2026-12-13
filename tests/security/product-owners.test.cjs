const { before, after } = require('node:test');
const { assert, test, load } = require('./helpers.cjs');
const { seatsDatabase } = require('../agents/seats-db.cjs');

let db;
before(async () => {
  db = await seatsDatabase();
  const { prisma } = db;
  const members = ['admin', 'a', 'b', 'seat', 'service', 'inactive', 'foreign'];
  await prisma.user.createMany({ data: ['owner', ...members].map(id => ({
    id, name: id, email: id === 'service' ? null : `${id}@example.test`,
  })) });
  await prisma.workspace.createMany({ data: [
    { id: 'w', name: 'Work', slug: 'work', ownerId: 'owner' },
    { id: 'x', name: 'Other', slug: 'other', ownerId: 'foreign' },
  ] });
  await prisma.workspaceMember.createMany({ data: members.map(userId => ({
    userId, workspaceId: userId === 'foreign' ? 'x' : 'w', status: userId !== 'inactive',
    role: ['admin', 'inactive'].includes(userId) ? 'ADMIN' : 'MEMBER',
  })) });
  await prisma.project.createMany({ data: ['p', 'q', 'other'].map(id => ({
    id, workspaceId: id === 'other' ? 'x' : 'w', slug: id, name: id, issuePrefix: id,
  })) });
  await prisma.agentSeat.create({ data: { workspaceId: 'w', userId: 'seat', name: 'Seat', role: 'developer' } });
});
after(() => db?.stop());

function api(actor, projectSlug = 'p', workspaceId = 'w') {
  const { prisma } = db;
  const owners = load('src/lib/product-owners.ts', { '@prisma/client': require('@prisma/client') });
  const route = load('src/app/api/workspaces/[workspaceId]/projects/[projectSlug]/product-owners/route.ts', {
    'next/server': { NextResponse: Response }, zod: require('zod'),
    '@/lib/request-session': { getServerSession: async () => actor && ({ user: { id: actor } }) },
    '@/lib/auth-options': {}, '@/lib/prisma': { prisma }, '@/lib/product-owners': owners,
    '@/lib/slug-resolvers': { resolveWorkspaceSlug: async id => id },
    '@/lib/agent-stop-boundary': load('src/lib/agent-stop-boundary.ts', { '@/constants/project-statuses': {} }),
    '@/lib/workspace-authority': load('src/lib/workspace-authority.ts', { './prisma': { prisma } }),
  });
  const context = { params: Promise.resolve({ workspaceId, projectSlug }) };
  return {
    get: () => route.GET({}, context),
    save: userIds => route.PATCH({ json: async () => ({ userIds }) }, context),
    lookup: ids => owners.productOwnersOf(prisma, ids),
  };
}

test('only authorized administrators change owners', async () => {
  const admin = api('admin');
  assert.equal((await admin.save(['a', 'b'])).status, 200);
  for (const [caller, status] of [
    [api(null), 401], [api('a'), 403], [api('inactive'), 403], [api('foreign'), 403],
    [api('admin', 'other'), 404], [api('foreign', 'p', 'x'), 404],
  ]) {
    assert.equal((await caller.get()).status, status);
    assert.equal((await caller.save([])).status, status);
  }
  assert.deepEqual((await (await admin.get()).json()).userIds.sort(), ['a', 'b']);
  assert.equal(await db.prisma.projectProductOwner.count({ where: { addedById: 'admin' } }), 2);
  assert.equal((await api('owner').save([])).status, 200);
  assert.deepEqual((await (await admin.get()).json()).userIds, []);
});

test('only active people qualify', async () => {
  const admin = api('admin', 'q');
  assert.equal((await admin.save(['a', 'a'])).status, 200);
  for (const id of ['seat', 'service', 'inactive', 'foreign', 'missing']) {
    assert.equal((await admin.save(['b', id])).status, 400);
  }
  const rows = db.prisma.projectProductOwner;
  assert.equal(await rows.count({ where: { projectId: 'q' } }), 1);
  // Stale assignments, including a person active only in another workspace.
  await rows.createMany({ data: ['seat', 'inactive', 'foreign'].map(userId => ({ projectId: 'q', userId, addedById: 'owner' })) });
  await rows.create({ data: { projectId: 'other', userId: 'foreign', addedById: 'foreign' } });
  const state = await (await admin.get()).json();
  assert.deepEqual(state.userIds, ['a']);
  assert.deepEqual(state.people.map(person => person.id).sort(), ['a', 'admin', 'b']);
  const byProject = await admin.lookup(['q', 'other', 'q']);
  assert.deepEqual([...byProject.get('q')], ['a']);
  assert.deepEqual([...byProject.get('other')], ['foreign']);
  assert.equal((await admin.lookup(['q'])).has('other'), false);
  assert.equal((await admin.save([])).status, 200);
  assert.equal(await rows.count({ where: { projectId: 'q' } }), 0);
  assert.equal(await rows.count({ where: { projectId: 'other' } }), 1);
});

test('service accounts are absent from candidates and previously saved owners', async () => {
  const admin = api('admin');
  await db.prisma.projectProductOwner.create({ data: { projectId: 'p', userId: 'service', addedById: 'owner' } });
  const state = await (await admin.get()).json();
  const owners = await admin.lookup(['p']);
  assert.deepEqual({
    listed: state.people.some(person => person.id === 'service'),
    selected: state.userIds, lookup: [...owners.get('p')],
  }, { listed: false, selected: [], lookup: [] });
});

test('matching display names have distinct labels regardless of case', async () => {
  await db.prisma.workspaceMember.updateMany({ where: { userId: { in: ['a', 'b'] } }, data: { displayName: 'Sam' } });
  const labels = async () => {
    const { people } = await (await api('admin').get()).json();
    return Object.fromEntries(people.filter(({ id }) => ['a', 'b'].includes(id)).map(({ id, name }) => [id, name]));
  };
  assert.deepEqual(await labels(), { a: 'Sam (a@example.test)', b: 'Sam (b@example.test)' });
  await db.prisma.workspaceMember.updateMany({ where: { userId: 'b' }, data: { displayName: 'sam' } });
  assert.deepEqual(await labels(), { a: 'Sam (a@example.test)', b: 'sam (b@example.test)' });
});

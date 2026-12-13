const { assert, test, load, matches } = require('./helpers.cjs');

const confirmation = { recipientId: 'bob', workspaceName: 'Acme' };

function fixture() {
  const members = [
    ['bob', 'Custom'], ['alice', 'OWNER'], ['admin', 'admin'], ['owner', 'Owner'],
    ['seat', 'OWNER'], ['inactive', 'OWNER'], ['foreign', 'ADMIN'], ['unavailable', 'MEMBER'],
  ].map(([userId, role]) => ({
    userId, role, workspaceId: userId === 'foreign' ? 'beta' : 'w', status: userId !== 'inactive',
    user: {
      id: userId, name: userId === 'owner' ? null : userId.toUpperCase(),
      email: userId === 'unavailable' ? null : userId + '@example.test',
      agentSeat: userId === 'seat' ? { id: 's' } : null,
    },
  }));
  const transfers = [
    { workspaceId: 'w', previousOwnerId: 'gone', newOwnerId: 'owner', createdAt: new Date(1000) },
    { workspaceId: 'beta', previousOwnerId: 'other', newOwnerId: 'foreign', createdAt: new Date(2000) },
    { workspaceId: 'w', previousOwnerId: 'owner', newOwnerId: 'alice', createdAt: new Date(3000) },
  ];
  const state = { calls: [], result: 'transferred', reads: [] };
  const prisma = {
    $transaction: run => run(prisma),
    workspace: { findUnique: ({ where }) => where.id === 'w' ? { ownerId: 'alice' } : null },
    user: {
      findUnique: ({ where, select }) => ({
        role: where.id === 'root' ? 'SYSTEM_ADMIN' : 'USER',
        workspaceMemberships: members.filter(m => m.userId === where.id && matches(m, select.workspaceMemberships.where)),
      }),
      findMany: ({ where }) => members.map(m => m.user).filter(user => matches(user, where)),
    },
    workspaceMember: { findMany: ({ where }) => {
      state.reads.push('members');
      return members.filter(m => matches(m, where));
    } },
    workspaceTransfer: { findMany: ({ where, orderBy }) => {
      state.reads.push('history');
      const rows = transfers.filter(t => matches(t, where));
      return orderBy?.createdAt === 'desc' ? rows.sort((a, b) => b.createdAt - a.createdAt) : rows;
    } },
  };
  const route = load('src/app/api/workspaces/[workspaceId]/members/transfer/route.ts', {
    'next/server': { NextResponse: Response },
    '@/lib/prisma': { prisma },
    '@/lib/session': { getCurrentUser: async () => state.id && { id: state.id } },
    '@/lib/slug-resolvers': { resolveWorkspaceSlug: async slug => slug === 'acme' ? 'w' : null },
    '@/lib/workspace-authority': load('src/lib/workspace-authority.ts', { './prisma': { prisma } }),
    '@/lib/workspace-transfer': { transferWorkspace: async args => {
      state.calls.push({ ...args });
      return state.result;
    } },
  });
  state.call = async (method, id, body = confirmation, headers = {}) => {
    state.id = id;
    const request = new Request('https://example.test/api/workspaces/acme/members/transfer', {
      method, headers, body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    });
    const response = await route[method](request, { params: Promise.resolve({ workspaceId: 'acme' }) });
    assert.match(response.headers.get('cache-control') || '', /no-store/);
    return { status: response.status, body: await response.json() };
  };
  return state;
}

test('session identifies the sender', async () => {
  const f = fixture();
  assert.deepEqual(await f.call('POST', 'alice', { ...confirmation, actorId: 'root', workspaceId: 'beta' }),
    { status: 200, body: { transferred: true } });
  assert.deepEqual(f.calls, [{ actorId: 'alice', workspaceId: 'w', ...confirmation }]);
});

test('token alone cannot transfer', async () => {
  const f = fixture();
  for (const method of ['POST', 'GET']) {
    for (const headers of [{}, { authorization: 'Bearer app-token' }]) {
      const { status, body } = await f.call(method, null, confirmation, headers);
      assert.equal(status, 401);
      assert.deepEqual(Object.keys(body), ['error']);
    }
  }
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.reads, []);
});

test('no override for transfer', async () => {
  const f = fixture();
  for (const id of ['owner', 'admin', 'bob', 'root', 'inactive', 'foreign']) {
    assert.equal((await f.call('POST', id)).status, 403);
  }
  assert.deepEqual(f.calls, []);
});

test('missing fields are invalid', async () => {
  const f = fixture();
  for (const body of ['{', null, [], {}, ...['recipientId', 'workspaceName'].flatMap(key =>
    [undefined, null, 1, {}, [], '', '  '].map(value => ({ ...confirmation, [key]: value })))]) {
    assert.equal((await f.call('POST', 'alice', body)).status, 400);
  }
  assert.deepEqual(f.calls, []);
});

test('conflicts require refresh', async () => {
  const f = fixture();
  for (const [result, expected] of [['conflict', 409], ['invalid', 400], ['forbidden', 403]]) {
    f.result = result;
    const { status, body } = await f.call('POST', 'alice', { ...confirmation, workspaceName: 'Acme ' });
    assert.equal(status, expected);
    assert.equal(body.transferred, undefined);
    assert.equal(f.calls.at(-1).workspaceName, 'Acme ');
  }
  assert.equal(f.calls.length, 3);
});

test('only Owners read scoped history', async () => {
  const f = fixture();
  for (const id of ['admin', 'bob', 'root', 'inactive', 'foreign']) {
    assert.equal((await f.call('GET', id)).status, 403);
  }
  assert.deepEqual(f.reads, []);
  for (const id of ['alice', 'owner']) {
    const { status, body } = await f.call('GET', id);
    assert.equal(status, 200);
    assert.deepEqual(body.history, [
      { previousOwnerId: 'owner', newOwnerId: 'alice', previousName: 'owner', newName: 'ALICE', createdAt: new Date(3000).toISOString() },
      { previousOwnerId: 'gone', newOwnerId: 'owner', previousName: 'gone', newName: 'owner', createdAt: new Date(1000).toISOString() },
    ]);
  }
});

test('only primary receives eligible people', async () => {
  const f = fixture();
  assert.deepEqual((await f.call('GET', 'owner')).body.candidates, []);
  assert.deepEqual(f.reads, ['history']);
  assert.deepEqual((await f.call('GET', 'alice')).body.candidates, [
    { userId: 'owner', name: 'owner', level: 'OWNER' },
    { userId: 'admin', name: 'ADMIN', level: 'ADMIN' },
    { userId: 'bob', name: 'BOB', level: 'STANDARD' },
  ]);
});

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { seatsDatabase } = require('../agents/seats-db.cjs');
const { load } = require('../security/helpers.cjs');

test('workspace transfers against PostgreSQL', async t => {
  const { prisma, stop, psql } = await seatsDatabase();
  t.after(stop);
  const workspaceId = 'acme';
  const authority = load('src/lib/workspace-authority.ts', { './prisma': { prisma } });
  const membership = load('src/lib/workspace-membership.ts', {
    '@/lib/prisma': { prisma }, '@/lib/workspace-authority': authority,
  });
  const roles = {
    bob: 'MEMBER', carol: 'OWNER', dan: 'owner', off: 'OWNER', erin: 'ADMIN',
    seat: 'MEMBER', retired: 'MEMBER', service: 'MEMBER',
  };
  await prisma.user.createMany({ data: ['alice', 'root', 'foreign', ...Object.keys(roles)].map(id => ({
    id, name: id, email: id === 'service' ? null : id + '@example.test',
    role: id === 'root' ? 'SYSTEM_ADMIN' : 'DEVELOPER',
  })) });
  await prisma.workspace.createMany({ data: [
    { id: workspaceId, name: 'Acme', slug: workspaceId, ownerId: 'alice' },
    { id: 'other', name: 'Other', slug: 'other', ownerId: 'foreign' },
  ] });
  await prisma.workspaceMember.create({ data: { userId: 'foreign', workspaceId: 'other', role: 'OWNER' } });
  await prisma.agentSeat.createMany({ data: ['seat', 'retired'].map(userId => ({
    workspaceId, userId, name: userId, role: 'developer', ownerId: 'alice', retiredAt: userId === 'seat' ? null : new Date(),
  })) });
  await prisma.agentRunner.create({ data: { workspaceId, ownerId: 'alice', name: 'runner', credentialHash: 'fixture' } });

  async function reset(bob = 'MEMBER') {
    await prisma.notification.deleteMany();
    await prisma.workspaceTransfer.deleteMany();
    await prisma.workspace.update({ where: { id: workspaceId }, data: { ownerId: 'alice', name: 'Acme' } });
    await prisma.workspaceMember.deleteMany({ where: { workspaceId } });
    await prisma.workspaceMember.createMany({ data: Object.entries({ ...roles, bob }).map(([userId, role]) => ({
      workspaceId, userId, role, status: userId !== 'off', displayName: userId + ' profile', team: 'blue',
    })) });
    const { transferWorkspace } = load('src/lib/workspace-transfer.ts', {
      '@/lib/workspace-membership': membership, '@/lib/workspace-authority': authority,
      '@/lib/notification-workspace-transfer': load('src/lib/notification-workspace-transfer.ts'),
    });
    return (overrides = {}) => transferWorkspace({ workspaceId, actorId: 'alice', recipientId: 'bob', workspaceName: 'Acme', ...overrides });
  }

  const members = () => prisma.workspaceMember.findMany({ orderBy: { id: 'asc' } });
  const snapshot = () => Promise.all([
    prisma.workspace.findMany({ orderBy: { id: 'asc' } }), members(),
    prisma.workspaceTransfer.findMany(), prisma.notification.findMany(),
  ]);

  await t.test('active person becomes sole primary', async () => {
    for (const role of ['MEMBER', 'custom', 'ADMIN', 'OWNER']) {
      const transfer = await reset(role);
      const unaffected = () => Promise.all([
        prisma.agentSeat.findMany({ orderBy: { id: 'asc' } }), prisma.agentRunner.findMany(),
        prisma.user.findMany({ orderBy: { id: 'asc' } }),
        prisma.workspaceMember.findMany({ where: { userId: { notIn: ['alice', 'bob'] } }, orderBy: { id: 'asc' } }),
      ]);
      const before = await unaffected();
      assert.equal(await transfer(), 'transferred');
      assert.deepEqual(await unaffected(), before);
      for (const id of ['alice', 'bob']) {
        const actor = await authority.getWorkspaceAuthority(id, workspaceId);
        assert.equal(actor.role, 'OWNER');
        for (const action of ['workspace.transfer', 'workspace.delete', 'owners.manage']) {
          assert.equal(authority.may(actor, action), id === 'bob');
        }
      }
      const bob = (await members()).find(row => row.userId === 'bob');
      assert.equal(bob.displayName, 'bob profile');
      assert.equal(bob.team, 'blue');
    }
  });

  await t.test('history and notices commit once', async () => {
    const transfer = await reset('OWNER');
    await prisma.workspaceMember.create({ data: { workspaceId, userId: 'alice', status: false, team: 'red' } });
    assert.equal(await transfer(), 'transferred');
    const alice = (await members()).find(row => row.userId === 'alice');
    assert.deepEqual([alice.status, alice.role, alice.team], [true, 'OWNER', 'red']);
    const history = await prisma.workspaceTransfer.findMany();
    assert.equal(history.length, 1);
    const [row] = history;
    assert.deepEqual([row.workspaceId, row.previousOwnerId, row.newOwnerId], [workspaceId, 'alice', 'bob']);
    assert.ok(Number.isFinite(row.createdAt.getTime()));
    const notices = await prisma.notification.findMany({ orderBy: { userId: 'asc' } });
    assert.deepEqual(notices.map(n => n.userId), ['alice', 'bob', 'carol', 'dan']);
    for (const n of notices) {
      assert.equal(n.type, 'WORKSPACE_TRANSFER');
      assert.equal(n.senderId, 'alice');
      assert.equal(n.content, 'alice made ' + (n.userId === 'bob' ? 'you' : 'bob') + ' the primary owner of Acme');
    }
  });

  await t.test('stale actor or renamed workspace changes nothing', async () => {
    const transfer = await reset();
    const before = await snapshot();
    for (const actorId of ['carol', 'root', 'erin']) assert.equal(await transfer({ actorId }), 'forbidden');
    assert.equal(await transfer({ workspaceName: 'acme' }), 'conflict');
    assert.deepEqual(await snapshot(), before);
    await prisma.workspace.update({ where: { id: workspaceId }, data: { name: 'New' } });
    const renamed = await snapshot();
    assert.equal(await transfer(), 'conflict');
    assert.deepEqual(await snapshot(), renamed);
    await prisma.workspace.update({ where: { id: workspaceId }, data: { ownerId: 'carol' } });
    const lost = await snapshot();
    assert.equal(await transfer({ workspaceName: 'New' }), 'forbidden');
    assert.deepEqual(await snapshot(), lost);
  });

  await t.test('invalid targets never receive ownership', async () => {
    const transfer = await reset();
    await prisma.workspaceMember.create({ data: { workspaceId, userId: 'alice', role: 'OWNER' } });
    const before = await snapshot();
    for (const recipientId of ['alice', 'missing', 'off', 'foreign', 'seat', 'retired', 'service']) {
      assert.equal(await transfer({ recipientId }), 'invalid', recipientId);
      assert.deepEqual(await snapshot(), before);
    }
  });

  await t.test('two confirmations have one winner', async () => {
    const transfer = await reset();
    const results = await Promise.all([transfer(), transfer({ recipientId: 'erin' })]);
    assert.equal(results.filter(r => r === 'transferred').length, 1);
    assert.ok(results.every(r => ['transferred', 'conflict', 'forbidden'].includes(r)));
    assert.equal(await transfer(), 'forbidden');
    const winner = results[0] === 'transferred' ? 'bob' : 'erin';
    assert.equal((await prisma.workspace.findUnique({ where: { id: workspaceId } })).ownerId, winner);
    assert.deepEqual((await prisma.workspaceTransfer.findMany()).map(row => row.newOwnerId), [winner]);
    assert.deepEqual((await prisma.notification.findMany()).map(n => n.userId).sort(), ['alice', 'carol', 'dan', winner].sort());
  });

  await t.test('deactivation and transfer serialize', async () => {
    for (const transferFirst of [true, false]) {
      const transfer = await reset('OWNER');
      const deactivate = () => membership.setWorkspaceMembership({ workspaceId, actorId: 'alice', userId: 'bob', active: false });
      // Queue both operations behind Bob's row in a known order before releasing it.
      const pending = [];
      await prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM "WorkspaceMember" WHERE "userId" = 'bob' FOR UPDATE`;
        for (const run of transferFirst ? [transfer, deactivate] : [deactivate, transfer]) {
          pending.push(run().catch(error => error));
          const deadline = Date.now() + 3000;
          while ((await tx.$queryRaw`SELECT DISTINCT pid FROM pg_locks WHERE NOT granted`).length < pending.length) {
            assert.ok(Date.now() < deadline, 'both writes should wait on the membership');
            await new Promise(resolve => setTimeout(resolve, 10));
          }
        }
      });
      assert.deepEqual(await Promise.all(pending), transferFirst ? ['transferred', 'owner'] : ['changed', 'invalid']);
      assert.equal((await members()).find(row => row.userId === 'bob').status, transferFirst);
      assert.equal((await prisma.workspace.findUnique({ where: { id: workspaceId } })).ownerId, transferFirst ? 'bob' : 'alice');
      assert.equal(await prisma.workspaceTransfer.count(), transferFirst ? 1 : 0);
      assert.equal(await prisma.notification.count(), transferFirst ? 4 : 0);
    }
  });

  await t.test('a pending handoff can finish reading membership without a deadlock', async () => {
    const transfer = await reset();
    const before = await snapshot();
    // Match lockTransferAccessRoots: workspace first, then the participant's membership.
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id = ${workspaceId} FOR SHARE`;
      const pending = transfer().catch(error => error);
      const deadline = Date.now() + 3000;
      while (!(await tx.$queryRaw`SELECT pid FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`).length) {
        assert.ok(Date.now() < deadline, 'transfer should reach the conditional owner update');
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      await tx.$queryRaw`SELECT id FROM "WorkspaceMember" WHERE "workspaceId" = ${workspaceId} AND "userId" = 'bob' FOR SHARE`;
      assert.equal(await pending, 'conflict');
    });
    assert.deepEqual(await snapshot(), before);
  });

  await t.test('notice failure rolls back the handover', async () => {
    const transfer = await reset('ADMIN');
    const before = await snapshot();
    psql(`ALTER TABLE "Notification" ADD CONSTRAINT reject_transfer CHECK (type <> 'WORKSPACE_TRANSFER')`);
    await assert.rejects(transfer(), /reject_transfer/);
    assert.deepEqual(await snapshot(), before);
  });
});

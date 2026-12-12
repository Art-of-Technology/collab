const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { seatsDatabase } = require('./seats-db.cjs');

// Status names as projects have them, and the group each must get. `shipped` is final by its flag, not its name.
const groups = {
  canceled: 'done', waiting_for_deploy: 'done', shipped: 'done', testing_done: 'done',
  code_review: 'in_review', qa_testing: 'in_review', PR: 'in_review',
  blocked: 'blocked', in_progress: 'in_progress',
  prioritized: 'todo', stories: 'todo', sprint: 'todo',
};

let db;
after(() => db?.stop());

test('the seats migration over a database that already has rows', async t => {
  db = await seatsDatabase(async prisma => {
    await prisma.user.createMany({ data: ['owner', 'a', 'b', 'c', 'd'].map(id => ({ id, name: id })) });
    await prisma.workspace.create({ data: { id: 'w', name: 'Work', slug: 'work', ownerId: 'owner' } });
    await prisma.project.createMany({ data: ['p', 'q'].map(id => ({ id, workspaceId: 'w', name: id, slug: id, issuePrefix: id })) });
    await prisma.projectStatus.createMany({ data: Object.keys(groups).map(name => ({ projectId: 'p', name, displayName: name, isFinal: name === 'shipped' })) });
    await prisma.issue.createMany({ data: ['1', '2'].map(n => ({ id: `i${n}`, workspaceId: 'w', projectId: 'p', title: 'old', issueKey: `p-${n}` })) });
  });
  const { prisma } = db;
  const seat = (userId, role, extra = {}) => prisma.agentSeat.create({ data: { workspaceId: 'w', projectId: 'p', role, userId, name: userId, ...extra } });
  const run = (issueId, extra = {}) => prisma.agentRun.create({ data: { workspaceId: 'w', issueId, userId: 'owner', runner: 'test', generation: 'g', ...extra } });

  await t.test('every existing status gets its group from its name', async () => {
    const statuses = await prisma.projectStatus.findMany({ where: { projectId: 'p' } });
    assert.deepEqual(Object.fromEntries(statuses.map(status => [status.name, status.category])), groups);
  });

  await t.test('existing projects stay on handoffs and existing issues are not requests', async () => {
    const project = await prisma.project.findUniqueOrThrow({ where: { id: 'p' } });
    assert.equal(project.agentMode, 'handoffs'); assert.equal(project.agentSwitchedAt, null);
    assert.equal((await prisma.issue.findUniqueOrThrow({ where: { id: 'i1' } })).agentRequestRole, null);
  });

  await t.test('an issue has one open run; a run that ended makes room for the next', async () => {
    const first = await run('i1');
    assert.equal(first.state, 'running'); assert.equal(first.leaseUntil, null);
    await assert.rejects(run('i1'), { code: 'P2002' });
    await run('i2');
    await prisma.agentRun.update({ where: { id: first.id }, data: { endedAt: new Date() } });
    await run('i1');
  });

  await t.test('a project has one active release seat; a retired one does not count', async () => {
    const release = await seat('a', 'release');
    await assert.rejects(seat('b', 'release'), { code: 'P2002' });
    await prisma.agentSeat.create({ data: { workspaceId: 'w', projectId: 'q', role: 'release', userId: 'b', name: 'b' } });
    await prisma.agentSeat.update({ where: { id: release.id }, data: { retiredAt: new Date() } });
    await seat('c', 'release');
    await assert.rejects(seat('c', 'developer'), { code: 'P2002' }, 'one account is one seat');
  });

  await t.test('a project has one default seat per role; other seats of the role are allowed', async () => {
    await prisma.agentSeat.deleteMany();
    await seat('a', 'developer', { isDefault: true });
    await seat('b', 'developer');
    await assert.rejects(seat('c', 'developer', { isDefault: true }), { code: 'P2002' });
    await seat('c', 'reviewer', { isDefault: true });
    await prisma.agentSeat.updateMany({ where: { userId: 'a' }, data: { retiredAt: new Date() } });
    await seat('d', 'developer', { isDefault: true });
  });
});

test('company runners', async t => {
  const run = (issueId, state, seatId = 'seat') => ({
    workspaceId: 'w', issueId, userId: 'owner', runner: 'legacy', generation: 'g', state, seatId,
  });
  const { prisma, stop } = await seatsDatabase(async client => {
    await client.user.create({ data: { id: 'owner', name: 'Owner' } });
    await client.workspace.create({ data: { id: 'w', name: 'Work', slug: 'work', ownerId: 'owner' } });
    await client.project.create({ data: { id: 'p', workspaceId: 'w', name: 'Project', slug: 'p', issuePrefix: 'P' } });
    await client.issue.createMany({ data: [1, 2, 3, 4, 5].map(n => ({
      id: 'i' + n, workspaceId: 'w', projectId: 'p', title: 'Old', issueKey: 'P-' + n,
    })) });
  }, psql => psql(`
    INSERT INTO "AgentSeat" ("id", "workspaceId", "projectId", "userId", "role", "name", "room", "updatedAt")
      VALUES ('seat', 'w', 'p', 'owner', 'developer', 'Dev', 42, now());
    INSERT INTO "AgentRunner" ("id", "name", "credentialHash", "workspaceId", "ownerId", "updatedAt")
      VALUES ('personal', 'Personal', 'a', 'w', 'owner', now()), ('pending', 'Pending', 'b', NULL, NULL, now());
    INSERT INTO "AgentRun" ("id", "workspaceId", "issueId", "userId", "runner", "generation", "seatId")
      VALUES ('old', 'w', 'i1', 'owner', 'legacy', 'g', 'seat');
  `));
  t.after(stop);

  await t.test('the company runner migration over a database that already has rows', async () => {
    assert.deepEqual((await prisma.agentRunner.findMany()).map(row => row.kind), ['person', 'person']);
    const old = await prisma.agentRun.findFirstOrThrow();
    assert.deepEqual([old.runner, old.runnerId, old.account], ['legacy', null, null]);
    assert.equal((await prisma.agentSeat.findFirstOrThrow()).room, 42);

    const company = { name: 'Pool', kind: 'company', workspaceId: 'w', credentialHash: 'c' };
    for (const invalid of [{ kind: 'other' }, { ownerId: 'owner' }, { workspaceId: null }]) {
      await assert.rejects(prisma.agentRunner.create({ data: { ...company, ...invalid } }), /AgentRunner_kind_check/);
    }
    const { id: runnerId } = await prisma.agentRunner.create({ data: company });
    const room = { seatId: 'seat', runnerId, at: new Date(), room: 100 };
    for (const value of [-1, 101]) {
      await assert.rejects(prisma.agentSeatRoom.create({ data: { ...room, room: value } }), /AgentSeatRoom_room_check/);
    }
    await prisma.agentSeatRoom.create({ data: room });
    await assert.rejects(prisma.agentSeatRoom.create({ data: room }), { code: 'P2002' });
    await prisma.agentSeatRoom.create({ data: { ...room, runnerId: 'personal', room: 0 } });
    await prisma.agentRun.update({ where: { id: old.id }, data: { runnerId, account: 'ops' } });
    await prisma.agentRunner.delete({ where: { id: runnerId } });
    assert.deepEqual(await prisma.agentSeatRoom.findMany({ select: { runnerId: true } }), [{ runnerId: 'personal' }]);
    const saved = await prisma.agentRun.findUniqueOrThrow({ where: { id: old.id } });
    assert.deepEqual([saved.runnerId, saved.account], [null, 'ops']);
  });

  await t.test('a second running or waiting run of one seat is refused by the index, and a lost run is not counted', async () => {
    const start = (issueId, state, seatId) => prisma.agentRun.create({ data: run(issueId, state, seatId) });
    await assert.rejects(start('i2', 'running'), { code: 'P2002' });
    await assert.rejects(start('i2', 'waiting'), { code: 'P2002' });
    await prisma.agentRun.updateMany({ where: { issueId: 'i1' }, data: { state: 'lost' } });
    const waiting = await start('i2', 'waiting');
    await assert.rejects(start('i3', 'running'), { code: 'P2002' });
    await prisma.agentRun.update({ where: { id: waiting.id }, data: { endedAt: new Date() } });
    await start('i3', 'running');
    await start('i4', 'running', null);
    await start('i5', 'waiting', null);
  });
});

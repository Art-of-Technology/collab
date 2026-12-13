const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { seatsDatabase } = require('./seats-db.cjs');

let db;
before(async () => {
  db = await seatsDatabase(async prisma => {
    await prisma.user.createMany({ data: ['admin', 'a', 'b', 'seat'].map(id => ({ id, name: id })) });
    await prisma.workspace.create({ data: { id: 'w', name: 'Work', slug: 'work', ownerId: 'admin' } });
    await prisma.project.createMany({ data: ['p', 'q'].map(id => ({ id, workspaceId: 'w', name: id, slug: id, issuePrefix: id })) });
    await prisma.issue.create({ data: { id: 'i', workspaceId: 'w', projectId: 'p', title: 'Old', issueKey: 'p-1' } });
  }, psql => psql(`
    INSERT INTO "AgentRun" ("id", "workspaceId", "issueId", "userId", "runner", "generation", "state", "endedAt")
      VALUES ('old', 'w', 'i', 'seat', 'legacy', 'g', 'finished', now());
  `));
});
after(() => db?.stop());

test('unique owner membership', async () => {
  const owners = db.prisma.projectProductOwner;
  const add = (projectId, userId, addedById = 'admin') => owners.create({ data: { projectId, userId, addedById } });
  await add('p', 'a');
  await add('p', 'b');
  await add('q', 'a');
  await assert.rejects(add('p', 'a', 'b'), { code: 'P2002' });
  assert.equal(await owners.count({ where: { projectId: 'p' } }), 2);
});

test('upgrade preserves runs', async () => {
  const { agentRun, agentWake } = db.prisma;
  const old = await agentRun.findUniqueOrThrow({ where: { id: 'old' } });
  assert.deepEqual([old.runner, old.state, old.reason], ['legacy', 'finished', null]);

  const data = { workspaceId: 'w', issueId: 'i', userId: 'seat', reason: 'stalled' };
  const wake = await agentWake.create({ data });
  assert.equal(wake.runId, null);
  const run = await agentRun.create({ data: { ...data, runner: 'test', generation: 'next' } });
  const claimed = await agentWake.update({
    where: { id: wake.id }, data: { runId: run.id }, include: { run: true },
  });
  assert.equal(claimed.run.id, run.id);
  assert.equal(claimed.run.reason, 'stalled');

  await agentRun.delete({ where: { id: run.id } });
  assert.equal(await agentWake.findUnique({ where: { id: wake.id } }), null);
});

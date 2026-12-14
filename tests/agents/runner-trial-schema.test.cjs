const { test } = require('node:test');
const assert = require('node:assert/strict');
const { seatsDatabase } = require('./seats-db.cjs');

test('company runner trials on an installation with existing runners', async t => {
  const db = await seatsDatabase(async prisma => {
    await prisma.user.create({ data: { id: 'owner', name: 'Owner' } });
    await prisma.workspace.createMany({ data: ['w', 'other'].map(id => ({ id, name: id, slug: id, ownerId: 'owner' })) });
  }, undefined, psql => psql(`
    INSERT INTO "AgentRunner" ("id", "name", "credentialHash", "workspaceId", "ownerId", "kind", "admittedAt", "updatedAt") VALUES
      ('pending', 'Pending', 'pending-example', NULL, NULL, 'person', NULL, now()),
      ('personal', 'Personal', 'personal-example', 'w', 'owner', 'person', now(), now()),
      ('company', 'Company', 'company-example', 'w', NULL, 'company', now(), now());
  `));
  t.after(db.stop);
  const { agentRunner: runners } = db.prisma;
  const fields = { trialSeatId: true, trialUsedAt: true };
  const get = id => runners.findUniqueOrThrow({ where: { id }, select: fields });
  const update = (id, data) => runners.update({ where: { id }, data, select: fields });
  const denied = change => assert.rejects(change, e => /23514|AgentRunner_trial_check/.test(e.message));

  await t.test('an ordinary runner needs no trial fields', async () => {
    assert.deepEqual(await runners.findMany({ orderBy: { id: 'asc' }, select: { id: true, ...fields } }),
      ['company', 'pending', 'personal'].map(id => ({ id, trialSeatId: null, trialUsedAt: null })));
    await update('personal', { state: 'working' });
    await update('company', { lastSeenAt: new Date() });
    await denied(update('personal', { trialSeatId: 'a' }));
    await denied(update('company', { trialSeatId: 'a' }));
    await denied(update('company', { trialUsedAt: new Date() }));
    await denied(update('pending', { trialSeatId: 'a' }));
  });

  await t.test('a trial cannot change scope or lose its first use', async () => {
    await db.prisma.user.create({ data: { id: 'agent', name: 'Test seat' } });
    await db.prisma.project.create({ data: { id: 'p', workspaceId: 'w', name: 'Project', slug: 'p', issuePrefix: 'P' } });
    await db.prisma.agentSeat.create({ data: {
      id: 'a', workspaceId: 'w', projectId: 'p', userId: 'agent', role: 'developer', name: 'Test seat', byRunner: true,
    } });
    await db.prisma.issue.create({ data: { id: 'i', workspaceId: 'w', projectId: 'p', title: 'Test', issueKey: 'P-1' } });
    const admission = { workspaceId: 'w', kind: 'company', admittedAt: new Date() };
    await denied(update('pending', { ...admission, trialSeatId: ' ' }));
    await update('pending', { ...admission, trialSeatId: 'a' });
    await denied(update('pending', { trialSeatId: 'b' }));
    await denied(update('pending', { trialSeatId: null }));
    await denied(update('pending', { workspaceId: 'other' }));
    const used = new Date();
    await db.prisma.agentRun.create({ data: {
      workspaceId: 'w', seatId: 'a', runnerId: 'pending', issueId: 'i', userId: 'agent', runner: 'test', generation: 'g',
    } });
    await update('pending', { trialUsedAt: used });
    await db.prisma.issue.delete({ where: { id: 'i' } });
    assert.equal(await db.prisma.agentRun.count(), 0);
    await db.prisma.agentSeat.delete({ where: { id: 'a' } });
    assert.deepEqual(await get('pending'), { trialSeatId: 'a', trialUsedAt: used });
    await denied(update('pending', { trialUsedAt: null }));
    await denied(update('pending', { trialUsedAt: new Date(used.getTime() + 1000) }));
    await update('pending', { removedAt: new Date() });
    assert.deepEqual(await get('pending'), { trialSeatId: 'a', trialUsedAt: used });
  });
});

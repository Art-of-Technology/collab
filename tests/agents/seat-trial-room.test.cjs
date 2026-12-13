const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('../security/helpers.cjs');
const { seatsDatabase } = require('./seats-db.cjs');

test('a company trial contributes only the capacity it can use', async t => {
  const db = await seatsDatabase(async prisma => {
    await prisma.user.createMany({ data: ['owner', 'a', 'b'].map(id => ({ id, name: id })) });
    await prisma.workspace.create({ data: { id: 'w', name: 'w', slug: 'w', ownerId: 'owner' } });
  });
  t.after(db.stop);
  const { prisma } = db;
  const { runnerRooms, bestRoom } = load('src/lib/agent-seats.ts', {
    '@/lib/prisma': { prisma }, '@/lib/agent-handoffs': {}, '@/lib/agent-tokens': {}, '@/lib/issue-assignee': {},
  }, { Date });
  const now = new Date();
  await prisma.agentSeat.createMany({ data: ['a', 'b'].map(id => ({
    id, name: id, workspaceId: 'w', userId: id, ownerId: 'owner', role: 'developer', byRunner: true,
  })) });
  const admit = (id, extra = {}) => prisma.agentRunner.create({ data: {
    id, name: id, workspaceId: 'w', credentialHash: 'example-' + id, state: 'working', lastSeenAt: now, admittedAt: now, kind: 'company', ...extra,
  } });
  const report = async (runnerId, seatId, room) => {
    await prisma.appToken.create({ data: { runnerId, workspaceId: 'w', userId: seatId, accessToken: 'example-' + runnerId + seatId,
      scopes: [], tokenExpiresAt: new Date(now.getTime() + 60_000) } });
    await prisma.agentSeatRoom.create({ data: { runnerId, seatId, room, at: now, program: 'test' } });
  };
  const capacity = async seatId => bestRoom((await runnerRooms(prisma, [seatId], now)).get(seatId), now);
  await admit('trial', { trialSeatId: 'a' });
  await report('trial', 'a', 80);

  await t.test('a trial only supplies room for its selected seat', async () => {
    assert.equal((await capacity('a')).figure.room, 80);
    // Even a leftover reading with an unexpired token cannot qualify a different seat.
    await report('trial', 'b', 95);
    assert.equal((await capacity('b')).room.kind, 'no_room');
  });

  await t.test('first use takes trial room out of the seat calculation', async () => {
    await prisma.agentRunner.update({ where: { id: 'trial' }, data: { trialUsedAt: now } });
    assert.equal((await capacity('a')).room.kind, 'no_room');
    assert.equal(await prisma.appToken.count({ where: { runnerId: 'trial', isRevoked: false } }), 2);
  });

  await t.test('other runners keep their own figures', async () => {
    await admit('company');
    await report('company', 'a', 40);
    assert.equal((await capacity('a')).figure.room, 40);
    await admit('personal', { kind: 'person', ownerId: 'owner' });
    await report('personal', 'a', 65);
    assert.equal((await capacity('a')).figure.room, 65);
  });
});

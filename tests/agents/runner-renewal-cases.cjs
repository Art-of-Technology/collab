const assert = require('node:assert/strict');

module.exports = async function runnerRenewalCases(t, {
  prisma, seats, runners, ada, ben, company, personalBox, ordinaryRenewal, trialAtCheckout, me, authenticateToken,
  loadRunners, loadTokens, timedMiddleware, renewalClock, afterRead,
}) {
  for (const kind of ['personal', 'company', 'trial']) await t.test(`${kind} runner: the first-use write rolls back`, async t => {
    const trial = kind === 'trial';
    const { tokenId, token } = trial ? await trialAtCheckout(t) : (await ordinaryRenewal(t, kind)).held;
    const transact = prisma.$transaction;
    let interrupted = false;
    prisma.$transaction = (work, ...options) => transact.call(prisma, tx =>
      afterRead(tx.appToken, 'updateMany', () => {
        interrupted = true;
        throw new Error('first-use write failed');
      }, () => work(tx)), ...options);
    let result;
    try { result = await authenticateToken(timedMiddleware(Date.now), token); } finally { prisma.$transaction = transact; }
    assert.equal(interrupted, true);
    assert.equal(result.success, !trial);
    const row = await prisma.appToken.findUniqueOrThrow({ where: { id: tokenId } });
    assert.equal(row.updatedAt > row.createdAt, !trial);
    assert.equal(await me(token), 200);
  });

  await t.test('a company report stores room only for seats that can connect', async t => {
    const pool = await company('partial report');
    t.after(() => runners.runnerGoodbye(pool.credential));
    const status = active => prisma.workspaceMember.update({ where: { userId_workspaceId: { workspaceId: 'lv', userId: ada.userId } },
      data: { status: active } });
    await status(false);
    try {
      const rooms = [ada, ben].map(row => ({ seat: row.id, room: 80, program: 'pool' }));
      const reply = await runners.fetchSeats(pool.credential, [], { state: 'working', rooms });
      assert.equal(reply.seats.find(row => row.id === ada.id).problem, 'paused');
      assert.deepEqual(Array.from(reply.refused ?? []), [ada.id]);
      assert.deepEqual(await prisma.agentSeatRoom.findMany({ where: { runnerId: pool.id }, select: { seatId: true } }), [{ seatId: ben.id }]);
    } finally { await status(true); }
  });

  await t.test('a personal poll reads retirement history only for its selected seats', async t => {
    const box = await personalBox();
    t.after(() => runners.runnerGoodbye(box.credential));
    const { seats: [held] } = await runners.fetchSeats(box.credential, []);
    const ids = Array.from({ length: 1000 }, (_, i) => 'retired-elsewhere-' + i);
    await prisma.appAuditLog.createMany({ data: ids.map(id => ({
      id, workspaceId: 'lv', action: 'agent_seat.retired', details: { seatId: id },
    })) });
    t.after(() => prisma.appAuditLog.deleteMany({ where: { id: { in: ids } } }));
    const unrelated = new Set(ids);
    const client = prisma.$extends({ query: { async $allOperations({ args, query }) {
      const rows = await query(args);
      if (Array.isArray(rows)) assert.ok(!rows.some(row => unrelated.has(row.id)));
      return rows;
    } } });
    const reply = await loadRunners(Date, undefined, client).fetchSeats(box.credential, [held.tokenId]);
    assert.equal(reply.seats.find(row => row.id === held.id).tokenId, held.tokenId);
  });

  for (const kind of ['personal', 'company']) {
    await t.test(`${kind} runner: a withdrawn replacement cannot restore expired room on a slower clock`, async t => {
      const { box, have, deadline, runnerId } = await ordinaryRenewal(t, kind);
      const at = new Date(deadline - 1);
      await prisma.agentRunner.update({ where: { id: runnerId }, data: { state: 'working', lastSeenAt: at,
        rooms: { create: { seatId: ada.id, room: 60, program: 'x', at } } } });
      const reader = loadRunners(renewalClock(at.getTime()));
      const pool = async () => {
        const sources = await seats.runnerRooms(prisma, [ada.id], at);
        const rows = sources.get(ada.id);
        const source = rows.find(row => row.id === runnerId);
        const holder = runners.seatRunnerHolders(sources, at).get(ada.id).find(row => row.runnerId === runnerId);
        const state = (await reader.fetchedBy(prisma, [ada.userId])).get(ada.userId).state;
        const room = seats.bestRoom(rows, at).room;
        return [state, holder.tokenState, source.tokens, source.usable, room.kind, room.room];
      };
      const available = ['held', 'held', 1, 1, 'room', 60];
      assert.deepEqual(await pool(), available);
      const interrupted = new Error('state report interrupted');
      const transact = prisma.$transaction;
      prisma.$transaction = (operation, ...options) => transact.call(prisma, tx =>
        afterRead(tx.agentRunner, 'update', () => { throw interrupted; }, () => operation(tx)), ...options);
      try {
        for (const now of [deadline - 1, deadline + 1]) {
          const clock = renewalClock(now);
          const service = loadRunners(clock, loadTokens(clock));
          await assert.rejects(service.fetchSeats(box.credential, have, { state: 'working' }), error => error === interrupted);
          assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId, userId: ada.userId, createdAt: new Date(now) },
            select: { isRevoked: true } }), [{ isRevoked: true }]);
          if (now < deadline) assert.deepEqual(await pool(), available);
        }
      } finally { prisma.$transaction = transact; }
      assert.deepEqual(await pool(), ['expired', 'expired', 1, 0, 'no_room', undefined]);
    });
  }
};

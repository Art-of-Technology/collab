const assert = require('node:assert/strict');

module.exports = async function runnerRenewalCases(t, {
  prisma, seats, runners, ada, ben, company, personalBox, ordinaryRenewal, trialAtCheckout, me, authenticateToken,
  loadRunners, timedMiddleware, afterRead, startTimeout, tokens, setTrialOwnerActive,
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

  for (const kind of ['personal', 'company']) await t.test(`${kind} first use respects a disabled seat owner after rollback`, async t => {
    const { held } = await ordinaryRenewal(t, kind);
    const transact = prisma.$transaction;
    let rolledBack = false;
    prisma.$transaction = (work, ...options) => transact.call(prisma, tx =>
      afterRead(tx.appToken, 'updateMany', () => {
        rolledBack = true;
        throw new Error('first-use write failed');
      }, () => work(tx)), ...options).catch(async error => {
        if (rolledBack) await setTrialOwnerActive(false);
        throw error;
      });
    try {
      const outcome = await authenticateToken(timedMiddleware(Date.now), held.token);
      assert.equal(rolledBack, true);
      assert.equal(outcome.success, false);
      const row = await prisma.appToken.findUniqueOrThrow({ where: { id: held.tokenId } });
      assert.deepEqual(row.updatedAt, row.createdAt);
    } finally {
      prisma.$transaction = transact;
      await setTrialOwnerActive(true);
    }
  });

  const status = active => prisma.workspaceMember.update({ where: { userId_workspaceId: { workspaceId: 'lv', userId: ada.userId } },
    data: { status: active } });
  for (const kind of ['personal', 'company']) await t.test(`${kind} first use requires an active seat account throughout fallback`, async t => {
    const { held, renew } = await ordinaryRenewal(t, kind);
    const connection = kind === 'personal' ? held : await renew();
    const authenticate = () => authenticateToken(timedMiddleware(Date.now), connection.token);
    try {
      const result = kind === 'personal' ? await startTimeout(authenticate, () => status(false))
        : await startTimeout(() => afterRead(prisma.appToken, 'findUnique', () => status(false), authenticate));
      assert.equal(result.error?.code, 'invalid_token');
      const row = await prisma.appToken.findUniqueOrThrow({ where: { id: connection.tokenId } });
      assert.deepEqual(row.updatedAt, row.createdAt);
    } finally { await status(true); }
  });

  for (const kind of ['personal', 'company']) await t.test(`${kind} report refuses a seat after both token files are lost`, async t => {
    const { box, have, runnerId } = await ordinaryRenewal(t, kind);
    const figure = { seat: ada.id, room: 80, program: 'test' };
    const renewal = await runners.fetchSeats(box.credential, have, { state: 'working', rooms: [figure] });
    assert.ok(renewal.seats.find(row => row.id === ada.id).token);
    const where = { seatId_runnerId: { seatId: ada.id, runnerId } };
    const before = await prisma.agentSeatRoom.findUniqueOrThrow({ where });
    const reply = await runners.fetchSeats(box.credential, [], { state: 'paused', rooms: [{ ...figure, room: 0 }] });
    const refused = reply.seats.find(row => row.id === ada.id);
    assert.deepEqual([refused.problem, refused.tokenId], ['handoff_unavailable', null]);
    assert.deepEqual(Array.from(reply.refused ?? []), [ada.id]);
    assert.deepEqual(await prisma.agentSeatRoom.findUniqueOrThrow({ where }), before);
    assert.equal((await prisma.agentRunner.findUniqueOrThrow({ where: { id: runnerId } })).state, kind === 'company' ? 'paused' : 'working');
  });

  await t.test('a personal runner rechecks its owner after issuing a seat connection', async t => {
    const box = await personalBox();
    t.after(() => runners.runnerGoodbye(box.credential));
    let issued = false;
    const service = loadRunners(Date, { ...tokens, async createAgentToken(...args) {
      const reply = await tokens.createAgentToken(...args);
      issued = true;
      await setTrialOwnerActive(false);
      return reply;
    } });
    try {
      const reply = await service.fetchSeats(box.credential, []);
      assert.equal(issued, true);
      assert.equal(reply.seats.length, 0);
    } finally { await setTrialOwnerActive(true); }
  });

  await t.test('a company report stores room only for seats that can connect', async t => {
    const pool = await company('partial report');
    t.after(() => runners.runnerGoodbye(pool.credential));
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
    await loadRunners(Date, undefined, client).runnerGoodbye(box.credential);
  });
};

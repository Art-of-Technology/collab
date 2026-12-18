const assert = require('node:assert/strict');

module.exports = async function runnerRenewalCases(t, {
  prisma, ada, ordinaryRenewal, trialAtCheckout, me, authenticateToken, timedMiddleware, afterRead, startTimeout, setTrialOwnerActive,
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
};

module.exports.trialRetries = async function trialRetries(t, {
  prisma, trialAtCheckout, loadRunners, renewalClock, loadTokens, afterRead, me,
}) {
  for (const offset of [0, -10, 1000]) await t.test(`a trial stores the creation time checked under the account lock when the clock moves before insertion (${offset} ms)`, async t => {
    const { credential, runnerId, start, tokenId, token } = await trialAtCheckout(t);
    await start();
    const deadline = new Date(Date.now() + 86_400_000);
    const { createdAt } = await prisma.appToken.update({ where: { id: tokenId }, data: { tokenExpiresAt: deadline } });
    const checked = createdAt.getTime() + 1000;
    const timed = loadRunners(renewalClock(checked), loadTokens(renewalClock(checked, createdAt.getTime() + offset)));
    const reply = await afterRead(prisma, '$transaction', async () => {
      const pending = await prisma.appToken.findMany({ where: { runnerId, isRevoked: false, id: { not: tokenId } }, select: { createdAt: true } });
      assert.deepEqual(pending.map(row => row.createdAt.getTime()), [checked]);
    }, () => timed.fetchSeats(credential, [tokenId]));
    assert.equal(reply.seats.length, 1);
    const [replacement] = reply.seats;
    assert.equal(replacement.problem, undefined);
    assert.notEqual(replacement.tokenId, tokenId);
    assert.equal(replacement.expiresAt.getTime(), checked + 30 * 86_400_000);
    assert.deepEqual(await prisma.appToken.findUniqueOrThrow({ where: { id: tokenId }, select: { isRevoked: true, tokenExpiresAt: true } }),
      { isRevoked: false, tokenExpiresAt: deadline });
    assert.equal(await me(token), 200);
    assert.equal(await me(replacement.token), 200);
    assert.equal(await me(token), 401);
  });
};

module.exports.repeatedReports = async function repeatedReports(t, {
  sharedSeat, runners, room, history, loadTokens, prisma, load, deps, seats, globals, savedRoom, checkDeadlines,
}) {
  for (const stage of ['first read', 'figure write', 'state write', 'peer report', 'peer expiry', 'renewal', 'renewal survives']) await t.test(
    `both waits follow usable connections during a repeated report (${stage})`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `intervening loss ${stage}`, false);
    t.after(() => runners.runnerGoodbye(pool.credential));
    const stateOnly = stage === 'state write', peer = stage.startsWith('peer'), survives = stage === 'renewal survives';
    const empty = stateOnly ? { state: 'paused' } : { state: 'working', rooms: [{ ...room(seat), room: 0 }] };
    const report = stateOnly ? { state: 'working' } : { state: 'working', rooms: [room(seat)] };
    const own = await runners.fetchSeats(personal.credential, [], empty);
    const [held] = (await runners.fetchSeats(pool.credential, [], report)).seats;
    const ids = [held.tokenId];
    if (stage.startsWith('renewal')) {
      const [next] = (await runners.fetchSeats(pool.credential, [])).seats;
      assert.ok(next.token && next.tokenId !== held.tokenId);
      if (!survives) ids.push(next.tokenId);
    }
    const events = await history(seat);
    let now = Date.now() + 1000, reports = 0, loss;
    class Clock extends Date { constructor(value = now) { super(value); } }
    const issuer = loadTokens(Clock);
    if (stage === 'peer expiry') await prisma.appToken.update({ where: { id: held.tokenId }, data: { tokenExpiresAt: new Date(now + 250) } });
    const disconnect = async () => {
      for (const tokenId of ids) {
        now += 250;
        if (stage !== 'peer expiry') assert.equal(await issuer.revokeAgentToken({ ...input, tokenId }), true);
      }
      loss = new Date(now);
      now += 500;
    };
    const client = prisma.$extends({ query: {
      agentRunner: { async update({ args, query }) {
        const row = await query(args);
        reports++;
        if (stateOnly) await disconnect();
        return row;
      } },
      agentSeatRoom: { async upsert({ args, query }) {
        const row = await query(args);
        if (!loss) await disconnect();
        return row;
      } },
    } });
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/prisma': { prisma: client }, '@/lib/agent-seats': {
      ...seats, async runnerRooms(...args) {
        const rows = await seats.runnerRooms(...args);
        if (!loss && stage === 'first read') await disconnect();
        return rows;
      },
    } }, { ...globals, Date: Clock });
    const reply = peer ? await service.fetchSeats(personal.credential, [own.seats[0].tokenId], empty)
      : await service.fetchSeats(pool.credential, [held.tokenId], report);
    assert.equal(reports, 1);
    assert.ok(loss);
    assert.equal(reply.seats[0].tokenId, peer ? own.seats[0].tokenId : null);
    assert.equal((await savedRoom(seat)).room, survives ? 80 : stateOnly ? null : 0);
    assert.deepEqual(await history(seat), survives ? events : [...events, { action: 'agent_seat.no_room', createdAt: loss }]);
    await checkDeadlines(seat, survives ? null : loss, new Date(now));
  });
};

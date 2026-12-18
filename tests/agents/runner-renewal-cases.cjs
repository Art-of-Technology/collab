const assert = require('node:assert/strict');

module.exports = async function runnerRenewalCases(t, {
  prisma, seats, runners, ada, ben, company, personalBox, ordinaryRenewal, trialAtCheckout, me, authenticateToken,
  loadRunners, loadTokens, renewalClock, timedMiddleware, afterRead, startTimeout, tokens, setTrialOwnerActive, setPendingDeadline, lvOwner,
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

  await t.test('a renewal that outlasts the held reply still saves the trial report once', async t => {
    const { credential, tokenId, runnerId, refresh } = await trialAtCheckout(t);
    const deadline = Date.now() + 60_000;
    await setPendingDeadline(tokenId, new Date(deadline));
    const [, renewal] = await refresh();
    assert.ok(renewal.seats[0].expiresAt && renewal.seats[0].tokenId !== tokenId);
    let now = deadline - 1, pruned = false;
    class Clock extends Date {
      constructor(value = now) { super(value); }
      static now() { return now; }
    }
    const transact = prisma.$transaction;
    prisma.$transaction = (work, ...options) => transact.call(prisma, tx =>
      afterRead(tx.appToken, 'updateManyAndReturn', () => { pruned = true; now = deadline; }, () => work(tx)), ...options);
    const report = { state: 'working', rooms: [{ seat: ada.id, room: 63, program: 'test' }] };
    try {
      const reply = await loadRunners(Clock, loadTokens(Clock)).fetchSeats(credential, [tokenId], report);
      assert.ok(pruned);
      assert.ok(reply.seats[0].tokenId && reply.seats[0].tokenId !== tokenId);
      assert.deepEqual(Array.from(reply.refused ?? []), []);
      assert.equal((await prisma.agentSeatRoom.findUniqueOrThrow({ where: { seatId_runnerId: { runnerId, seatId: ada.id } } })).room, 63);
    } finally { prisma.$transaction = transact; }
  });

  await t.test('a paused seat with a live trial lease cannot replace the last accepted state', async t => {
    const { credential, tokenId, runnerId, start } = await trialAtCheckout(t);
    await runners.fetchSeats(credential, [tokenId], { state: 'working' });
    await start();
    t.after(() => status(true));
    assert.equal(await tokens.revokeAgentToken({ workspaceId: 'lv', actorId: lvOwner, tokenId }), true);
    const reply = await runners.fetchSeats(credential, [tokenId], { state: 'paused' });
    assert.deepEqual([reply.seats[0].problem, reply.seats[0].tokenId], ['paused', null]);
    assert.equal((await prisma.agentRunner.findUniqueOrThrow({ where: { id: runnerId } })).state, 'working');
  });

  await t.test('a used trial keeps its state when the seat owner becomes inactive', async t => {
    const { credential, tokenId, runnerId, start } = await trialAtCheckout(t);
    await runners.fetchSeats(credential, [tokenId], { state: 'working' });
    await start();
    await setTrialOwnerActive(false);
    try {
      const now = Date.now() + 61_000;
      const reply = await loadRunners(renewalClock(now)).fetchSeats(credential, [tokenId], {
        state: 'paused', rooms: [{ seat: ada.id, room: 0, program: 'test' }],
      });
      assert.equal(reply.seats.length, 0);
      assert.deepEqual(Array.from(reply.refused), [ada.id]);
      const runner = await prisma.agentRunner.findUniqueOrThrow({ where: { id: runnerId } });
      assert.equal(runner.state, 'working');
      assert.deepEqual(runner.lastSeenAt, new Date(now));
    } finally { await setTrialOwnerActive(true); }
  });

  for (const trial of [true, false]) await t.test(`a ${trial ? 'trial' : 'company runner'} omits an account disabled after reporting`, async t => {
    const { credential, tokenId, runnerId } = trial ? await trialAtCheckout(t) : await ordinaryRenewal(t, 'company').then(({ box, held, runnerId }) =>
      ({ credential: box.credential, tokenId: held.tokenId, runnerId }));
    assert.ok(tokenId);
    let disabled = false;
    try {
      const reply = await afterRead(prisma, '$transaction', async () => {
        if (!disabled && (await prisma.agentRunner.findUniqueOrThrow({ where: { id: runnerId } })).state === 'working') {
          await status(false);
          disabled = true;
        }
      }, () => runners.fetchSeats(credential, [tokenId], { state: 'working' }));
      assert.ok(disabled);
      assert.equal(reply.seats.find(row => row.id === ada.id)?.tokenId ?? null, null);
    } finally { await status(true); }
  });

  for (const late of [0, 1]) await t.test(`a clock correction at retirement cannot revive a renewal (${late} ms late)`, async t => {
    const { held, renew } = await ordinaryRenewal(t, 'company');
    const pending = await renew();
    const deadline = Date.now() + 60_000;
    await setPendingDeadline(pending.tokenId, new Date(deadline));
    let now = deadline - 1;
    const auth = timedMiddleware(() => { const seen = now; now = deadline - 1; return seen; });
    const transact = prisma.$transaction;
    prisma.$transaction = (work, ...options) => transact.call(prisma, tx =>
      afterRead(tx.appToken, 'updateMany', ({ data }) => {
        if (data.updatedAt) now = deadline + late;
      }, () => work(tx)), ...options);
    try {
      const result = await authenticateToken(auth, pending.token);
      assert.equal(result.error?.code, late ? 'token_expired' : 'invalid_token');
    } finally { prisma.$transaction = transact; }
    const row = await prisma.appToken.findUniqueOrThrow({ where: { id: pending.tokenId } });
    assert.deepEqual(row.updatedAt, row.createdAt);
    assert.equal(await me(held.token), 200);
  });

  await t.test('a shorter trial renewal stays withdrawn if its deadline passes at withdrawal', async t => {
    const { token, replace } = await trialAtCheckout(t);
    const [pending] = (await replace())[1].seats;
    const deadline = Date.now() + 60_000;
    await setPendingDeadline(pending.tokenId, new Date(deadline));
    let now = deadline - 1;
    const auth = timedMiddleware(() => { const seen = now; now = deadline - 1; return seen; });
    const transact = prisma.$transaction;
    prisma.$transaction = (work, ...options) => transact.call(prisma, tx =>
      afterRead(tx.appToken, 'findFirst', ({ where }) => {
        if (where.OR) now = deadline + 1;
      }, () => work(tx)), ...options);
    try {
      assert.equal((await authenticateToken(auth, pending.token)).error?.code, 'token_expired');
    } finally { prisma.$transaction = transact; }
    assert.equal((await prisma.appToken.findUniqueOrThrow({ where: { id: pending.tokenId } })).isRevoked, true);
    assert.equal(await me(token), 200);
  });

  for (const fallback of [false, true]) await t.test(`an intervening renewal precludes first use (fallback ${fallback})`, async t => {
    const { held, renew, deadline } = await ordinaryRenewal(t, 'company');
    const later = await renew();
    const at = new Date(deadline + 1);
    let arrived = false;
    const move = async query => {
      if (query.where?.createdAt?.gte && !arrived) {
        await prisma.appToken.update({ where: { id: later.tokenId }, data: { createdAt: at, updatedAt: at } });
        arrived = true;
      }
    };
    const check = () => authenticateToken(timedMiddleware(Date.now), held.token);
    const transact = prisma.$transaction;
    if (!fallback) prisma.$transaction = (work, ...options) => transact.call(prisma, tx =>
      afterRead(tx.appToken, 'findFirst', move, () => work(tx)), ...options);
    try {
      const result = fallback ? await startTimeout(() => afterRead(prisma.appToken, 'findFirst', move, check)) : await check();
      assert.ok(arrived);
      assert.equal(result.success, false);
      const row = await prisma.appToken.findUniqueOrThrow({ where: { id: held.tokenId } });
      assert.deepEqual(row.updatedAt, row.createdAt);
    } finally { prisma.$transaction = transact; }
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
    const runner = await prisma.agentRunner.findUniqueOrThrow({ where: { id: runnerId } });
    assert.equal(runner.state, kind === 'company' ? 'paused' : 'working');
    if (kind === 'company') {
      assert.deepEqual(await seats.noRoomDue(prisma, ada, new Date()), new Date(runner.updatedAt.getTime() + 10 * 60_000));
      assert.deepEqual(await seats.noRoomDue(prisma, ada, new Date(), seats.STARTED_MOVE_MS), new Date(runner.updatedAt.getTime() + 30 * 60_000));
    }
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

  await t.test('adopting overlapping company renewals preserves the heartbeat and both offline deadlines', async t => {
    const { box, have, held, runnerId } = await ordinaryRenewal(t, 'company');
    const start = Date.now() + 61_000;
    const poll = async (elapsed, ids) => {
      const now = start + elapsed;
      const service = loadRunners(renewalClock(now), loadTokens(renewalClock(now, now + 1)));
      const reply = await service.fetchSeats(box.credential, ids, { state: 'working' });
      assert.deepEqual((await prisma.agentRunner.findUniqueOrThrow({ where: { id: runnerId } })).lastSeenAt, new Date(start));
      return reply.seats.find(row => row.id === ada.id);
    };
    let previous = held;
    for (const elapsed of [0, 20_000]) {
      const next = await poll(elapsed, have);
      assert.ok(next.token && next.tokenId !== previous.tokenId);
      const auth = timedMiddleware(() => start + elapsed + 5000);
      assert.equal((await authenticateToken(auth, next.token)).success, true);
      assert.equal((await prisma.appToken.findUniqueOrThrow({ where: { id: previous.tokenId } })).isRevoked, true);
      previous = next;
    }
    const heldIds = have.map(id => id === held.tokenId ? previous.tokenId : id);
    assert.equal((await poll(60_000, heldIds)).tokenId, previous.tokenId);
    const offline = new Date(start + 11 * 60_000);
    assert.deepEqual(await seats.noRoomDue(prisma, ada, offline), new Date(start + 10 * 60_000));
    assert.deepEqual(await seats.noRoomDue(prisma, ada, offline, seats.STARTED_MOVE_MS), new Date(start + 30 * 60_000));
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

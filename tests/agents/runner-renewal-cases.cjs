const assert = require('node:assert/strict');

module.exports = async function runnerRenewalCases(t, {
  prisma, seats, runners, ada, ben, company, personalBox, ordinaryRenewal, trialAtCheckout,
  ask, post, me, fetchAda, refuses, seatResponse, authenticateToken, goodbyeRoute,
  loadMiddleware, loadRunners, loadTokens, timedMiddleware, matchingDeadlineIssuer, renewalClock,
  afterRead, delayedError, setPendingDeadline, startTimeout, waitsFor,
  tokens, setTrialOwnerActive, poolSeat, primary, another, lvAdmin, lvOwner, project,
}) {
  for (const kind of ['personal', 'company', 'running trial']) for (const commit of [true, false]) await t.test(
    `${kind}: cleanup waits for an undisclosed renewal to ${commit ? 'commit' : 'roll back'} before retry`, async t => {
    const trial = kind === 'running trial' ? await trialAtCheckout(t) : null;
    const { box, have, deadline, runnerId } = trial
      ? { box: trial, have: [trial.tokenId], deadline: (await trial.start()).run.leaseUntil.getTime() - 1000, runnerId: trial.runnerId }
      : await ordinaryRenewal(t, kind);
    if (trial) await prisma.appToken.update({ where: { id: trial.tokenId }, data: { tokenExpiresAt: new Date(deadline) } });
    const pending = await fetchAda(box, have);
    let now = deadline + (trial ? -1 : 1), reports = 0, settling, undisclosed;
    class Clock extends Date {
      constructor(value = now) { super(value); }
      static now() { return now; }
    }
    const service = loadRunners(Clock, loadTokens(Clock));
    const interrupted = new Error('connection lost during commit'), rollback = new Error('rollback');
    const lost = Promise.withResolvers();
    const transact = prisma.$transaction;
    prisma.$transaction = (operation, ...options) => {
      const transaction = transact.call(prisma, async tx => {
        const result = await afterRead(tx.agentRunner, 'update', () => { reports++; now = deadline + 1; }, () => operation(tx));
        if (result?.id && !undisclosed) {
          undisclosed = result.id;
          settling = transaction;
          lost.reject(interrupted);
          assert.ok(await waitsFor('"AgentRunner"'), 'withdrawal must wait for issuance to settle');
          if (!commit) throw rollback;
        }
        return result;
      }, ...options);
      return undisclosed ? transaction : Promise.race([transaction, lost.promise]);
    };
    try {
      await assert.rejects(service.fetchSeats(box.credential, trial ? [] : have, { state: 'working' }), error => error === interrupted);
      if (commit) await settling;
      else await assert.rejects(settling, error => error === rollback);
    } finally { prisma.$transaction = transact; }
    assert.equal(reports, trial ? 1 : 0);
    assert.ok(undisclosed);
    assert.deepEqual(await prisma.appToken.findUnique({ where: { id: undisclosed }, select: { isRevoked: true } }),
      commit ? { isRevoked: true } : null);
    assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId, userId: ada.userId, isRevoked: false, tokenExpiresAt: { gt: new Date(now) } },
      select: { id: true, tokenExpiresAt: true } }), [{ id: pending.tokenId, tokenExpiresAt: new Date(pending.expiresAt) }]);
    const reply = await service.fetchSeats(box.credential, have);
    const fresh = reply.seats.find(row => row.id === ada.id);
    assert.ok(fresh.token && fresh.tokenId !== pending.tokenId);
    if (trial) assert.ok(reply.runner.trial.usedAt);
    if (kind === 'company') assert.ok(have.includes(reply.seats.find(row => row.id === ben.id).tokenId));
    const auth = timedMiddleware(() => now);
    assert.equal((await authenticateToken(auth, fresh.token)).success, true);
    assert.equal((await authenticateToken(auth, pending.token)).error?.code, 'invalid_token');
  });

  await t.test('a partial company refresh revokes only its own issuance, leaving an overlapping reply usable', async t => {
    const box = await company('partial refresh');
    t.after(() => post(goodbyeRoute.POST, box.credential, {}));
    const interrupted = new Error('second seat interrupted');
    let first, concurrent;
    const service = loadRunners(Date, { createAgentToken: async input => {
      if (first) {
        concurrent = (await ask(box.credential))[1].seats;
        throw interrupted;
      }
      first = await tokens.createAgentToken(input);
      return first;
    } });
    await assert.rejects(service.fetchSeats(box.credential, []), error => error === interrupted);
    assert.equal(concurrent.length, 2);
    assert.equal(await me(first.token), 401);
    for (const seat of concurrent) assert.equal(await me(seat.token), 200);
  });

  const afterWithdrawal = async (change, action) => {
    const transact = prisma.$transaction;
    prisma.$transaction = async (work, ...options) => {
      let withdrawn = false;
      const result = await transact.call(prisma, tx => afterRead(tx.appToken, 'updateMany', ({ where }) => {
        if (where.runnerId && where.id?.in) withdrawn = true;
      }, () => work(tx)), ...options);
      if (withdrawn) await change();
      return result;
    };
    try { return await action(); } finally { prisma.$transaction = transact; }
  };

  for (const fail of [false, true]) await t.test(
    `a company refresh withdraws undisclosed tokens after an owner leaves and cleanup ${fail ? 'fails' : 'succeeds'}`, async t => {
    const { box, have, held, runnerId } = await ordinaryRenewal(t, 'company');
    const service = loadRunners(Date, { createAgentToken: async input => {
      const minted = await tokens.createAgentToken(input);
      if (input.name === ada.name) await setTrialOwnerActive(false);
      return minted;
    } });
    const interrupted = new Error('withdrawal interrupted');
    let reply, writes = 0;
    const refresh = () => afterWithdrawal(() => {
      if (++writes === 1 && fail) throw interrupted;
    }, () => service.fetchSeats(box.credential, []));
    try {
      if (fail) await assert.rejects(refresh(), error => error === interrupted);
      else reply = await refresh();
    } finally { await setTrialOwnerActive(true); }
    if (fail) {
      const active = await prisma.appToken.findMany({ where: { runnerId, isRevoked: false }, select: { id: true } });
      assert.deepEqual(active.map(row => row.id).sort(), have.sort());
      return;
    }
    assert.equal(writes, 1);
    assert.deepEqual(Array.from(reply.seats, row => row.id), [ben.id]);
    assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId, userId: ada.userId },
      orderBy: { createdAt: 'asc' }, select: { isRevoked: true } }), [{ isRevoked: false }, { isRevoked: true }]);
    assert.equal(await me(held.token), 200);
    assert.equal(await me(reply.seats[0].token), 200);
  });

  for (const change of ['expired', 'expired at delivery', 'adopted', 'paused', 'read failure']) await t.test(
    `company runner: recheck a held seat after withdrawing another owner's reply (${change})`, async t => {
    const { box, held, deadline, renew } = await ordinaryRenewal(t, 'company');
    const pending = await renew();
    const other = await poolSeat('unaffected ' + change, primary, another);
    t.after(() => prisma.agentSeat.update({ where: { id: other.id }, data: { retiredAt: new Date() } }));
    const setActive = status => prisma.workspaceMember.update({ where: { userId_workspaceId: { userId: lvAdmin, workspaceId: 'lv' } }, data: { status } });
    const interrupted = new Error('held token lookup failed');
    let now = deadline - 1, reports = 0, withdrawn = false, omitted, unaffected;
    const service = loadRunners(class extends Date { constructor(value = now) { super(value); } }, {
      createAgentToken: async input => {
        if (input.name === ada.name && change === 'paused') return { error: 'paused' };
        const minted = await tokens.createAgentToken(input);
        if (input.name === ben.name) {
          omitted = minted;
          await setActive(false);
        }
        if (input.name === other.name) unaffected = minted;
        return minted;
      },
    });
    const transact = prisma.$transaction;
    prisma.$transaction = async (operation, ...options) => {
      const result = await transact.call(prisma, tx =>
        afterRead(tx.agentRunner, 'update', () => { reports++; }, () => afterRead(tx, '$queryRaw', () => {
          if (withdrawn && change === 'read failure' && options[0]?.isolationLevel === 'RepeatableRead') throw interrupted;
        }, () => operation(tx))), ...options);
      if (withdrawn && change === 'expired at delivery') now = deadline;
      return result;
    };
    const refresh = () => afterWithdrawal(async () => {
      if (withdrawn) return;
      withdrawn = true;
      if (change === 'adopted') assert.equal(await me(pending.token), 200);
      else if (change !== 'expired at delivery') now = deadline;
    }, () => service.fetchSeats(box.credential, [held.tokenId], { state: 'working' }));
    let reply;
    try {
      if (change === 'read failure') await assert.rejects(refresh(), error => error === interrupted);
      else reply = await refresh();
    } finally {
      prisma.$transaction = transact;
      await setActive(true);
    }
    assert.deepEqual([reports, withdrawn], [1, true]);
    assert.equal(await me(omitted.token), 401);
    if (change === 'read failure') assert.equal(await me(unaffected.token), 401);
    else {
      assert.deepEqual(Array.from(reply.seats, row => row.id).sort(), [ada.id, other.id].sort());
      const seat = reply.seats.find(row => row.id === ada.id);
      assert.deepEqual([seat.tokenId, seat.expiresAt, seat.token, seat.problem],
        [null, null, undefined, change === 'paused' ? 'paused' : 'handoff_unavailable']);
      assert.equal(await me(reply.seats.find(row => row.id === other.id).token), 200);
    }
    assert.equal(await me(pending.token), 200);
  });

  for (const form of ['minted', 'held', 'problem']) await t.test(
    `company runner: omit a ${form} seat archived while another owner's reply is withdrawn`, async t => {
    const box = await company('archive during withdrawal');
    t.after(() => post(goodbyeRoute.POST, box.credential, {}));
    const [, initial] = await ask(box.credential);
    const have = form === 'held' ? [initial.seats.find(row => row.id === ada.id).tokenId] : [];
    const prior = initial.seats.find(row => row.id === ben.id).tokenId;
    const other = await poolSeat('survivor ' + form, primary, another);
    const moved = form === 'minted' && await poolSeat('moved during withdrawal', lvOwner, another);
    const active = (userId, status) => prisma.workspaceMember.update({ where: { userId_workspaceId: { userId, workspaceId: 'lv' } }, data: { status } });
    t.after(async () => {
      await active(lvAdmin, true);
      if (form === 'problem') await active(ada.userId, true);
      await prisma.project.update({ where: { id: project }, data: { isArchived: false } });
      await prisma.agentSeat.updateMany({ where: { id: { in: moved ? [other.id, moved.id] : [other.id] } }, data: { retiredAt: new Date() } });
    });
    if (form === 'problem') await active(ada.userId, false);
    let reports = 0, withdrawals = 0, reply;
    const transact = prisma.$transaction;
    prisma.$transaction = (operation, ...options) => transact.call(prisma, tx =>
      afterRead(tx.agentRunner, 'update', () => { reports++; return active(lvAdmin, false); }, () => operation(tx)), ...options);
    try {
      reply = await afterWithdrawal(async () => {
        if (++withdrawals === 1) await prisma.$transaction(async tx => {
          await tx.project.update({ where: { id: project }, data: { isArchived: true } });
          await runners.revokeProjectRunnerTokens(tx, 'lv', primary, project);
        });
        else if (withdrawals === 2 && moved) await prisma.agentSeat.update({ where: { id: moved.id }, data: { projectId: null } });
      }, () => runners.fetchSeats(box.credential, have, { state: 'working' }));
    } finally { prisma.$transaction = transact; }
    assert.deepEqual(Array.from(reply.seats, row => row.id), [other.id]);
    assert.deepEqual([reports, withdrawals], [1, moved ? 3 : 1]);
    assert.equal(await me(reply.seats[0].token), 200);
    const live = await prisma.appToken.findMany({ where: { runnerId: box.id, isRevoked: false }, select: { id: true } });
    assert.deepEqual(live.map(row => row.id).sort(), [prior, reply.seats[0].tokenId].sort());
  });

  await t.test('company runner: held, minted and problem seats share the archive state seen at the final token read', async t => {
    const box = await company('archive before delivery');
    t.after(() => post(goodbyeRoute.POST, box.credential, {}));
    const [, initial] = await ask(box.credential);
    const survivor = initial.seats.find(row => row.id === ben.id);
    const fresh = await poolSeat('issued before archive', primary);
    const paused = await poolSeat('paused before archive', primary);
    t.after(() => prisma.agentSeat.updateMany({ where: { id: { in: [fresh.id, paused.id] } }, data: { retiredAt: new Date() } }));
    await prisma.workspaceMember.update({ where: { userId_workspaceId: { userId: paused.userId, workspaceId: 'lv' } }, data: { status: false } });
    let reports = 0, archived = false;
    const client = prisma.$extends({ query: {
      agentRunner: { update({ args, query }) { reports++; return query(args); } },
      async $queryRaw({ args, query }) {
        if (!reports || archived || !await prisma.agentRunner.count({ where: { id: box.id, state: 'working' } })) return query(args);
        await prisma.$transaction(async tx => {
          await tx.project.update({ where: { id: project }, data: { isArchived: true } });
          await runners.revokeProjectRunnerTokens(tx, 'lv', primary, project);
        });
        archived = true;
        try { return await query(args); }
        finally { await prisma.project.update({ where: { id: project }, data: { isArchived: false } }); }
      },
    } });
    const reply = await loadRunners(Date, tokens, client).fetchSeats(box.credential, initial.seats.map(row => row.tokenId), { state: 'working' });
    assert.deepEqual([reports, archived], [1, true]);
    assert.deepEqual(Array.from(reply.seats, row => [row.id, row.ownerId, row.tokenId, 'token' in row, row.problem]),
      [[ben.id, lvAdmin, survivor.tokenId, false, undefined]]);
    assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId: box.id, userId: { in: [fresh.userId, paused.userId] } },
      select: { userId: true, isRevoked: true } }), [{ userId: fresh.userId, isRevoked: true }]);
    assert.equal(await me(survivor.token), 200);
  });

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

    for (const failure of ['commit acknowledgement', 'report']) await t.test(
      `${kind} runner: a failed ${failure} after expiry allows immediate recovery from a lost renewal`, async t => {
      const { box, have, deadline, renew, runnerId } = await ordinaryRenewal(t, kind);
      const pending = await renew();
      const now = deadline + 1;
      const clock = renewalClock(now);
      const service = loadRunners(clock, loadTokens(clock));
      const interrupted = new Error(`${failure} interrupted`);
      const transact = prisma.$transaction;
      let reports = 0;
      prisma.$transaction = async (operation, ...options) => {
        const result = await transact.call(prisma, tx =>
          afterRead(tx.agentRunner, 'update', () => { reports++; throw interrupted; }, () => operation(tx)), ...options);
        if (failure === 'commit acknowledgement' && result?.id) throw interrupted;
        return result;
      };
      try {
        await assert.rejects(service.fetchSeats(box.credential, have, { state: 'working' }), error => error === interrupted);
      } finally { prisma.$transaction = transact; }
      assert.equal(reports, failure === 'report' ? 1 : 0);
      assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId, userId: ada.userId, createdAt: new Date(now) },
        select: { isRevoked: true } }), [{ isRevoked: true }]);
      const reply = await service.fetchSeats(box.credential, have);
      const fresh = reply.seats.find(row => row.id === ada.id);
      assert.ok(fresh.token && fresh.tokenId !== pending.tokenId);
      assert.equal(fresh.expiresAt.getTime(), now + 30 * 86_400_000);
      if (kind === 'company') {
        const other = reply.seats.find(row => row.id === ben.id);
        assert.ok(have.includes(other.tokenId) && !other.token && !other.problem);
      }
      assert.deepEqual(await prisma.appToken.findUniqueOrThrow({ where: { id: pending.tokenId }, select: { isRevoked: true, tokenExpiresAt: true } }),
        { isRevoked: false, tokenExpiresAt: new Date(pending.expiresAt) });
      const auth = timedMiddleware(() => now);
      assert.equal((await authenticateToken(auth, fresh.token)).success, true);
      assert.equal((await authenticateToken(auth, pending.token)).error?.code, 'invalid_token');
    });

    for (const claim of ['empty', 'expired']) for (const phase of ['issuer', 'audit']) await t.test(
      `${kind} runner: a clock reversal at the ${phase} with an ${claim} claim cannot revive a third connection`, async t => {
      const { box, held, deadline, renew, runnerId } = await ordinaryRenewal(t, kind);
      const expired = await renew();
      const expiry = deadline - 1000;
      await prisma.appToken.update({ where: { id: expired.tokenId }, data: { tokenExpiresAt: new Date(expiry) } });
      const have = claim === 'empty' ? [] : [expired.tokenId];
      let now = expiry + 1, audits = 0, reports = 0;
      class Clock extends Date {
        constructor(value = now) { super(value); }
        static now() { return now; }
      }
      const service = loadRunners(Clock, loadTokens(renewalClock(now, phase === 'issuer' ? expiry - 100 : now)));
      const transact = prisma.$transaction;
      prisma.$transaction = (operation, ...options) => transact.call(prisma, tx =>
        afterRead(tx.appAuditLog, 'create', ({ data }) => {
          if (data.action !== 'agent_token.created' || data.details.serviceUserId !== ada.userId) return;
          audits++;
          if (phase === 'audit') now = expiry - 100;
        }, () => afterRead(tx.agentRunner, 'update', () => { reports++; }, () => operation(tx))), ...options);
      let reply;
      try { reply = await service.fetchSeats(box.credential, have, { state: 'working' }); } finally { prisma.$transaction = transact; }
      assert.deepEqual([audits, reports], [phase === 'issuer' ? 0 : 1, 1]);
      const deferred = reply.seats.find(row => row.id === ada.id);
      assert.deepEqual([deferred.tokenId, deferred.expiresAt, deferred.token, deferred.problem], [null, null, undefined, 'handoff_unavailable']);
      assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId, userId: ada.userId },
        orderBy: { createdAt: 'asc' }, select: { id: true, tokenExpiresAt: true, isRevoked: true } }), [
        { id: held.tokenId, tokenExpiresAt: new Date(deadline), isRevoked: false },
        { id: expired.tokenId, tokenExpiresAt: new Date(expiry), isRevoked: false },
      ]);
      now = expiry + 1;
      const recovered = await loadRunners(Clock, loadTokens(Clock)).fetchSeats(box.credential, have);
      const fresh = recovered.seats.find(row => row.id === ada.id);
      const auth = timedMiddleware(() => now);
      assert.equal((await authenticateToken(auth, expired.token)).error?.code, 'token_expired');
      assert.equal((await authenticateToken(auth, held.token)).success, true);
      assert.equal((await authenticateToken(auth, fresh.token)).success, true);
      assert.equal((await authenticateToken(auth, expired.token)).error?.code, 'invalid_token');
    });

    await t.test(`${kind} runner: the issuer must follow the newer expired token for first use to retire it`, async t => {
      const { box, held, renew } = await ordinaryRenewal(t, kind);
      const expired = await renew();
      const { createdAt } = await prisma.appToken.update({ where: { id: expired.tokenId }, data: { tokenExpiresAt: new Date(0) } });
      const stamp = createdAt.getTime();
      const service = loadRunners(renewalClock(stamp + 500), loadTokens(renewalClock(stamp + 500, stamp)));
      const seat = (await service.fetchSeats(box.credential, [])).seats.find(row => row.id === ada.id);
      assert.deepEqual([seat.tokenId, seat.expiresAt, seat.token, seat.problem], [null, null, undefined, 'handoff_unavailable']);
      assert.equal(await delayedError(expired.token), 'token_expired');
      assert.equal(await me(held.token), 200);
      assert.equal(await me((await fetchAda(box)).token), 200);
      assert.equal(await delayedError(expired.token), 'invalid_token');
    });

    for (const claim of ['empty', 'expired']) for (const retire of ['first use', 'second replacement']) await t.test(
      `${kind} runner: a newer expired token stays expired with an ${claim} claim until ${retire}`, async t => {
      const { box, held, deadline, renew, runnerId } = await ordinaryRenewal(t, kind);
      const expired = await renew();
      const past = new Date(Date.now() - 1000);
      await prisma.appToken.update({ where: { id: expired.tokenId }, data: { tokenExpiresAt: past } });
      const fresh = await fetchAda(box, claim === 'empty' ? [] : [expired.tokenId]);
      assert.ok(fresh.token && fresh.tokenId !== held.tokenId && fresh.tokenId !== expired.tokenId);
      assert.equal(await delayedError(expired.token), 'token_expired');
      assert.equal(await me(held.token), 200);
      const live = () => prisma.appToken.findMany({ where: { runnerId, userId: ada.userId, isRevoked: false },
        orderBy: { createdAt: 'asc' }, select: { id: true, tokenExpiresAt: true } });
      assert.deepEqual(await live(), [
        { id: held.tokenId, tokenExpiresAt: new Date(deadline) },
        { id: expired.tokenId, tokenExpiresAt: past },
        { id: fresh.tokenId, tokenExpiresAt: new Date(fresh.expiresAt) },
      ]);
      let next = fresh;
      if (retire === 'second replacement') {
        assert.equal((await fetchAda(box)).problem, 'handoff_unavailable');
        const clock = renewalClock(deadline);
        next = (await loadRunners(clock, loadTokens(clock)).fetchSeats(box.credential, [])).seats.find(row => row.id === ada.id);
        assert.ok(next.token && next.tokenId !== fresh.tokenId);
        assert.equal(await delayedError(expired.token), 'invalid_token');
        assert.equal(await me(fresh.token), 200);
      }
      assert.equal(await me(next.token), 200);
      assert.equal(await delayedError(expired.token), 'invalid_token');
      assert.equal(await delayedError(held.token), 'invalid_token');
      assert.deepEqual((await live()).map(row => row.id), [next.tokenId]);
    });

    for (const offset of [-10, 0, 1000]) await t.test(`${kind} runner: delivery order after issuer clock change (${offset} ms)`, async t => {
      const { box, have, renew, runnerId } = await ordinaryRenewal(t, kind);
      const adopted = await renew();
      assert.equal(await me(adopted.token), 200);
      const stamp = (await prisma.appToken.findUniqueOrThrow({ where: { id: adopted.tokenId } })).createdAt.getTime();
      const poll = async (now, issuedAt = now) => {
        const service = loadRunners(renewalClock(now), loadTokens(renewalClock(now, issuedAt)));
        return (await service.fetchSeats(box.credential, have)).seats.find(row => row.id === ada.id);
      };
      const issuedAt = stamp + offset;
      const first = await poll(stamp + 500, issuedAt);
      if (offset > 0) {
        assert.ok(first.token);
        const { createdAt } = await prisma.appToken.findUniqueOrThrow({ where: { id: first.tokenId }, select: { createdAt: true } });
        assert.equal(createdAt.getTime(), issuedAt);
      } else assert.deepEqual([first.tokenId, first.expiresAt, first.token, first.problem], [null, null, undefined, 'handoff_unavailable']);
      const last = await poll(stamp + 2000);
      const live = await prisma.appToken.findMany({ where: { runnerId, userId: ada.userId, isRevoked: false },
        select: { id: true, tokenExpiresAt: true } });
      assert.equal(live.length, 2);
      assert.equal(live.find(row => row.id === adopted.tokenId)?.tokenExpiresAt.toISOString(), adopted.expiresAt);
      assert.equal(await me(adopted.token), 200);
      if (offset > 0) {
        assert.deepEqual([last.tokenId, last.expiresAt, last.token, last.problem], [null, null, undefined, 'handoff_unavailable']);
        assert.equal(first.expiresAt.getTime(), stamp + 500 + 30 * 86_400_000);
        assert.equal(await me(first.token), 200);
      } else assert.equal(await me(last.token), 200);
      assert.equal(await me(adopted.token), 401);
    });

    for (const change of ['adopted', 'expired', 'unchanged', 'outside renewal window', 'paused']) await t.test(
      `${kind} runner: recheck held reply after report (${change})`, async t => {
      const { box, have, held, deadline, renew } = await ordinaryRenewal(t, kind);
      const pending = await renew();
      let now = deadline - 1500, reports = 0;
      if (change === 'outside renewal window') now -= 10 * 86_400_000;
      class Clock extends Date {
        constructor(value = now) { super(value); }
        static now() { return now; }
      }
      const service = loadRunners(Clock, change === 'paused' ? { createAgentToken: async () => ({ error: 'paused' }) } : loadTokens(Clock));
      const transact = prisma.$transaction;
      prisma.$transaction = async (operation, ...options) => {
        let report = false;
        const result = await transact.call(prisma, tx => afterRead(tx.agentRunner, 'update',
          () => { report = true; reports++; }, () => operation(tx)), ...options);
        if (report) {
          if (change === 'expired') now = deadline;
          else if (change !== 'unchanged') {
            prisma.$transaction = transact;
            assert.equal(await me(pending.token), 200);
          }
        }
        return result;
      };
      let reply;
      try { reply = await service.fetchSeats(box.credential, have, { state: 'working' }); } finally { prisma.$transaction = transact; }
      assert.equal(reports, 1);
      const seat = reply.seats.find(row => row.id === ada.id);
      assert.ok(seat.token === undefined);
      if (kind === 'company') {
        const other = reply.seats.find(row => row.id === ben.id);
        assert.ok(have.includes(other.tokenId) && !other.token && !other.problem);
      }
      if (change === 'unchanged') assert.deepEqual([seat.tokenId, seat.expiresAt, seat.problem], [held.tokenId, new Date(deadline), undefined]);
      else assert.deepEqual([seat.tokenId, seat.expiresAt, seat.problem], [null, null, change === 'paused' ? 'paused' : 'handoff_unavailable']);
      assert.equal(await me(pending.token), 200);
    });
  }

  for (const kind of ['trial', 'personal', 'company']) for (const scenario of [
    'both held', 'only newer held', 'failed report', 'unused', 'outside renewal window',
  ]) await t.test(`${kind} runner: a longer held reply cannot displace an adopted connection (${scenario})`, async t => {
    const trial = kind === 'trial' ? await trialAtCheckout(t) : null;
    const { box, held, have, runnerId } = trial
      ? { box: trial, held: trial, have: [trial.tokenId], runnerId: trial.runnerId }
      : await ordinaryRenewal(t, kind);
    if (trial) await trial.start();
    await prisma.appToken.update({ where: { id: held.tokenId }, data: { tokenExpiresAt: new Date(0) } });
    const older = await fetchAda(box, have);
    const newer = await fetchAda(box, have);
    const deadline = Date.now() + (scenario === 'outside renewal window' ? 8 : 1) * 86_400_000;
    await setPendingDeadline(older.tokenId, new Date(deadline));
    await setPendingDeadline(newer.tokenId, new Date(deadline + 500));
    if (scenario !== 'unused') assert.equal(await me(older.token), 200);
    const ids = [...have.filter(id => id !== held.tokenId), newer.tokenId];
    if (scenario !== 'only newer held') ids.push(older.tokenId);
    const interrupted = new Error('report interrupted');
    let reports = 0;
    const client = prisma.$extends({ query: { agentRunner: { async update({ args, query }) {
      const result = await query(args);
      reports++;
      if (scenario === 'failed report') throw interrupted;
      return result;
    } } } });
    const poll = loadRunners(Date, undefined, client).fetchSeats(box.credential, ids, { state: 'working' });
    let reply;
    if (scenario === 'failed report') await assert.rejects(poll, error => error === interrupted);
    else reply = (await poll).seats.find(row => row.id === ada.id);
    assert.equal(reports, 1);
    const live = await prisma.appToken.findMany({ where: { runnerId, userId: ada.userId, isRevoked: false },
      orderBy: { createdAt: 'asc' }, select: { id: true, tokenExpiresAt: true } });
    if (scenario === 'unused') {
      assert.ok(reply.token && reply.expiresAt > new Date(deadline + 500));
      assert.deepEqual(live.map(row => row.id), [newer.tokenId, reply.tokenId]);
      assert.equal(await me(older.token), 401);
      assert.equal(await me(reply.token), 200);
      return;
    }
    if (scenario !== 'failed report') assert.deepEqual([reply.tokenId, reply.expiresAt, 'token' in reply, reply.problem],
      [newer.tokenId, new Date(deadline + 500), false, undefined]);
    assert.deepEqual(live, [
      { id: older.tokenId, tokenExpiresAt: new Date(deadline) },
      { id: newer.tokenId, tokenExpiresAt: new Date(deadline + 500) },
    ]);
    assert.equal(await me(older.token), 200);
    assert.equal(await me(newer.token), 200);
    assert.equal(await me(older.token), 401);
  });

  for (const kind of ['trial', 'personal', 'company']) await t.test(
    `${kind} runner: a retry keeps its other claim when a concurrent renewal replaces the newer one`, async t => {
    const trial = kind === 'trial' ? await trialAtCheckout(t) : null;
    const { box, held, have, deadline } = trial
      ? { box: trial, held: trial, have: [trial.tokenId], deadline: (await trial.start()).run.leaseUntil.getTime() - 1000 }
      : await ordinaryRenewal(t, kind);
    const tokenExpiresAt = new Date(deadline);
    if (trial) await prisma.appToken.update({ where: { id: held.tokenId }, data: { tokenExpiresAt } });
    const newer = await fetchAda(box, have);
    assert.ok(newer.token && newer.tokenId !== held.tokenId);
    await setPendingDeadline(newer.tokenId, tokenExpiresAt);

    const transact = prisma.$transaction;
    let retry, pending, reply, inserts = 0, audits = 0, reports = 0;
    const overlap = async ({ data }) => {
      if (data.action !== 'agent_token.created' || ++audits !== 1) return;
      retry = runners.fetchSeats(box.credential, [...have, newer.tokenId], { state: 'working' });
      assert.ok(await waitsFor('pg_advisory_xact_lock'), 'both claims must be read before the renewal commits');
    };
    prisma.$transaction = (operation, ...options) => transact.call(prisma, tx =>
      afterRead(tx.agentRunner, 'update', () => { reports++; }, () =>
        afterRead(tx.appToken, 'create', () => { inserts++; }, () =>
          afterRead(tx.appAuditLog, 'create', overlap, () => operation(tx)))), ...options);
    try {
      pending = await fetchAda(box, have);
      reply = await retry;
    } finally { prisma.$transaction = transact; }

    assert.deepEqual([inserts, audits, reports], [1, 1, 1]);
    const seat = reply.seats.find(row => row.id === ada.id);
    assert.deepEqual([seat.tokenId, seat.expiresAt, seat.problem], [held.tokenId, tokenExpiresAt, undefined]);
    assert.ok(seat.token === undefined);
    assert.ok(pending.token && new Date(pending.expiresAt) > tokenExpiresAt);
    const live = await prisma.appToken.findMany({ where: { runnerId: reply.runner.id, userId: ada.userId, isRevoked: false },
      orderBy: { createdAt: 'asc' }, select: { id: true, tokenExpiresAt: true } });
    assert.deepEqual(live, [{ id: held.tokenId, tokenExpiresAt }, { id: pending.tokenId, tokenExpiresAt: new Date(pending.expiresAt) }]);
    assert.equal(await me(newer.token), 401);
    assert.equal(await me(held.token), 200);
    assert.equal(await me(pending.token), 200);
    assert.equal(await me(held.token), 401);
  });

  for (const kind of ['trial', 'personal', 'company']) for (const late of [true, false]) {
    await t.test(`${kind} runner: preserve a longer renewal through a retry when the reply is ${late ? 'late' : 'lost'}`, async t => {
      const trial = kind === 'trial' ? await trialAtCheckout(t) : null;
      const box = trial ?? (kind === 'personal' ? await personalBox() : await company('pending renewal'));
      if (!trial) t.after(() => post(goodbyeRoute.POST, box.credential, {}));
      const held = trial ?? await fetchAda(box);
      const deadline = trial ? (await trial.start()).run.leaseUntil.getTime() - 1000 : Date.now() + 60_000;
      await prisma.appToken.update({ where: { id: held.tokenId }, data: { tokenExpiresAt: new Date(deadline) } });
      const have = [held.tokenId];
      const pending = await fetchAda(box, have);
      const current = async now => {
        const clock = renewalClock(now);
        const reply = await loadRunners(clock, loadTokens(clock)).fetchSeats(box.credential, have);
        return reply.seats.find(row => row.id === ada.id);
      };
      const transact = prisma.$transaction;
      let inserts = 0, audits = 0, retry;
      prisma.$transaction = (operation, ...options) => transact.call(prisma, tx =>
        afterRead(tx.appToken, 'create', ({ data }) => { if (data.userId === ada.userId) inserts++; }, () =>
          afterRead(tx.appAuditLog, 'create', ({ data }) => { if (data.details.serviceUserId === ada.userId) audits++; },
            () => operation(tx))), ...options);
      try { retry = await current(deadline - 7000); } finally { prisma.$transaction = transact; }
      assert.deepEqual([inserts, audits], [0, 0]);
      assert.deepEqual([retry.tokenId, retry.expiresAt, retry.problem], [held.tokenId, new Date(deadline), undefined]);
      assert.ok(retry.token === undefined);
      assert.equal(await me(held.token), 200);
      const saved = await prisma.appToken.findUniqueOrThrow({ where: { id: pending.tokenId } });
      assert.deepEqual([saved.isRevoked, saved.tokenExpiresAt.toISOString()], [false, pending.expiresAt]);
      if (late) {
        assert.equal(await me(pending.token), 200);
        assert.equal(await me(held.token), 401);
      } else {
        const fresh = await current(deadline);
        assert.ok(fresh.token && fresh.tokenId !== pending.tokenId);
        const auth = timedMiddleware(() => deadline);
        assert.equal((await authenticateToken(auth, fresh.token)).success, true);
        assert.equal((await authenticateToken(auth, pending.token)).error?.code, 'invalid_token');
      }
    });
  }

  for (const kind of ['trial', 'personal', 'company']) {
    const stamps = kind === 'trial' ? [null] : [null, 0, 1];
    const timings = [...stamps.map(stamp => ({ stamp, selected: false })), ...[0, 1].map(stamp => ({ stamp, selected: true }))];
    for (const { stamp, selected } of timings) for (const scenario of selected ? ['expired ID', 'empty list'] : [
      'expired ID', 'empty list', 'lost history', 'already adopted', 'first use wins', 'retry wins',
      ...(stamp === null ? ['before expiry', 'later adopted', 'report fails'] : ['missing predecessor']),
      ...(kind === 'trial' ? [] : ['retirement timeout', 'late retirement timeout']),
    ]) await t.test(
      `${kind} runner: a retry when both renewal replies may be lost (${scenario}${stamp === null ? '' : `, ${selected ? 'selected' : 'issued'} at deadline + ${stamp} ms`})`, async t => {
      const trial = kind === 'trial' ? await trialAtCheckout(t) : null;
      const { box, held, have, deadline, runnerId } = trial
        ? { box: trial, held: trial, have: [trial.tokenId], deadline: (await trial.start()).run.leaseUntil.getTime() - 1000, runnerId: trial.runnerId }
        : await ordinaryRenewal(t, kind);
      if (trial) {
        await prisma.appToken.update({ where: { id: held.tokenId }, data: { tokenExpiresAt: new Date(deadline) } });
        if (scenario === 'empty list') await prisma.agentRun.updateMany({ where: { runnerId }, data: { state: 'waiting' } });
      }
      const use = (seat, at) => authenticateToken(timedMiddleware(() => at), seat.token);
      if (scenario === 'before expiry') assert.equal((await use(held, Date.now())).success, true);
      const firstUseAt = deadline + (stamp ?? -1);
      let pending;
      if (stamp === null) pending = await fetchAda(box, have);
      else {
        const selection = selected ? firstUseAt : deadline - 1;
        const service = loadRunners(renewalClock(selection), loadTokens(renewalClock(selection, firstUseAt)));
        pending = (await service.fetchSeats(box.credential, have)).seats.find(row => row.id === ada.id);
        const saved = await prisma.appToken.findUniqueOrThrow({ where: { id: pending.tokenId }, select: { createdAt: true } });
        assert.equal(saved.createdAt.getTime(), firstUseAt);
        assert.equal(pending.expiresAt.getTime(), selection + 30 * 86_400_000);
      }
      if (scenario === 'already adopted') assert.equal((await use(pending, firstUseAt)).success, true);
      if (scenario === 'retirement timeout') assert.equal((await startTimeout(() => use(pending, firstUseAt))).success, true);
      const poll = (offset, ids, report, client) => {
        const clock = renewalClock(deadline + offset);
        return loadRunners(clock, loadTokens(clock), client).fetchSeats(box.credential, ids, report);
      };
      if (scenario === 'before expiry') {
        const missing = poll(-100, []);
        if (trial) await refuses(missing, 'handoff_unavailable', 503);
        else {
          const seat = (await missing).seats.find(row => row.id === ada.id);
          assert.deepEqual([seat.tokenId, seat.expiresAt, 'token' in seat, seat.problem], [null, null, false, 'handoff_unavailable']);
        }
        assert.equal((await use(held, deadline - 50)).success, true);
      }
      const lost = (await poll(100, have)).seats.find(row => row.id === ada.id);
      assert.ok(lost.token && lost.tokenId !== pending.tokenId && lost.expiresAt > new Date(pending.expiresAt));
      if (scenario === 'late retirement timeout') {
        assert.equal((await prisma.appToken.findUniqueOrThrow({ where: { id: held.tokenId } })).isRevoked, true);
        assert.equal((await startTimeout(() => use(pending, deadline + 150))).success, true);
        assert.deepEqual((await prisma.appToken.findUniqueOrThrow({ where: { id: pending.tokenId } })).updatedAt, new Date(deadline + 150));
      }
      if (scenario === 'later adopted') assert.equal((await use(lost, deadline + 150)).success, true);
      if (scenario === 'lost history') {
        const removed = await prisma.appAuditLog.deleteMany({ where: { workspaceId: 'lv', action: 'agent_token.created',
          details: { path: ['tokenId'], equals: pending.tokenId } } });
        assert.equal(removed.count, 1);
      }
      if (scenario === 'missing predecessor') await prisma.appToken.delete({ where: { id: held.tokenId } });
      const ids = scenario === 'expired ID' ? have : scenario === 'empty list' || stamp !== null ? [] : have.filter(id => id !== held.tokenId);
      const interrupted = new Error('recovery report interrupted');
      let reports = 0;
      const client = prisma.$extends({ query: { agentRunner: { async update({ args, query }) {
        const result = await query(args);
        reports++;
        if (scenario === 'report fails') throw interrupted;
        return result;
      } } } });
      const retry = async () => {
        const reply = await poll(250, ids, { state: 'working' }, client);
        if (trial) assert.deepEqual(Array.from(reply.seats, row => row.id), [ada.id]);
        if (kind === 'company') assert.ok(reply.seats.find(row => row.id === ben.id).tokenId);
        return reply.seats.find(row => row.id === ada.id);
      };
      const live = () => prisma.appToken.findMany({ where: { runnerId, userId: ada.userId, isRevoked: false },
        orderBy: { createdAt: 'asc' }, select: { id: true, tokenExpiresAt: true } });
      const survivor = { id: lost.tokenId, tokenExpiresAt: new Date(lost.expiresAt) };
      if (scenario === 'report fails') {
        await assert.rejects(retry(), error => error === interrupted);
        assert.equal(reports, 1);
        assert.deepEqual(await live(), [survivor]);
        assert.equal((await use(lost, deadline + 300)).success, true);
        return;
      }
      const defer = ['lost history', 'missing predecessor', 'already adopted', 'first use wins', 'retirement timeout', 'late retirement timeout'].includes(scenario);
      const recover = () => defer && trial ? refuses(retry(), 'handoff_unavailable', 503) : retry();
      let fresh;
      if (scenario === 'first use wins' || scenario === 'retry wins') {
        const firstUse = scenario === 'first use wins';
        const adopt = () => use(pending, deadline + (firstUse ? 200 : 260));
        const transact = prisma.$transaction;
        let waiting;
        prisma.$transaction = (operation, ...options) => {
          if (options[0]?.isolationLevel === 'RepeatableRead') return transact.call(prisma, operation, ...options);
          prisma.$transaction = transact;
          return transact.call(prisma, async tx => {
            const result = await operation(tx);
            waiting = firstUse ? recover() : adopt();
            assert.ok(await waitsFor('AppToken'));
            return result;
          }, ...options);
        };
        try {
          const first = await (firstUse ? adopt() : recover());
          const second = await waiting;
          assert.equal((firstUse ? first : second).success, firstUse);
          fresh = firstUse ? second : first;
        } finally { prisma.$transaction = transact; }
      } else fresh = await recover();
      // Only a company runner has another connected seat when this retry is refused.
      const refused = kind === 'personal' && defer;
      assert.equal(reports, refused ? 0 : 1);
      if (refused) assert.equal((await prisma.agentRunner.findUniqueOrThrow({ where: { id: runnerId } })).state, null);
      if (defer) {
        if (!trial) assert.deepEqual([fresh.tokenId, fresh.expiresAt, 'token' in fresh, fresh.problem], [null, null, false, 'handoff_unavailable']);
        assert.deepEqual(await live(), [{ id: pending.tokenId, tokenExpiresAt: new Date(pending.expiresAt) }, survivor]);
        assert.equal((await use(pending, deadline + 300)).success, true);
      } else {
        assert.ok(fresh.token && !fresh.problem && ![held.tokenId, pending.tokenId, lost.tokenId].includes(fresh.tokenId));
        assert.equal(fresh.expiresAt.getTime(), deadline + 250 + 30 * 86_400_000);
        assert.deepEqual(await live(), [survivor, { id: fresh.tokenId, tokenExpiresAt: new Date(fresh.expiresAt) }]);
        assert.equal((await use(pending, deadline + 300)).error?.code, 'invalid_token');
      }
      assert.equal((await use(lost, deadline + 350)).success, true);
      if (!defer) {
        assert.equal((await use(fresh, deadline + 400)).success, true);
        assert.equal((await use(lost, deadline + 450)).error?.code, 'invalid_token');
      }
    });
  }

  // Advance the clock after the issuer's last callback, before Prisma finishes the transaction.
  const atCommit = async (advance, operation) => {
    const transact = prisma.$transaction;
    prisma.$transaction = (write, ...options) => transact.call(prisma, async tx => {
      if (options[0]?.isolationLevel === 'RepeatableRead') return write(tx);
      try { return await write(tx); } finally { advance(); }
    }, ...options);
    try { return await operation(); } finally { prisma.$transaction = transact; }
  };

  for (const kind of ['personal', 'company']) {
    for (const retry of ['empty', 'tied', 'newer held']) await t.test(
      `${kind} runner: a connection used before the upgrade survives a retry (${retry})`, async t => {
      const { box, held, have, deadline, runnerId } = await ordinaryRenewal(t, kind);
      assert.equal((await authenticateToken(loadMiddleware(Date), held.token)).success, true);
      await prisma.$executeRaw`UPDATE "AppToken" SET "updatedAt" = "createdAt" WHERE id = ${held.tokenId}`;
      assert.equal(await prisma.$executeRaw`UPDATE "AppAuditLog" SET details = details - 'renewal'
        WHERE action = 'agent_token.created' AND details->>'tokenId' = ${held.tokenId}`, 1);
      const ids = have.filter(id => id !== held.tokenId);
      const pending = await fetchAda(box, ids);
      const expiresAt = retry === 'empty' ? new Date(pending.expiresAt) : new Date(retry === 'tied' ? deadline : deadline + 500);
      if (retry !== 'empty') await setPendingDeadline(pending.tokenId, expiresAt);
      if (retry === 'newer held') ids.push(pending.tokenId);
      const reply = await fetchAda(box, ids);
      assert.deepEqual([reply.tokenId, reply.expiresAt, reply.problem, 'token' in reply], retry === 'newer held'
        ? [pending.tokenId, expiresAt.toISOString(), undefined, false] : [null, null, 'handoff_unavailable', false]);
      assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId, userId: ada.userId, isRevoked: false },
        orderBy: { createdAt: 'asc' }, select: { id: true, tokenExpiresAt: true } }), [
        { id: held.tokenId, tokenExpiresAt: new Date(deadline) }, { id: pending.tokenId, tokenExpiresAt: expiresAt },
      ]);
      assert.equal(await me(held.token), 200);
      assert.equal(await me(pending.token), 200);
      assert.equal(await me(held.token), 401);
    });

    for (const firstUse of ['normal', 'startup timeout', 'rollback']) await t.test(
      `${kind} runner: an empty retry protects the first connection in use until replacement adoption (${firstUse})`, async t => {
      const box = kind === 'personal' ? await personalBox() : await company('initial adoption');
      t.after(() => post(goodbyeRoute.POST, box.credential, {}));
      const start = Date.now();
      const poll = async (offset, client) => {
        const clock = renewalClock(start + offset);
        const result = await loadRunners(clock, loadTokens(clock), client).fetchSeats(box.credential, [], client ? { state: 'working' } : {});
        return result.seats.find(row => row.id === ada.id);
      };
      const first = await poll(0);
      const use = () => me(first.token);
      if (firstUse === 'rollback') {
        const transact = prisma.$transaction;
        let recorded;
        prisma.$transaction = operation => transact.call(prisma, async tx => {
          await operation(tx);
          recorded = (await tx.appToken.findUniqueOrThrow({ where: { id: first.tokenId } })).updatedAt;
          throw new Error('first use rolled back');
        });
        try { assert.equal(await use(), 200); } finally { prisma.$transaction = transact; }
        assert.ok(recorded.getTime() > start);
      } else assert.equal(await (firstUse === 'startup timeout' ? startTimeout(use) : use()), 200);
      const pending = await poll(100);
      assert.ok(pending.expiresAt > first.expiresAt);
      const interrupted = new Error('report failed');
      const client = prisma.$extends({ query: { agentRunner: { update() { throw interrupted; } } } });
      // Let the contact update come due even if no seat can accept the state.
      await assert.rejects(poll(60_200, client), error => error === interrupted);
      const retry = await poll(60_300);
      assert.deepEqual([retry.tokenId, retry.expiresAt, retry.problem], [null, null, 'handoff_unavailable']);
      assert.deepEqual(await prisma.appToken.findMany({ where: { id: { in: [first.tokenId, pending.tokenId] }, isRevoked: false },
        orderBy: { createdAt: 'asc' }, select: { id: true, tokenExpiresAt: true } }),
        [first, pending].map(row => ({ id: row.tokenId, tokenExpiresAt: new Date(row.expiresAt) })));
      assert.equal(await me(first.token), 200);
      assert.equal(await me(pending.token), 200);
      assert.equal(await me(first.token), 401);
    });

    await t.test(`${kind} runner: empty polls before expiry keep the newest unused reply`, async t => {
      const { box, deadline } = await ordinaryRenewal(t, kind);
      const poll = async at => {
        const clock = renewalClock(at);
        const reply = await loadRunners(clock, loadTokens(clock)).fetchSeats(box.credential, []);
        return reply.seats.find(row => row.id === ada.id);
      };
      const first = await poll(deadline - 300);
      const second = await poll(deadline - 200);
      const fresh = await poll(deadline - 100);
      assert.ok(first.token && second.token && fresh.token);
      const auth = timedMiddleware(() => deadline - 50);
      assert.equal((await authenticateToken(auth, first.token)).error?.code, 'invalid_token');
      assert.equal((await authenticateToken(auth, second.token)).success, true);
      assert.equal((await authenticateToken(auth, fresh.token)).success, true);
      assert.equal((await authenticateToken(auth, second.token)).error?.code, 'invalid_token');
    });

    for (const claim of ['empty', 'expired']) for (const phase of ['at commit', 'after delivery']) await t.test(
      `${kind} runner: a clock reversal ${phase} cannot revive an expired predecessor (${claim} claim)`, async t => {
      const { box, have, held, deadline, renew, runnerId } = await ordinaryRenewal(t, kind);
      const expired = await renew();
      const expiry = deadline - 1000;
      await prisma.appToken.update({ where: { id: expired.tokenId }, data: { tokenExpiresAt: new Date(expiry) } });
      const other = have.filter(id => id !== held.tokenId);
      let now = expiry + 1;
      class Clock extends Date {
        constructor(value = now) { super(value); }
        static now() { return now; }
      }
      const service = loadRunners(Clock, loadTokens(Clock));
      const poll = async ids => (await service.fetchSeats(box.credential, [...other, ...ids])).seats.find(row => row.id === ada.id);
      const reverse = () => { now = expiry - 100; };
      const issue = () => poll(claim === 'empty' ? [] : [expired.tokenId]);
      const fresh = phase === 'at commit' ? await atCommit(reverse, issue) : await issue();
      if (phase === 'after delivery') reverse();
      assert.equal(now, expiry - 100);
      assert.ok(fresh.token);
      assert.equal(fresh.expiresAt.getTime(), expiry + 1 + 30 * 86_400_000);
      const auth = timedMiddleware(() => now);
      const delayed = () => authenticateToken(auth, expired.token);
      assert.equal((await startTimeout(delayed)).error?.code, 'token_expired');
      assert.equal((await delayed()).error?.code, 'token_expired');
      assert.equal((await authenticateToken(auth, held.token)).success, true);
      const retry = await poll([expired.tokenId]);
      assert.deepEqual([retry.tokenId, retry.expiresAt, retry.token, retry.problem], [null, null, undefined, 'handoff_unavailable']);
      const working = await poll([held.tokenId, expired.tokenId]);
      assert.deepEqual([working.tokenId, working.expiresAt, working.token, working.problem], [held.tokenId, new Date(deadline), undefined, undefined]);
      assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId, userId: ada.userId, isRevoked: false },
        orderBy: { createdAt: 'asc' }, select: { id: true, tokenExpiresAt: true } }), [
        { id: held.tokenId, tokenExpiresAt: new Date(deadline) },
        { id: expired.tokenId, tokenExpiresAt: new Date(expiry) },
        { id: fresh.tokenId, tokenExpiresAt: new Date(fresh.expiresAt) },
      ]);
      now = expiry + 1;
      assert.equal((await delayed()).error?.code, 'token_expired');
      assert.equal((await authenticateToken(auth, fresh.token)).success, true);
      assert.equal((await delayed()).error?.code, 'invalid_token');
      assert.equal((await authenticateToken(auth, held.token)).error?.code, 'invalid_token');
    });

    await t.test(`${kind} runner: a replacement issued during reporting keeps a cached predecessor expired`, async t => {
      const { box, have, held, deadline } = await ordinaryRenewal(t, kind);
      const clock = renewalClock(deadline - 8 * 86_400_000);
      const auth = loadMiddleware(clock);
      const previous = () => authenticateToken(auth, held.token);
      assert.equal((await previous()).success, true);
      const service = loadRunners(clock, loadTokens(clock));
      const later = renewalClock(deadline + 1);
      const successor = loadRunners(later, loadTokens(later));
      let fresh;
      const transact = prisma.$transaction;
      const reply = await afterRead(prisma, '$transaction', async (_, options) => {
        if (options?.isolationLevel === 'RepeatableRead') return;
        prisma.$transaction = transact;
        fresh = (await successor.fetchSeats(box.credential, have)).seats.find(row => row.id === ada.id);
      }, () => service.fetchSeats(box.credential, have, { state: 'working' }));
      assert.ok(fresh.token);
      for (const result of [reply, await service.fetchSeats(box.credential, have)]) {
        const seat = result.seats.find(row => row.id === ada.id);
        assert.deepEqual([seat.tokenId, seat.expiresAt, seat.token, seat.problem], [null, null, undefined, 'handoff_unavailable']);
        if (kind === 'company') assert.ok(have.includes(result.seats.find(row => row.id === ben.id).tokenId));
      }
      assert.equal((await service.fetchedBy(prisma, [ada.userId])).get(ada.userId).state, 'held');
      assert.equal((await previous()).error?.code, 'token_expired');
      assert.equal((await authenticateToken(auth, fresh.token)).success, true);
      assert.equal((await previous()).error?.code, 'invalid_token');
    });
  }

  for (const failure of ['finish', 'report']) {
    await t.test(`trial: pending renewal survives expiry at commit before late ${failure}`, async t => {
      const { credential, runnerId, tokenId, start, refresh } = await trialAtCheckout(t);
      const { run } = await start();
      const deadline = run.leaseUntil.getTime() - 1000;
      await prisma.appToken.update({ where: { id: tokenId }, data: { tokenExpiresAt: new Date(deadline) } });
      const [, renewal] = await refresh();
      const [replacement] = renewal.seats;
      let now = deadline - 1;
      class Clock extends Date {
        constructor(value = now) { super(value); }
        static now() { return now; }
      }
      const issuer = loadTokens(Clock);
      const transact = prisma.$transaction;
      const interrupted = new Error('state report interrupted');
      const retry = loadRunners(Clock, { createAgentToken: async input => {
        try { return await atCommit(() => { now = deadline; }, () => issuer.createAgentToken(input)); }
        finally {
          if (failure === 'report') prisma.$transaction = async () => { throw interrupted; };
          else await prisma.agentRun.update({ where: { id: run.id }, data: { state: 'finished', endedAt: new Date(now) } });
        }
      } });
      try {
        const pending = retry.fetchSeats(credential, [tokenId], { state: 'working' });
        if (failure === 'report') await assert.rejects(pending, error => error === interrupted);
        else assert.equal((await pending).seats.length, 0);
      } finally { prisma.$transaction = transact; }
      assert.equal(now, deadline);
      const active = await prisma.appToken.findMany({ where: { runnerId, isRevoked: false, tokenExpiresAt: { gt: new Date(now) } },
        select: { id: true, tokenExpiresAt: true } });
      assert.equal(active.length, 1);
      assert.equal(active[0].id, replacement.tokenId);
      assert.equal(active[0].tokenExpiresAt.toISOString(), replacement.expiresAt);
      assert.equal((await authenticateToken(timedMiddleware(() => now), replacement.token)).success, true);
    });
  }

  for (const kind of ['personal', 'company']) {
    await t.test(`${kind} runner: pending renewal survives expiry at commit`, async t => {
      const { box, have, deadline, renew } = await ordinaryRenewal(t, kind);
      const replacement = await renew();
      let now = deadline - 1;
      const retry = loadRunners(class extends Date { constructor(value = now) { super(value); } });
      const reply = await atCommit(() => { now = deadline; }, () => retry.fetchSeats(box.credential, have));
      const seat = reply.seats.find(row => row.id === ada.id);
      assert.equal(now, deadline);
      assert.equal((await authenticateToken(timedMiddleware(() => now), replacement.token)).success, true);
      assert.deepEqual([seat.tokenId, seat.expiresAt, seat.problem], [null, null, 'handoff_unavailable']);
    });
  }

  for (const kind of ['personal', 'company', 'running trial', 'waiting trial']) {
    const trial = kind === 'running trial' || kind === 'waiting trial';
    for (const claim of ['revoked', 'missing']) for (const phase of ['audit clock correction', 'report', 'failed report']) await t.test(
      `${kind}: ${phase} with a ${claim} ID preserves the later deadline and reports once`, async t => {
      const box = trial ? await trialAtCheckout(t) : kind === 'personal' ? await personalBox() : await company('audit expiry');
      if (!trial) t.after(() => post(goodbyeRoute.POST, box.credential, {}));
      const run = trial ? (await box.start()).run : null;
      if (kind === 'waiting trial') await prisma.agentRun.update({ where: { id: run.id }, data: { state: 'waiting' } });
      const previous = trial ? box : await fetchAda(box);
      const [, initial] = await ask(box.credential);
      const held = initial.seats.find(row => row.id === ada.id);
      assert.equal(await me(held.token), 200);
      assert.equal(await me(previous.token), 401);
      const deadline = run ? run.leaseUntil.getTime() - 1000 : Date.now() + 86_400_000;
      const newestExpiresFirst = !trial && claim === 'missing';
      const expiring = newestExpiresFirst ? await fetchAda(box) : held;
      await prisma.appToken.update({ where: { id: expiring.tokenId }, data: { tokenExpiresAt: new Date(deadline) } });
      const have = initial.seats.map(row => row.tokenId);
      const survivor = newestExpiresFirst ? held : await fetchAda(box, have);
      const audit = phase === 'audit clock correction';
      const later = audit ? new Date(deadline + 10) : new Date(survivor.expiresAt);
      if (audit) await prisma.appToken.update({ where: { id: survivor.tokenId }, data: { tokenExpiresAt: later } });
      assert.ok(later.getTime() > deadline);
      if (claim === 'revoked') have[have.indexOf(held.tokenId)] = previous.tokenId;
      if (claim === 'missing') have.length = 0;
      let now = deadline - 1, reports = 0, audits = 0, rolledBackId;
      class Clock extends Date {
        constructor(value = now) { super(value); }
        static now() { return now; }
      }
      const retry = loadRunners(Clock, loadTokens(Clock));
      const transact = prisma.$transaction;
      const interrupted = new Error('state report interrupted');
      const report = () => {
        reports++;
        if (!audit) now = deadline;
        if (phase === 'failed report') throw interrupted;
        assert.equal(audits, audit ? 1 : 0);
      };
      prisma.$transaction = (operation, ...options) => transact.call(prisma, tx =>
        afterRead(tx.appToken, 'updateManyAndReturn', ({ where }) => {
          if (audit && where.id.in.includes(survivor.tokenId)) now = later.getTime();
        }, () => afterRead(tx.appAuditLog, 'create', ({ data }) => {
          if (data.action !== 'agent_token.created' || data.details.serviceUserId !== ada.userId) return;
          if (++audits === 1 && audit) {
            assert.equal(now, later.getTime());
            rolledBackId = data.details.tokenId;
            now = deadline;
          }
        }, () => afterRead(tx.agentRunner, 'update', report, () => operation(tx)))), ...options);
      const poll = () => retry.fetchSeats(box.credential, have, { state: 'working' });
      let reply;
      try {
        if (phase === 'failed report') {
          await assert.rejects(atCommit(() => { if (audits) now = deadline; }, poll), error => error === interrupted);
        } else reply = await poll();
      } finally { prisma.$transaction = transact; }
      assert.equal(now, deadline);
      assert.equal(reports, 1);
      if (audit) {
        assert.ok(rolledBackId);
        assert.equal(await prisma.appToken.count({ where: { id: rolledBackId } }), 0);
      }
      if (phase === 'failed report') {
        assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId: initial.runner.id, userId: ada.userId, isRevoked: false },
          orderBy: { tokenExpiresAt: 'asc' }, select: { id: true, tokenExpiresAt: true } }), [
          { id: expiring.tokenId, tokenExpiresAt: new Date(deadline) }, { id: survivor.tokenId, tokenExpiresAt: later },
        ]);
        assert.equal(audits, 0);
      } else {
        const state = (await prisma.agentRunner.findUniqueOrThrow({ where: { id: reply.runner.id } })).state;
        assert.equal(state, kind === 'personal' ? null : 'working');
      }
      const saved = await prisma.appToken.findUniqueOrThrow({ where: { id: survivor.tokenId }, select: { isRevoked: true, tokenExpiresAt: true } });
      assert.deepEqual(saved, { isRevoked: false, tokenExpiresAt: later });
      const auth = timedMiddleware(() => now);
      assert.equal((await authenticateToken(auth, expiring.token)).error?.code, 'invalid_token');
      assert.equal((await authenticateToken(auth, survivor.token)).success, true);
      reply ??= await retry.fetchSeats(box.credential, have);
      if (kind === 'company') {
        const other = reply.seats.find(row => row.id === ben.id);
        assert.ok(other.tokenId && !other.problem && (other.token || have.includes(other.tokenId)));
      }
      const seat = reply.seats.find(row => row.id === ada.id);
      if (trial || phase === 'failed report') {
        assert.ok(seat.token && seat.tokenId !== survivor.tokenId && seat.expiresAt >= later);
        assert.equal(seat.expiresAt.getTime(), deadline + 30 * 86_400_000);
        assert.equal((await authenticateToken(auth, seat.token)).success, true);
        assert.equal((await authenticateToken(auth, survivor.token)).error?.code, 'invalid_token');
      } else {
        assert.ok(seat.token === undefined);
        assert.deepEqual([seat.tokenId, seat.expiresAt, seat.problem], [null, null, 'handoff_unavailable']);
      }
    });
  }

  for (const kind of ['personal', 'company']) {
    await t.test(`${kind} runner: retries that read the original before and after adoption preserve the working renewal`, async t => {
      const { box, have, held, renew } = await ordinaryRenewal(t, kind);
      let adopted;
      const delayed = loadRunners(Date, { createAgentToken: async input => {
        adopted = await renew();
        assert.equal(await me(adopted.token), 200);
        return matchingDeadlineIssuer(adopted.expiresAt).createAgentToken(input);
      } });
      const late = (await delayed.fetchSeats(box.credential, have)).seats.find(row => row.id === ada.id);
      assert.equal(late.expiresAt.toISOString(), adopted.expiresAt);
      assert.equal(await me(held.token), 401);
      assert.equal(await me(adopted.token), 200);
      const retry = await renew();
      assert.equal(await me(late.token), 401);
      assert.equal(await me(adopted.token), 200);
      assert.equal(await me(retry.token), 200);
      assert.equal(await me(adopted.token), 401);
    });

    for (const used of ['earlier', 'later', 'both']) for (const stale of [true, false]) await t.test(
      `${kind} runner: tied deadlines keep adopted renewals after a failed report (${used}, ${stale ? 'expired ID' : 'empty list'})`, async t => {
      const { box, have, deadline, runnerId } = await ordinaryRenewal(t, kind);
      const retry = async (offset, ids, issuer, client) => {
        const clock = renewalClock(deadline + offset);
        const service = loadRunners(clock, issuer ?? loadTokens(clock), client);
        const reply = await service.fetchSeats(box.credential, ids, client ? { state: 'working' } : {});
        return reply.seats.find(row => row.id === ada.id);
      };
      const earlier = await retry(-1, have);
      const later = await retry(100, have, matchingDeadlineIssuer(earlier.expiresAt, renewalClock(deadline + 100)));
      assert.equal(earlier.expiresAt.getTime(), later.expiresAt.getTime());
      const use = (seat, offset) => authenticateToken(timedMiddleware(() => deadline + offset), seat.token);
      if (used !== 'later') assert.equal((await use(earlier, 150)).success, true);
      if (used !== 'earlier') assert.equal((await startTimeout(() => use(later, 200))).success, true);

      const interrupted = new Error('state report interrupted');
      let reports = 0;
      const client = prisma.$extends({ query: { agentRunner: { async update({ args, query }) {
        await query(args);
        reports++;
        throw interrupted;
      } } } });
      // An empty personal retry writes only when its heartbeat is due.
      await assert.rejects(retry(60_250, stale ? have : [], null, client), error => error === interrupted);
      assert.equal(reports, 1);
      const live = await prisma.appToken.findMany({ where: { runnerId, userId: ada.userId, isRevoked: false,
        tokenExpiresAt: { gt: new Date(deadline + 60_250) } }, select: { id: true } });
      const adopted = used === 'both' ? [earlier, later] : [used === 'earlier' ? earlier : later];
      for (const seat of adopted) {
        assert.ok(live.some(row => row.id === seat.tokenId));
        assert.equal((await use(seat, 60_300)).success, true);
      }
    });

    for (const winner of ['adoption', 'pruning']) await t.test(`${kind} runner: ${winner} commits first during an overlapping retry with equal deadlines`, async t => {
      const { held, renew, deadline } = await ordinaryRenewal(t, kind);
      const replacement = await renew();
      await setPendingDeadline(replacement.tokenId, new Date(deadline));
      const adopt = () => me(replacement.token);
      const adoption = winner === 'adoption';
      const transact = prisma.$transaction;
      let pending;
      prisma.$transaction = (operation, ...options) => {
        if (options[0]?.isolationLevel === 'RepeatableRead') return transact.call(prisma, operation, ...options);
        prisma.$transaction = transact;
        return transact.call(prisma, async tx => {
          const result = await operation(tx);
          pending = adoption ? renew() : adopt();
          assert.ok(await waitsFor('AppToken'));
          return result;
        }, ...options);
      };
      try {
        const first = await (adoption ? adopt() : renew());
        const second = await pending;
        assert.equal(adoption ? first : second, adoption ? 200 : 401);
        assert.equal(await me(held.token), adoption ? 401 : 200);
        assert.equal(await me(replacement.token), adoption ? 200 : 401);
        assert.equal(await me((adoption ? second : first).token), 200);
        assert.equal(await me(held.token), 401);
        assert.equal(await me(replacement.token), 401);
      } finally { prisma.$transaction = transact; }
    });

    await t.test(`${kind} runner: startup and commit failures allow a valid first or already adopted token`, async t => {
      const box = kind === 'personal' ? await personalBox() : await company('first use');
      t.after(() => post(goodbyeRoute.POST, box.credential, {}));
      const check = async ({ token, tokenId }, usedAt) => {
        let now = Date.now() + 1000;
        const expected = usedAt ?? new Date(now);
        const auth = timedMiddleware(() => now);
        const attempt = () => authenticateToken(auth, token);
        const timestamp = async () => (await prisma.appToken.findUniqueOrThrow({
          where: { id: tokenId }, select: { updatedAt: true },
        })).updatedAt;
        assert.equal((await startTimeout(attempt)).success, true);
        assert.deepEqual(await timestamp(), expected);
        now += 250;
        let completed = false;
        const result = await afterRead(prisma, '$transaction', () => {
          completed = true;
          throw new Error('commit interrupted');
        }, attempt);
        assert.ok(completed);
        assert.equal(result.success, true);
        assert.deepEqual(await timestamp(), expected);
      };
      const first = await fetchAda(box);
      await check(first);
      await prisma.appToken.update({ where: { id: first.tokenId }, data: { tokenExpiresAt: new Date(Date.now() + 86_400_000) } });
      const replacement = await fetchAda(box, [first.tokenId]);
      const where = { id: replacement.tokenId };
      // A concurrent use won while the retirement transaction was waiting to start.
      const winner = new Date(Date.now() + 5_000);
      const attempt = () => authenticateToken(loadMiddleware(Date), replacement.token);
      const recorded = () => prisma.appToken.update({ where, data: { updatedAt: winner } });
      assert.equal((await startTimeout(attempt, recorded)).success, true);
      assert.deepEqual((await prisma.appToken.findUniqueOrThrow({ where })).updatedAt, winner);
      assert.equal(await me(replacement.token), 200);
      assert.equal(await me(first.token), 401);
      await check(replacement, winner);
    });
  }

  for (const kind of ['personal', 'company', 'trial']) await t.test(
    `${kind} runner: concurrent first uses keep the winning time and finish retirement`, async t => {
    const trial = kind === 'trial' ? await trialAtCheckout(t) : null;
    const { held, renew } = trial ? { held: trial, renew: () => fetchAda(trial, [trial.tokenId]) } : await ordinaryRenewal(t, kind);
    if (trial) await setPendingDeadline(held.tokenId, new Date(Date.now() + 86_400_000));
    const replacement = await renew();
    const winner = Date.now() + 1000;
    const use = at => authenticateToken(timedMiddleware(() => at), replacement.token);
    const lookup = prisma.appToken.findMany;
    let first;
    const second = await afterRead(prisma.appToken, 'findMany', async () => {
      prisma.appToken.findMany = lookup;
      first = trial ? await use(winner) : await startTimeout(() => use(winner));
    }, () => use(winner + 500));
    assert.deepEqual([first.success, second.success], [true, true]);
    assert.deepEqual((await prisma.appToken.findUniqueOrThrow({ where: { id: replacement.tokenId } })).updatedAt, new Date(winner));
    assert.equal(await me(held.token), 401);
  });

  await t.test('an ordinary first use requires a known validation result', async t => {
    const box = await company('validation');
    t.after(() => post(goodbyeRoute.POST, box.credential, {}));
    const first = await fetchAda(box);
    const transact = prisma.$transaction;
    prisma.$transaction = operation => transact.call(prisma, tx => afterRead(tx.appToken, 'findUnique', () => {
      throw new Error('validation interrupted');
    }, () => operation(tx)));
    try {
      assert.equal(await me(first.token), 500);
      prisma.$transaction = async operation => { await transact.call(prisma, operation); };
      assert.equal(await me(first.token), 401);
    } finally { prisma.$transaction = transact; }
    assert.equal(await me(first.token), 200);
  });

  for (const wait of ['startup', 'account lock']) {
    await t.test(`a trial replacement expires during failed transaction ${wait} at and after its deadline`, async t => {
      const { tokenId, token, start, refresh } = await trialAtCheckout(t);
      await start();
      const original = new Date(Date.now() + 86_400_000);
      await prisma.appToken.update({ where: { id: tokenId }, data: { tokenExpiresAt: original } });
      const [, renewal] = await refresh();
      const [replacement] = renewal.seats;
      const deadline = Date.now() + 60_000;
      await prisma.appToken.update({ where: { id: replacement.tokenId }, data: { tokenExpiresAt: new Date(deadline) } });
      let now;
      const auth = timedMiddleware(() => now);
      const attempt = () => authenticateToken(auth, replacement.token);
      for (const delay of [0, 1]) {
        now = deadline - 1;
        const advance = () => { now = deadline + delay; };
        const result = wait === 'startup' ? await startTimeout(attempt, advance) : await prisma.$transaction(async tx => {
          await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ada.userId} FOR UPDATE`;
          const transact = prisma.$transaction;
          prisma.$transaction = operation => transact.call(prisma, async client => {
            await client.$executeRaw`SET LOCAL lock_timeout = '100ms'`;
            return operation(client);
          }).catch(error => { advance(); throw error; });
          try { return await attempt(); } finally { prisma.$transaction = transact; }
        });
        assert.equal(now, deadline + delay);
        assert.deepEqual([result.error?.statusCode, result.error?.code], [401, delay ? 'token_expired' : 'invalid_token']);
      }
      assert.deepEqual(await prisma.appToken.findUniqueOrThrow({ where: { id: tokenId }, select: { isRevoked: true, tokenExpiresAt: true } }),
        { isRevoked: false, tokenExpiresAt: original });
      now = deadline - 1;
      assert.equal((await attempt()).error?.code, 'invalid_token', 'failed adoption must not cache the shorter replacement');
      assert.equal(await me(token), 200);
    });
  }

  for (const kind of ['personal', 'company', 'trial']) await t.test(
    `${kind} runner: expiry takes precedence over a failed lookup after adoption`, async t => {
    const held = kind === 'trial' ? await trialAtCheckout(t) : (await ordinaryRenewal(t, kind)).held;
    const deadline = Date.now() + 60_000;
    await prisma.appToken.update({ where: { id: held.tokenId }, data: { tokenExpiresAt: new Date(deadline) } });
    let now = deadline - 2;
    const auth = timedMiddleware(() => now);
    const attempt = () => authenticateToken(auth, held.token);
    assert.equal((await attempt()).success, true);
    for (const [offset, status, code] of [[-1, 503, 'temporarily_unavailable'], [0, 401, 'invalid_token'], [1, 401, 'token_expired']]) {
      now = deadline - 2;
      const result = await afterRead(prisma.appToken, 'findFirst', () => {
        now = deadline + offset;
        throw Object.assign(new Error('cached lookup interrupted'), { code: 'P2024' });
      }, attempt);
      assert.equal(now, deadline + offset);
      assert.deepEqual([result.error?.statusCode, result.error?.code], [status, code]);
    }
  });

  for (const lookup of ['runner', 'token']) for (const failed of [false, true]) {
    await t.test(`expiry during a fallback ${lookup} lookup that ${failed ? 'fails' : 'completes'} takes precedence at the deadline`, async t => {
      const trial = lookup === 'runner' ? await trialAtCheckout(t) : null;
      const box = trial ?? await company('fallback');
      if (trial) await trial.start();
      else t.after(() => post(goodbyeRoute.POST, box.credential, {}));
      const held = trial ?? await fetchAda(box);
      await prisma.appToken.update({ where: { id: held.tokenId }, data: { tokenExpiresAt: new Date(Date.now() + 86_400_000) } });
      const replacement = await fetchAda(box, [held.tokenId]);
      const deadline = Date.parse(replacement.expiresAt);
      for (const offset of [-1, 0, 1]) {
        let now = deadline - 2;
        const auth = timedMiddleware(() => now);
        const result = await startTimeout(() => afterRead(trial ? prisma.agentRunner : prisma.appToken, 'findUnique', () => {
          now = deadline + offset;
          if (failed) throw Object.assign(new Error('lookup interrupted'), { code: 'P2024' });
        }, () => authenticateToken(auth, replacement.token)));
        assert.equal(now, deadline + offset);
        if (offset >= 0) assert.deepEqual([result.error?.statusCode, result.error?.code], [401, offset ? 'token_expired' : 'invalid_token']);
        else if (failed) assert.equal(result.error?.code, 'temporarily_unavailable');
        else if (trial) assert.equal(result.error?.code, 'server_error');
        else assert.equal(result.success, true);
      }
      assert.equal(await me(held.token), 200);
    });
  }

  await t.test('a retirement start timeout rechecks the seat, runner, token and deadline', async t => {
    const box = await company('timeout');
    t.after(() => post(goodbyeRoute.POST, box.credential, {}));
    const held = await fetchAda(box);
    await prisma.appToken.update({ where: { id: held.tokenId }, data: { tokenExpiresAt: new Date(Date.now() + 86_400_000) } });
    const replacement = await fetchAda(box, [held.tokenId]);
    const deadline = Date.parse(replacement.expiresAt);
    let now = deadline - 1;
    const auth = timedMiddleware(() => now);
    const attempt = change => startTimeout(() => auth.authenticateAppRequest(new Request('https://collab.test/api', {
      headers: { Authorization: `Bearer ${replacement.token}` },
    })), change);
    assert.equal((await attempt(() => { now = deadline; })).error?.code, 'invalid_token');
    now = deadline - 1;
    assert.equal((await attempt(() => { now = deadline + 1; })).error?.code, 'token_expired');
    now = Date.now();
    const setRunnerSeat = byRunner => prisma.agentSeat.update({ where: { id: ada.id }, data: { byRunner } });
    try {
      assert.equal((await attempt(() => setRunnerSeat(false))).error?.code, 'invalid_token');
    } finally { await setRunnerSeat(true); }
    const disconnect = removedAt => prisma.agentRunner.update({ where: { id: box.id }, data: { removedAt } });
    try {
      assert.equal((await attempt(() => disconnect(new Date()))).success, false);
    } finally { await disconnect(null); }
    const revoke = () => prisma.appToken.update({ where: { id: replacement.tokenId }, data: { isRevoked: true } });
    assert.equal((await attempt(revoke)).error?.code, 'invalid_token');
    assert.equal(await me(held.token), 200);
  });

  for (const kind of ['trial', 'personal', 'company']) for (const lock of ['token', 'account', 'timeout', 'start']) {
    const scenario = lock === 'token' ? 'a failed retirement blocks first use only on a trial and can be retried'
      : lock === 'timeout' ? 'a retirement rolled back at commit blocks only trial adoption and can be retried'
      : lock === 'start' ? 'a timeout starting retirement blocks only trial adoption and can be retried'
      : 'only a trial replacement waits for the locked seat account';
    await t.test(`${kind} runner: ${scenario}`, async t => {
      const trial = kind === 'trial' ? await trialAtCheckout(t) : null;
      const box = trial ?? (kind === 'personal' ? await personalBox() : await company('renewal'));
      if (trial) await trial.start();
      else t.after(() => post(goodbyeRoute.POST, box.credential, {}));
      const held = trial ?? await fetchAda(box);
      await prisma.appToken.update({ where: { id: held.tokenId }, data: { tokenExpiresAt: new Date(Date.now() + 86_400_000) } });
      assert.equal(await me(held.token), 200);
      const replacement = await fetchAda(box, [held.tokenId]);
      assert.notEqual(replacement.tokenId, held.tokenId);

      let retired, timeout;
      const firstUse = lock === 'start' ? await startTimeout(() => seatResponse(replacement.token)) : await prisma.$transaction(async tx => {
        if (lock === 'account') await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ada.userId} FOR UPDATE`;
        if (lock === 'token') await tx.$queryRaw`SELECT id FROM "AppToken" WHERE id = ${held.tokenId} FOR UPDATE`;
        const transact = prisma.$transaction;
        prisma.$transaction = (operation, ...options) => lock === 'timeout' ? transact.call(prisma, async auth => {
          const result = await operation(auth);
          retired = (await auth.appToken.findUniqueOrThrow({ where: { id: held.tokenId } })).isRevoked;
          await new Promise(resolve => setTimeout(resolve, 350));
          return result;
        }, { timeout: 300 }).catch(error => { timeout = error.code; throw error; }) : transact.call(prisma, async auth => {
          await auth.$executeRaw`SET LOCAL lock_timeout = '100ms'`;
          return operation(auth);
        }, ...options);
        try { return await seatResponse(replacement.token); } finally { prisma.$transaction = transact; }
      });
      if (lock === 'timeout') assert.deepEqual([retired, timeout], [true, 'P2028']);
      assert.equal(firstUse.status, trial ? 500 : 200);
      if (trial) assert.deepEqual(await firstUse.json(), { error: 'server_error', error_description: 'Internal server error during authentication' });
      assert.equal(await me(held.token), !trial && lock === 'account' ? 401 : 200);
      assert.equal(await me(replacement.token), 200);
      assert.equal(await me(held.token), 401);
    });
  }

  for (const kind of ['personal', 'company']) {
    for (const stale of [true, false]) for (const outcome of ['lost', 'longer used', 'shorter used', 'missing history']) await t.test(
      `${kind} runner: the second reply expires sooner (${outcome}, ${stale ? 'expired ID' : 'empty list'})`, async t => {
      const { box, have, deadline, runnerId } = await ordinaryRenewal(t, kind);
      const poll = async (offset, ids, issuer) => {
        const clock = renewalClock(deadline + offset);
        const reply = await loadRunners(clock, issuer ?? loadTokens(clock)).fetchSeats(box.credential, ids);
        return reply.seats.find(row => row.id === ada.id);
      };
      const longer = await poll(-40, have);
      const shorter = await poll(80, have, matchingDeadlineIssuer(longer.expiresAt.getTime() - 50, renewalClock(deadline + 80)));
      assert.equal(shorter.expiresAt.getTime(), longer.expiresAt.getTime() - 50);
      const use = (seat, offset) => authenticateToken(timedMiddleware(() => deadline + offset), seat.token);
      if (outcome === 'longer used') assert.equal((await use(longer, 150)).success, true);
      if (outcome === 'shorter used') assert.equal((await startTimeout(() => use(shorter, 150))).success, true);
      if (outcome === 'missing history') {
        const removed = await prisma.appAuditLog.deleteMany({ where: { action: 'agent_token.created',
          details: { path: ['tokenId'], equals: shorter.tokenId } } });
        assert.equal(removed.count, 1);
      }
      const fresh = await poll(210, stale ? have : []);
      const live = await prisma.appToken.findMany({ where: { runnerId, userId: ada.userId, isRevoked: false },
        orderBy: { createdAt: 'asc' }, select: { id: true, tokenExpiresAt: true } });
      const defer = outcome === 'shorter used' || outcome === 'missing history';
      const retained = defer ? shorter : fresh;
      assert.deepEqual(live, [longer, retained].map(row => ({ id: row.tokenId, tokenExpiresAt: new Date(row.expiresAt) })));
      assert.equal((await use(longer, 250)).success, true);
      if (defer) {
        assert.deepEqual([fresh.tokenId, fresh.expiresAt, 'token' in fresh, fresh.problem], [null, null, false, 'handoff_unavailable']);
      } else {
        assert.ok(fresh.token && fresh.tokenId !== shorter.tokenId);
        assert.equal(fresh.expiresAt.getTime(), deadline + 210 + 30 * 86_400_000);
        assert.equal((await use(shorter, 300)).error?.code, 'invalid_token');
      }
      assert.equal((await use(retained, 350)).success, true);
      assert.equal((await use(longer, 400)).error?.code, 'invalid_token');
    });

    for (const adopted of [true, false]) await t.test(
      `${kind} runner: a held original outlasts a shorter ${adopted ? 'adopted' : 'unused'} renewal`, async t => {
      const { box, have, held, deadline } = await ordinaryRenewal(t, kind);
      const clock = renewalClock(deadline - 500);
      const service = loadRunners(clock, matchingDeadlineIssuer(deadline - 50, clock));
      const shorter = (await service.fetchSeats(box.credential, have)).seats.find(row => row.id === ada.id);
      assert.equal(shorter.expiresAt.getTime(), deadline - 50);
      const use = (seat, at = deadline - 100) => authenticateToken(timedMiddleware(() => at), seat.token);
      if (adopted) assert.equal((await startTimeout(() => use(shorter, deadline - 250))).success, true);
      const retry = renewalClock(deadline - 150);
      const reply = await loadRunners(retry, loadTokens(retry)).fetchSeats(box.credential, have);
      const seat = reply.seats.find(row => row.id === ada.id);
      assert.equal((await use(held)).success, true);
      if (adopted) {
        assert.deepEqual([seat.tokenId, seat.expiresAt, 'token' in seat], [held.tokenId, new Date(deadline), false]);
        assert.equal((await use(shorter)).success, true);
      } else {
        assert.equal((await use(shorter)).error?.code, 'invalid_token');
        assert.equal((await use(seat)).success, true);
      }
    });

    for (const change of ['withdrawn', 'expired', 'disconnected']) await t.test(
      `${kind} runner: a new token ${change} after reporting is omitted from the reply`, async t => {
      const { box, have, held, runnerId } = await ordinaryRenewal(t, kind);
      const transact = prisma.$transaction;
      let reports = 0, reply;
      prisma.$transaction = async (operation, ...options) => {
        let reported = false;
        const result = await transact.call(prisma, tx => afterRead(tx.agentRunner, 'update',
          () => { reported = true; reports++; }, () => operation(tx)), ...options);
        if (reported) {
          const { id } = await prisma.appToken.findFirstOrThrow({ where: { runnerId, userId: ada.userId,
            id: { not: held.tokenId }, isRevoked: false }, select: { id: true } });
          if (change === 'disconnected') await runners.runnerGoodbye(box.credential);
          else if (change === 'withdrawn') await prisma.appToken.update({ where: { id }, data: { isRevoked: true, revokedAt: new Date() } });
          else await setPendingDeadline(id, new Date(0));
        }
        return result;
      };
      try { reply = await runners.fetchSeats(box.credential, have, { state: 'working' }); } finally { prisma.$transaction = transact; }
      assert.equal(reports, 1);
      const seat = reply.seats.find(row => row.id === ada.id);
      assert.deepEqual([seat.tokenId, seat.expiresAt, 'token' in seat, seat.problem], [null, null, false, 'handoff_unavailable']);
      assert.equal(await me(held.token), change === 'disconnected' ? 401 : 200);
      if (kind === 'company') {
        const other = reply.seats.find(row => row.id === ben.id);
        if (change === 'disconnected') {
          assert.deepEqual([other.tokenId, other.expiresAt, 'token' in other, other.problem], [null, null, false, 'handoff_unavailable']);
        } else assert.ok(have.includes(other.tokenId) && !('token' in other) && !other.problem);
      }
    });
  }

  await t.test('a separately revoked token cannot follow a seat retired after a project lock wait', async t => {
    const workspaceId = 'queued-retirement', projectId = workspaceId, actorId = ada.ownerId;
    await prisma.workspace.create({ data: { id: workspaceId, name: workspaceId, slug: workspaceId, ownerId: actorId } });
    t.after(() => prisma.workspace.delete({ where: { id: workspaceId } }));
    await prisma.workspaceMember.create({ data: { workspaceId, userId: ben.ownerId } });
    await prisma.project.create({ data: { id: projectId, workspaceId, name: projectId, slug: projectId, issuePrefix: 'QR' } });
    const admit = async (name, kind) => {
      const { credential, code } = await runners.startPairing(name);
      const { runner } = await runners.admitRunner({ workspaceId, actorId, code, kind });
      return { credential, id: runner.id };
    };
    const input = { workspaceId, actorId, projectId, name: 'queued retirement', role: 'developer', byRunner: true, expiresInDays: 30 };
    const { seat } = await seats.createSeat({ ...input, ownerId: ben.ownerId });
    const personal = await admit('owner', 'person'), pool = await admit('old lifetime', 'company');
    await runners.fetchSeats(personal.credential, [], { state: 'paused' });
    const retire = () => seats.retireSeat({ workspaceId, actorId, seatId: seat.id });
    let retirement;
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`agent-seat:${projectId}`}))`;
      retirement = retire();
      assert.ok(await waitsFor('pg_advisory_xact_lock'));
      const reply = await runners.fetchSeats(pool.credential, [], { state: 'working' });
      const { tokenId } = reply.seats.find(row => row.id === seat.id);
      assert.equal(await loadTokens(Date).revokeAgentToken({ workspaceId, actorId, tokenId }), true);
    });
    assert.equal((await retirement).revokedTokens, 0);
    const { seat: replacement } = await seats.createSeat({ ...input, ownerId: ada.ownerId });
    assert.equal(replacement.id, seat.id);
    await runners.renewRunnerTokens({ workspaceId, actorId, runnerId: pool.id });
    await runners.runnerGoodbye(pool.credential);
    const waits = () => prisma.appAuditLog.findMany({ where: { actorId: seat.userId,
      action: { in: ['agent_seat.no_room', 'agent_seat.room_back'] } }, select: { action: true } });
    assert.deepEqual(await waits(), []);
    assert.equal(await seats.noRoomDue(prisma, replacement), null);
    assert.equal(await seats.noRoomDue(prisma, replacement, new Date(), seats.STARTED_MOVE_MS), null);
    const current = await admit('current lifetime', 'company');
    const reply = await runners.fetchSeats(current.credential, [], { state: 'working' });
    const { tokenId } = reply.seats.find(row => row.id === seat.id);
    assert.equal(await loadTokens(Date).revokeAgentToken({ workspaceId, actorId, tokenId }), true);
    await runners.runnerGoodbye(current.credential);
    assert.deepEqual(await waits(), [{ action: 'agent_seat.no_room' }]);
  });

  await t.test('after adoption both waits start at the repeated pause or the final connection loss for each seat', async t => {
    const workspaceId = 'renewal-waits', ownerId = ada.ownerId;
    await prisma.workspace.create({ data: { id: workspaceId, name: workspaceId, slug: workspaceId, ownerId } });
    t.after(() => prisma.workspace.delete({ where: { id: workspaceId } }));
    const make = async name => (await seats.createSeat({ workspaceId, actorId: ownerId, ownerId, projectId: null,
      role: 'developer', name, byRunner: true, expiresInDays: 30 })).seat;
    const idle = await make('idle'), lost = await make('revoked');
    const admit = async kind => {
      const { credential, code } = await runners.startPairing(kind);
      await runners.admitRunner({ workspaceId, actorId: ownerId, code, kind });
      return credential;
    };
    const pool = await admit('company');
    const first = await runners.fetchSeats(pool, [], { state: 'working' });
    const held = first.seats.map(row => row.tokenId);
    const personal = await admit('person');
    let now = Date.now() + 24 * 86_400_000;
    class Clock extends Date {
      constructor(value = now) { super(value); }
      static now() { return now; }
    }
    const issuer = loadTokens(Clock), service = loadRunners(Clock, issuer), auth = loadMiddleware(Clock);
    const renewed = await service.fetchSeats(pool, held, { state: 'working' });
    now += 1000;
    for (const row of renewed.seats) assert.equal((await authenticateToken(auth, row.token)).success, true);
    assert.equal(await prisma.appToken.count({ where: { id: { in: held }, isRevoked: true, revokedAt: new Date(now) } }), 2);

    now += 3 * 60_000;
    const own = await service.fetchSeats(personal, [], { state: 'paused' });
    now += 2 * 60_000;
    const loss = new Date(now);
    const { tokenId } = renewed.seats.find(row => row.id === lost.id);
    assert.equal(await issuer.revokeAgentToken({ workspaceId, actorId: ownerId, tokenId }), true);
    now += 7 * 60_000;
    await service.fetchSeats(personal, own.seats.map(row => row.tokenId), { state: 'paused' });
    for (const [seat, since] of [[idle, new Date(now)], [lost, loss]]) {
      const events = await prisma.appAuditLog.findMany({ where: { actorId: seat.userId,
        action: { in: ['agent_seat.no_room', 'agent_seat.room_back'] } }, select: { action: true, createdAt: true } });
      assert.deepEqual(events, [{ action: 'agent_seat.no_room', createdAt: since }]);
      assert.deepEqual(await seats.noRoomDue(prisma, seat, new Date(now)), new Date(since.getTime() + 10 * 60_000));
      assert.deepEqual(await seats.noRoomDue(prisma, seat, new Date(now), seats.STARTED_MOVE_MS), new Date(since.getTime() + 30 * 60_000));
    }
  });

  for (const [trial, outage] of [[false], [true], [true, 'paused'], [true, 'disk_full'], [false, 'paused'], [false, 'disk_full'], [false, 'zero']]) await t.test(
    outage ? `${trial ? 'a trial reconnecting' : 'a company runner disconnecting'} while ${outage === 'zero' ? 'at zero' : outage} preserves both waits across a quiet peer poll`
      : `adopting a ${trial ? 'trial renewal issued after reporting' : 'renewal'} while a quiet peer polls preserves eight minutes of both waits`, async t => {
    const workspaceId = outage ? `${trial ? 'reconnect' : 'disconnect'}-${outage}` : trial ? 'paused-trial' : 'paused-peer', ownerId = ada.ownerId;
    await prisma.workspace.create({ data: { id: workspaceId, name: workspaceId, slug: workspaceId, ownerId } });
    t.after(() => prisma.workspace.delete({ where: { id: workspaceId } }));
    await prisma.project.create({ data: { id: workspaceId, workspaceId, name: workspaceId, slug: workspaceId, issuePrefix: 'P' } });
    const { seat } = await seats.createSeat({ workspaceId, actorId: ownerId, projectId: workspaceId, ownerId, role: 'developer',
      name: 'paused during adoption', byRunner: true, expiresInDays: 30 });
    const admit = async (name, kind, trial) => {
      const { credential, code } = await runners.startPairing(name);
      await runners.admitRunner({ workspaceId, actorId: ownerId, code, kind, trial });
      return { credential };
    };
    const personal = await admit('paused owner', 'person'), pool = await admit('paused pool', 'company', trial ? { seatId: seat.id } : undefined);
    const peer = await admit('silent peer', 'company');
    const warmup = await runners.fetchSeats(pool.credential, []);
    const report = outage === 'zero' ? { state: 'working', rooms: [{ seat: seat.id, room: 0, program: 'pool' }] } : { state: outage ?? 'paused' };
    await runners.fetchSeats(personal.credential, [], { state: 'paused', rooms: [{ seat: seat.id, room: 0, program: 'personal' }] });
    const first = await runners.fetchSeats(pool.credential, warmup.seats.map(row => row.tokenId), report);
    const held = first.seats.find(row => row.id === seat.id);
    const have = first.seats.map(row => row.tokenId);
    const renew = async service => (await service.fetchSeats(pool.credential, [])).seats.find(row => row.id === seat.id);
    let pending = trial || outage ? null : await renew(runners);
    const history = () => prisma.appAuditLog.findMany({ where: { actorId: seat.userId,
      action: { in: ['agent_seat.no_room', 'agent_seat.room_back'] } }, select: { action: true, createdAt: true } });
    const events = await history();
    assert.deepEqual(events.map(row => row.action), ['agent_seat.no_room']);
    const since = events[0].createdAt.getTime();
    let now = since + 8 * 60_000;
    class Clock extends Date {
      constructor(value = now) { super(value); }
      static now() { return now; }
    }
    const service = loadRunners(Clock, loadTokens(Clock));
    const transact = prisma.$transaction;
    const reply = await afterRead(prisma, '$transaction', async (_, options) => {
      if (options?.isolationLevel === 'RepeatableRead') return;
      prisma.$transaction = transact;
      await service.fetchSeats(peer.credential, []);
      now += 50;
      if (outage) {
        assert.equal(await loadTokens(Clock).revokeAgentToken({ workspaceId, actorId: ownerId, tokenId: held.tokenId }), true);
      } else {
        pending ??= await renew(service);
        now += 50;
        assert.equal((await authenticateToken(timedMiddleware(() => now), pending.token)).success, true);
      }
      assert.equal(await me(held.token), 401);
      now += 50;
    }, () => service.fetchSeats(pool.credential, have, report));
    const result = reply.seats.find(row => row.id === seat.id);
    if (trial) assert.ok(result.token && result.tokenId !== held.tokenId);
    else assert.equal(result.problem, 'handoff_unavailable');
    assert.deepEqual(await history(), events);
    await service.runnerGoodbye(peer.credential);
    assert.deepEqual(await history(), events);
    assert.deepEqual(await seats.noRoomDue(prisma, seat, new Date(now)), new Date(since + 10 * 60_000));
    assert.deepEqual(await seats.noRoomDue(prisma, seat, new Date(now), seats.STARTED_MOVE_MS), new Date(since + 30 * 60_000));
  });

  for (const [outcome, failRead = 0, separate = '', connection = 'new'] of [['delivered'], ['failed delivery'], ['state only'], ['omitted'], ['omitted', 1],
    ['failed delivery', 1], ['failed delivery', 2], ['failed delivery', [1, 2]], ['failed delivery', 0, 'revoked'], ['failed delivery', 1, 'revoked'],
    ['failed delivery', 0, 'mixed batch'], ['failed delivery', 0, 'newer reading'], ['state only', 0, 'revoked'],
    ['omitted', 0, 'revoked'], ['unavailable', 0, 'revoked'], ['unavailable', 0, 'revoked', 'held'],
    ['unavailable', 0, 'revoked', 'fallback'], ['unavailable', 0, 'revoked', 'unclaimed'],
    ['unavailable', 0, 'both revoked', 'held'], ['unavailable', 0, 'renewal survives', 'held'],
    ['omitted', 0, 'revoked', 'held'], ['failed delivery', 1, 'revoked', 'held'], ['failed delivery', 0, 'newer reading', 'held'],
    ['state only', 0, 'revoked', 'held'], ['failed delivery', 0, 'mixed batch', 'held'], ['failed delivery', 0, '', 'held'], ['omitted', 0, '', 'held']]) await t.test(
    `company runner: shared room follows the surviving tokens after a committed report (${connection}, ${outcome}${separate && ', ' + separate}${failRead ? ' with failed room lookup ' + failRead : ''})`, async t => {
    const { workspaceId, ownerId, projectId } = ada;
    const lookupFailure = new Error('room lookup failed');
    const omitted = outcome === 'omitted';
    const { seat } = await seats.createSeat({ workspaceId, actorId: ownerId, projectId, ownerId, role: 'developer',
      name: 'room after ' + connection + outcome + (failRead || '') + separate, byRunner: true, expiresInDays: 30 });
    const personal = await personalBox(), pool = await company('report before delivery');
    const active = (status, userId = ownerId) => prisma.workspaceMember.update({ where: { userId_workspaceId: { workspaceId, userId } }, data: { status } });
    t.after(async () => {
      if (omitted) await active(true);
      await runners.runnerGoodbye(personal.credential);
      await runners.runnerGoodbye(pool.credential);
      await prisma.agentSeat.update({ where: { id: seat.id }, data: { retiredAt: new Date() } });
    });
    const report = (room, program) => ({ state: 'working', rooms: [{ seat: seat.id, room, program }] });
    const own = await runners.fetchSeats(personal.credential, [], report(0, 'personal'));
    const local = own.seats.find(row => row.id === seat.id);
    const initial = await runners.fetchSeats(pool.credential, []);
    const held = initial.seats.find(row => row.id === seat.id);
    const unaffected = initial.seats.find(row => row.id === ben.id);
    const renewal = separate === 'both revoked' || separate === 'renewal survives'
      ? (await runners.fetchSeats(pool.credential, initial.seats.filter(row => row.id !== seat.id).map(row => row.tokenId))).seats.find(row => row.id === seat.id)
      : null;
    if (renewal) assert.ok(renewal.token && renewal.tokenId !== held.tokenId);
    const stateOnly = outcome === 'state only';
    if (stateOnly) await prisma.agentRunner.update({ where: { id: own.runner.id }, data: { state: 'paused' } });
    if (connection === 'new') await prisma.appToken.update({ where: { id: held.tokenId }, data: { tokenExpiresAt: new Date(0) } });
    const paused = connection === 'fallback' || connection === 'unclaimed';
    if (connection === 'fallback') await setPendingDeadline(held.tokenId, new Date(Date.now() + 86_400_000));
    if (paused) await active(false, seat.userId);
    const reading = runnerId => prisma.agentSeatRoom.findUniqueOrThrow({ where: { seatId_runnerId: { seatId: seat.id, runnerId } } });
    const cached = () => prisma.agentSeat.findUniqueOrThrow({ where: { id: seat.id }, select: { room: true, roomAt: true, roomProgram: true } });
    const spell = () => prisma.appAuditLog.findFirstOrThrow({ where: { actorId: seat.userId,
      action: { in: ['agent_seat.no_room', 'agent_seat.room_back'] } }, orderBy: { createdAt: 'desc' } });
    const before = await spell();
    assert.equal(before.action, 'agent_seat.no_room');
    const interrupted = new Error('final company read failed');
    let reports = 0, committed = false, reads = 0;
    let at = Date.now();
    const withdrawal = new Date(at + 750), loss = separate ? new Date(at + 250) : withdrawal;
    const newer = separate === 'newer reading';
    const have = initial.seats.filter(row => (separate !== 'mixed batch' || row.id !== ben.id)
      && (connection !== 'unclaimed' || row.id !== seat.id)).map(row => row.tokenId);
    let newerSpell;
    const client = prisma.$extends({ query: {
      agentRunner: { update({ args, query }) { reports++; return query(args); } },
      async $queryRaw({ args, query }) {
        if (reports && !committed && (await cached()).room === (stateOnly ? null : 80)) {
          committed = true;
          assert.equal((await spell()).action, 'agent_seat.room_back');
          if (separate) {
            const tokenId = connection === 'new' ? (await prisma.appToken.findFirstOrThrow({ where: { runnerId: pool.id, userId: seat.userId,
              id: { not: held.tokenId }, isRevoked: false }, select: { id: true } })).id : held.tokenId;
            const revoke = (tokenId, at) => loadTokens(renewalClock(at)).revokeAgentToken({ workspaceId, actorId: ownerId, tokenId });
            assert.equal(await revoke(tokenId, loss.getTime() - (renewal ? 100 : 0)), true);
            if (separate === 'both revoked') assert.equal(await revoke(renewal.tokenId, loss.getTime()), true);
            if (newer) {
              await loadRunners(renewalClock(loss.getTime() + 100)).fetchSeats(personal.credential, own.seats.map(row => row.tokenId), report(35, 'personal'));
              newerSpell = await spell();
              assert.equal((await cached()).room, 35);
            }
          }
          if (outcome === 'failed delivery' || stateOnly) throw interrupted;
          if (omitted) await active(false);
        }
        return query(args);
      },
    } });
    const service = loadRunners(class extends Date { constructor(value = at) { super(value); } }, undefined, client);
    const failures = Array.isArray(failRead) ? failRead : [failRead];
    const poll = afterRead(seats, 'runnerRooms', () => {
      if (!committed) return;
      reads++;
      at = withdrawal.getTime() - (reads <= failures.at(-1) ? 500 : 0);
      if (failures.includes(reads)) throw lookupFailure;
    }, () => service.fetchSeats(pool.credential, have, stateOnly ? { state: 'working' } : report(80, 'pool')));
    if (outcome === 'failed delivery' || stateOnly) await assert.rejects(poll, error => error === interrupted);
    else if (failRead) await assert.rejects(poll, error => error === lookupFailure);
    else {
      const result = await poll;
      if (outcome === 'unavailable') {
        const missing = result.seats.find(row => row.id === seat.id);
        assert.deepEqual([missing.tokenId, missing.expiresAt, missing.problem, 'token' in missing],
          [null, null, paused ? 'paused' : 'handoff_unavailable', false]);
      } else assert.equal(result.seats.some(row => row.id === seat.id), outcome === 'delivered');
      assert.equal(result.seats.find(row => row.id === ben.id).tokenId, unaffected.tokenId);
      if (paused) {
        // The account was already inactive at selection, so the previous zero and both waits must survive.
        assert.deepEqual(Array.from(result.refused), [seat.id]);
        assert.deepEqual([reports, committed], [1, false]);
        assert.equal(await prisma.agentSeatRoom.count({ where: { seatId: seat.id, runnerId: pool.id } }), 0);
        assert.deepEqual(await cached(), { room: 0, roomAt: (await reading(own.runner.id)).at, roomProgram: 'personal' });
        assert.deepEqual(await spell(), before);
        for (const wait of [10, 30]) {
          const ms = wait * 60_000;
          assert.deepEqual(await seats.noRoomDue(prisma, seat, withdrawal, ms), new Date(before.createdAt.getTime() + ms));
        }
        return;
      }
    }
    assert.deepEqual([reports, committed], [1, true]);
    const retained = outcome === 'delivered' || (connection === 'held' && !separate) || separate === 'renewal survives';
    if (failRead) assert.equal(reads, failures.at(-1) + 2);
    const room = retained ? 80 : newer ? 35 : 0;
    const winner = await reading(retained ? pool.id : own.runner.id);
    const now = new Date();
    const sources = await seats.runnerRooms(prisma, [seat.id], now);
    assert.equal(seats.bestRoom(sources.get(seat.id), now).figure.room, room);
    assert.deepEqual(await cached(), { room, roomAt: winner.at, roomProgram: retained ? 'pool' : 'personal' });
    const last = await spell();
    assert.equal(last.action, retained || newer ? 'agent_seat.room_back' : 'agent_seat.no_room');
    if (newer) assert.deepEqual(last, newerSpell);
    if (!retained) {
      const withdrawn = await prisma.appToken.findMany({ where: { runnerId: pool.id, userId: seat.userId, id: connection === 'new' ? { not: held.tokenId } : renewal?.tokenId ?? held.tokenId },
        select: { revokedAt: true } });
      assert.deepEqual(withdrawn, [{ revokedAt: loss }]);
      if (separate === 'mixed batch') assert.deepEqual(await prisma.appToken.findMany({
        where: { runnerId: pool.id, userId: ben.userId, id: { not: unaffected.tokenId } }, select: { revokedAt: true },
      }), [{ revokedAt: withdrawal }]);
      if (!newer) {
        assert.deepEqual(last.createdAt, loss);
        assert.deepEqual(await seats.noRoomDue(prisma, seat, withdrawal), new Date(loss.getTime() + 10 * 60_000));
        assert.deepEqual(await seats.noRoomDue(prisma, seat, withdrawal, seats.STARTED_MOVE_MS), new Date(loss.getTime() + 30 * 60_000));
      }
    }
    assert.deepEqual(await seats.noRoomDue(prisma, seat), retained || newer ? null : new Date(last.createdAt.getTime() + seats.NO_ROOM_MOVE_MS));
    if (stateOnly) assert.equal(await prisma.agentSeatRoom.count({ where: { runnerId: pool.id } }), 0);
    else assert.equal((await reading(pool.id)).room, 80);
    assert.equal(await prisma.appToken.count({ where: { runnerId: pool.id, userId: seat.userId, isRevoked: false,
      tokenExpiresAt: { gt: now } } }), Number(retained));
    if (omitted) await active(true);
    if (paused) await active(true, seat.userId);
    if (connection === 'held') assert.equal(await me(held.token), separate ? 401 : 200);
    if (renewal) assert.equal(await me(renewal.token), retained ? 200 : 401);
    assert.equal(await me(local.token), 200);
    assert.equal(await me(unaffected.token), 200);
  });

  for (const table of ['WorkspaceMember', 'Project', 'Workspace']) for (const first of ['report', 'change']) await t.test(
    `trial room: ${table} eligibility stays stable through storage when the ${first} wins`, async t => {
    const { workspaceId, ownerId, projectId } = ada;
    const workspace = await prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { ownerId: true } });
    const assign = ownerId => prisma.agentSeat.update({ where: { id: ada.id }, data: { ownerId } });
    const eligible = (db, active) => {
      if (table === 'Project') return db.project.update({ where: { id: projectId }, data: { isArchived: !active } });
      if (table === 'Workspace') return db.workspace.update({ where: { id: workspaceId }, data: { ownerId: active ? workspace.ownerId : ownerId } });
      return db.workspaceMember.update({ where: { userId_workspaceId: { workspaceId, userId: ownerId } }, data: { status: active } });
    };
    if (table === 'Workspace') await assign(workspace.ownerId);
    t.after(async () => {
      await eligible(prisma, true);
      if (table === 'Workspace') await assign(ownerId);
    });
    const { runnerId, credential, tokenId } = await trialAtCheckout(t);
    const report = (service, room) => service.fetchSeats(credential, [tokenId], {
      state: 'working', rooms: [{ seat: ada.id, room, program: 'trial' }],
    });
    const saved = () => prisma.agentSeatRoom.findMany({ where: { runnerId }, select: { seatId: true, room: true, program: true } });
    const accepted = room => [{ seatId: ada.id, room, program: 'trial' }];
    assert.equal((await report(runners, 25)).refused, undefined);
    assert.deepEqual(await saved(), accepted(25));
    let pending, reply;
    if (first === 'change') {
      await prisma.$transaction(async tx => {
        await eligible(tx, false);
        pending = report(runners, 75);
        assert.ok(await waitsFor(`"${table}"`));
      });
      reply = await pending;
      assert.deepEqual(Array.from(reply.refused), [ada.id]);
      assert.equal(reply.seats.length, 0);
      assert.deepEqual(await saved(), accepted(25));
    } else {
      const client = prisma.$extends({ query: { agentRunner: { async update({ args, query }) {
        const result = await query(args);
        pending = Promise.resolve(eligible(prisma, false));
        assert.ok(await waitsFor(`"${table}"`));
        return result;
      } } } });
      reply = await report(loadRunners(Date, undefined, client), 75);
      await pending;
      assert.equal(reply.refused, undefined);
      assert.deepEqual(await saved(), accepted(75));
      assert.deepEqual(Array.from((await report(runners, 90)).refused), [ada.id]);
      assert.deepEqual(await saved(), accepted(75));
    }
    await eligible(prisma, true);
    assert.equal((await report(runners, 60)).refused, undefined);
    assert.deepEqual(await saved(), accepted(60));
  });

  for (const bound of [true, false]) for (const state of ['running', 'waiting']) await t.test(
    `${state} ${bound ? 'project' : 'workspace'} trial: issue moves to another active project during refresh`, async t => {
    if (!bound) {
      await prisma.agentSeat.update({ where: { id: ada.id }, data: { projectId: null } });
      t.after(() => prisma.agentSeat.update({ where: { id: ada.id }, data: { projectId: ada.projectId } }));
    }
    const { credential, runnerId, tokenId, start } = await trialAtCheckout(t);
    const { run } = await start();
    await prisma.agentRun.update({ where: { id: run.id }, data: { state } });
    const move = () => prisma.issue.update({ where: { id: run.issueId }, data: { projectId: ben.projectId, assigneeId: null } });
    const reply = state === 'running'
      ? await afterRead(prisma.appToken, 'findMany', move, () => runners.fetchSeats(credential, [tokenId]))
      : await afterRead(prisma, '$transaction', move, () => runners.fetchSeats(credential, []));
    assert.ok(reply.runner.trial.usedAt);
    assert.deepEqual(Array.from(reply.seats, row => row.id), bound ? [] : [ada.id]);
    if (bound) {
      const count = await prisma.appToken.count({ where: { runnerId } });
      assert.equal((await runners.fetchSeats(credential, [])).seats.length, 0);
      assert.equal(await prisma.appToken.count({ where: { runnerId } }), count);
      assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId, isRevoked: false }, select: { id: true } }), [{ id: tokenId }]);
    }
    await prisma.agentRun.update({ where: { id: run.id }, data: { state: 'finished', endedAt: new Date() } });
    const report = () => runners.fetchSeats(credential, [], { ended: [{ run: run.id, program: 'test' }] });
    const finished = await report();
    assert.equal(finished.seats.length, 0);
    assert.deepEqual(Array.from(finished.refusedRuns ?? []), bound ? [run.id] : []);
    assert.equal((await prisma.agentRun.findUniqueOrThrow({ where: { id: run.id } })).program, bound ? null : 'test');
    if (bound) {
      await prisma.issue.update({ where: { id: run.issueId }, data: { projectId: ada.projectId } });
      assert.equal((await report()).refusedRuns, undefined);
      assert.equal((await prisma.agentRun.findUniqueOrThrow({ where: { id: run.id } })).program, 'test');
      await move();
      assert.deepEqual(Array.from((await report()).refusedRuns), [run.id]);
    }
  });
};

module.exports.trialRetries = async function trialRetries(t, {
  prisma, trialAtCheckout, loadRunners, renewalClock, loadTokens, afterRead, me, matchingDeadlineIssuer,
  ada, lvMember, authenticateToken, timedMiddleware, interruptReports, waitsFor, setPendingDeadline, tokens, runners, project,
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

  await t.test('a backward clock step between overlapping retries preserves the adopted trial token and its deadline', async t => {
    const { credential, runnerId, start, tokenId, refresh } = await trialAtCheckout(t);
    await start();
    await prisma.appToken.update({ where: { id: tokenId }, data: { tokenExpiresAt: new Date(Date.now() + 86_400_000) } });
    const [, reply] = await refresh();
    const [adopted] = reply.seats;
    assert.equal(await me(adopted.token), 200);
    const { createdAt } = await prisma.appToken.findUniqueOrThrow({ where: { id: adopted.tokenId } });
    const stamp = createdAt.getTime();
    const issuer = matchingDeadlineIssuer(adopted.expiresAt, renewalClock(stamp - 10));
    const later = renewalClock(stamp + 2000);
    const retry = loadRunners(later, loadTokens(later));
    let last;
    const delayed = loadRunners(renewalClock(stamp + 1000), { createAgentToken: async input => {
      const minted = await issuer.createAgentToken(input);
      assert.equal(minted.expiresAt.toISOString(), adopted.expiresAt);
      [last] = (await retry.fetchSeats(credential, [tokenId])).seats;
      return minted;
    } });
    await delayed.fetchSeats(credential, [tokenId]);
    const live = await prisma.appToken.findMany({ where: { runnerId, isRevoked: false }, orderBy: { createdAt: 'asc' },
      select: { id: true, tokenExpiresAt: true } });
    assert.deepEqual(live.map(row => row.id), [adopted.tokenId, last.tokenId]);
    assert.equal(live[0].tokenExpiresAt.toISOString(), adopted.expiresAt);
    assert.equal(await me(adopted.token), 200);
    assert.equal(await me(last.token), 200);
    assert.equal(await me(adopted.token), 401);
  });

  for (const claimed of [true, false]) await t.test(`a shorter renewal issued after adoption is withdrawn with a ${claimed ? 'stale' : 'missing'} held ID`, async t => {
    const { credential, runnerId, start, tokenId, refresh } = await trialAtCheckout(t);
    await start();
    await prisma.appToken.update({ where: { id: tokenId }, data: { tokenExpiresAt: new Date(Date.now() + 86_400_000) } });
    const earlier = Date.now() - 1000;
    const delayed = loadRunners(Date, loadTokens(class extends Date { static now() { return earlier; } }));
    const transact = prisma.$transaction;
    let adopted;
    prisma.$transaction = async (...args) => {
      prisma.$transaction = transact;
      const [status, reply] = await refresh();
      assert.equal(status, 200);
      [adopted] = reply.seats;
      assert.equal(await me(adopted.token), 200);
      return transact.apply(prisma, args);
    };
    let late;
    try { late = await delayed.fetchSeats(credential, claimed ? [tokenId] : []); } finally { prisma.$transaction = transact; }
    const issued = await prisma.appToken.findMany({ where: { runnerId }, orderBy: { createdAt: 'asc' },
      select: { id: true, tokenExpiresAt: true, isRevoked: true } });
    assert.equal(issued.length, 3);
    const [, working, rejected] = issued;
    assert.equal(working.id, adopted.tokenId);
    assert.ok(rejected.tokenExpiresAt < working.tokenExpiresAt);
    assert.deepEqual(issued.filter(row => !row.isRevoked).map(row => row.id), [adopted.tokenId]);
    assert.equal(working.tokenExpiresAt.toISOString(), adopted.expiresAt);
    assert.deepEqual(Array.from(late.seats, s => [s.id, s.ownerId, s.tokenId, s.expiresAt, s.token]), [[ada.id, lvMember, null, null, undefined]]);
    assert.equal(late.seats[0].problem, 'shorter_renewal');
    assert.equal(await me(adopted.token), 200);
  });

  await t.test('a shorter mint keeps the claimed connection and an equal one takes over on first use', async t => {
    const { credential, runnerId, start, tokenId, token } = await trialAtCheckout(t);
    await start();
    const deadline = new Date(Date.now() + 86_400_000);
    await prisma.appToken.update({ where: { id: tokenId }, data: { tokenExpiresAt: deadline } });
    let issuedAt = deadline.getTime() - 30 * 86_400_000 - 1;
    const delayed = loadRunners(Date, loadTokens(class extends Date { static now() { return issuedAt; } }));
    const refresh = async () => (await delayed.fetchSeats(credential, [tokenId])).seats[0];
    const declined = await refresh();
    assert.deepEqual([declined.tokenId, declined.expiresAt, declined.token, declined.problem], [tokenId, deadline, undefined, 'shorter_renewal']);
    assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId, isRevoked: false }, select: { id: true, tokenExpiresAt: true } }),
      [{ id: tokenId, tokenExpiresAt: deadline }]);
    issuedAt++;
    const equal = await refresh();
    assert.equal(equal.expiresAt.getTime(), deadline.getTime());
    assert.equal(await me(token), 200);
    assert.equal(await me(equal.token), 200);
    assert.equal(await me(token), 401);
  });

  for (const shorter of [false, true]) await t.test(`expiry during the final trial read ${shorter ? 'clears the fallback without repeating a refusal' : 'replaces the undisclosed renewal'}`, async t => {
    const { credential, runnerId, tokenId, start } = await trialAtCheckout(t);
    const { run } = await start();
    const deadline = run.leaseUntil.getTime() - 1000;
    await prisma.appToken.update({ where: { id: tokenId }, data: { tokenExpiresAt: new Date(deadline) } });
    let now = deadline - 2, prepared = false;
    class Clock extends Date {
      constructor(value = now) { super(value); }
      static now() { return now; }
    }
    const client = loadRunners(Clock, loadTokens(class extends Clock {
      static now() { return now < deadline ? deadline - 30 * 86_400_000 - Number(shorter) : now; }
    }));
    const reply = await afterRead(prisma, '$transaction', () => { prepared = true; },
      () => afterRead(prisma, '$queryRaw', () => { if (prepared) now = deadline; }, () => client.fetchSeats(credential, [tokenId])));
    assert.equal(now, deadline);
    const [seat] = reply.seats;
    const issued = await prisma.appToken.findMany({ where: { runnerId, id: { not: tokenId } }, orderBy: { createdAt: 'asc' },
      select: { id: true, isRevoked: true } });
    assert.equal(issued.length, shorter ? 1 : 2);
    assert.equal(issued[0].isRevoked, true);
    if (shorter) {
      assert.deepEqual([seat.problem, seat.tokenId, seat.expiresAt, seat.token], ['shorter_renewal', null, null, undefined]);
    } else {
      assert.equal(seat.tokenId, issued[1].id);
      assert.ok(seat.expiresAt.getTime() > now);
      assert.equal((await authenticateToken(timedMiddleware(() => now), seat.token)).success, true);
    }
  });

  for (const [phase, equal] of [
    ['account lock', false], ['rejection', false], ['retirement', true], ['commit', false], ['commit', true],
  ]) for (const delay of [0, 1]) {
    const retired = equal && phase === 'commit';
    await t.test(`a replacement with ${equal ? 'a matching' : 'an earlier'} deadline expires during ${phase} (deadline + ${delay} ms)`, async t => {
      const { tokenId, token, start, refresh } = await trialAtCheckout(t);
      await start();
      const deadline = Date.now() + 60_000;
      const original = new Date(equal ? deadline : Date.now() + 86_400_000);
      await prisma.appToken.update({ where: { id: tokenId }, data: { tokenExpiresAt: original } });
      const [status, renewal] = await refresh();
      assert.equal(status, 200);
      const [replacement] = renewal.seats;
      assert.notEqual(replacement.tokenId, tokenId);
      await prisma.appToken.update({ where: { id: replacement.tokenId }, data: { tokenExpiresAt: new Date(deadline) } });

      // Advance only the middleware clock at the selected transaction boundary.
      let now = deadline - 1;
      const timed = timedMiddleware(() => now);
      const authenticate = bearer => timed.authenticateAppRequest(new Request('https://collab.test/api', {
        headers: { Authorization: `Bearer ${bearer}` },
      }));
      const held = (db, id = tokenId) => db.appToken.findUniqueOrThrow({ where: { id }, select: { isRevoked: true, revokedAt: true, tokenExpiresAt: true } });
      const transact = prisma.$transaction;
      const advance = () => { now = deadline + delay; };
      let retiredDuringWrite;
      prisma.$transaction = (operation, ...options) => phase === 'commit'
        ? transact.call(prisma, operation, ...options).then(value => { advance(); return value; })
        : transact.call(prisma, tx => phase === 'account lock'
          ? afterRead(tx, '$queryRaw', advance, () => operation(tx))
          : afterRead(tx.appToken, 'updateMany', async () => {
            retiredDuringWrite = (await held(tx)).isRevoked;
            advance();
          }, () => operation(tx)), ...options);
      let result;
      try { result = await authenticate(replacement.token); } finally { prisma.$transaction = transact; }
      assert.equal(now, deadline + delay);
      assert.equal(result.error?.statusCode, 401);
      assert.equal(result.error.code, delay === 0 ? 'invalid_token' : 'token_expired');
      if (phase === 'retirement') assert.equal(retiredDuringWrite, true);
      if (!equal) assert.equal(await me(token), 200);
      assert.deepEqual(await held(prisma), { isRevoked: retired, revokedAt: retired ? new Date(deadline - 1) : null, tokenExpiresAt: original });
      if (retired) {
        assert.deepEqual(await held(prisma, replacement.tokenId), { isRevoked: false, revokedAt: null, tokenExpiresAt: original });
        assert.equal((await authenticate(token)).error?.code, 'invalid_token');
        now = deadline + 1;
        assert.equal((await authenticate(replacement.token)).error?.code, 'token_expired');
      } else {
        now = original.getTime() + 1;
        assert.equal((await authenticate(token)).error?.code, 'token_expired');
      }
    });
  }

  for (const outcome of ['finish', 'report', 'running', 'waiting', 'overlap']) {
    const recovering = outcome === 'running' || outcome === 'waiting' || outcome === 'overlap';
    for (const wait of ['pruning', 'audit clock correction']) await t.test(outcome === 'overlap'
      ? `a competing retry fails its report after revoking the reply recovered from expiry during ${wait}`
      : recovering
        ? `a ${outcome} trial recovers a lost reply and reports once when the held token expires during ${wait}`
        : `a trial retry rolls back when the held token expires during ${wait} before a late ${outcome}`, async t => {
      const { credential, runnerId, tokenId, start, refresh } = await trialAtCheckout(t);
      const { run } = await start();
      if (outcome === 'waiting') await prisma.agentRun.update({ where: { id: run.id }, data: { state: 'waiting' } });
      const deadline = run.leaseUntil.getTime() - 1000;
      await prisma.appToken.update({ where: { id: tokenId }, data: { tokenExpiresAt: new Date(deadline) } });
      const [, renewal] = await refresh();
      const [replacement] = renewal.seats;
      const audit = wait !== 'pruning';
      const pendingDeadline = audit ? new Date(deadline + 10) : new Date(replacement.expiresAt);
      if (audit) await prisma.appToken.update({ where: { id: replacement.tokenId }, data: { tokenExpiresAt: pendingDeadline } });
      let now = deadline - 1;
      class Clock extends Date {
        constructor(value = now) { super(value); }
        static now() { return now; }
      }
      const issuer = outcome === 'overlap' ? matchingDeadlineIssuer(pendingDeadline, Clock) : loadTokens(Clock);
      const transact = prisma.$transaction;
      const interrupted = new Error('state report interrupted');
      let overlapped = false;
      const retry = loadRunners(Clock, { createAgentToken: async input => {
        try {
          const minted = await issuer.createAgentToken(input);
          if (outcome === 'overlap' && !overlapped) {
            overlapped = true;
            now++;
            const competing = loadRunners(Clock, issuer);
            await assert.rejects(afterRead(prisma, '$transaction', () => {
              interruptReports(interrupted);
            }, () => competing.fetchSeats(credential, [tokenId], { state: 'paused' })), error => error === interrupted);
            assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId, isRevoked: false }, select: { id: true } }),
              [{ id: replacement.tokenId }]);
            now++;
          }
          return minted;
        } finally {
          if (outcome === 'report') interruptReports(interrupted);
          else if (outcome === 'finish') await prisma.agentRun.update({ where: { id: run.id }, data: { state: 'finished', endedAt: new Date(now) } });
        }
      } });
      let pending, reply, reports = 0;
      try {
        await prisma.$transaction(async tx => {
          if (wait === 'pruning') await tx.$queryRaw`SELECT id FROM "AppToken" WHERE id = ${replacement.tokenId} FOR UPDATE`;
          else await tx.$executeRaw`LOCK TABLE "AppAuditLog" IN SHARE MODE`;
          prisma.$transaction = (operation, ...options) => transact.call(prisma, client =>
            afterRead(client.appToken, 'updateManyAndReturn', () => {
              if (audit && now < deadline) now = pendingDeadline.getTime();
            }, () => afterRead(client.agentRunner, 'update', () => { reports++; }, () => operation(client))), ...options);
          pending = retry.fetchSeats(credential, audit ? [] : [tokenId], { state: 'working' });
          assert.ok(await waitsFor(wait === 'pruning' ? 'AppToken' : 'AppAuditLog'));
          if (audit) assert.equal(now, pendingDeadline.getTime());
          now = outcome === 'report' || outcome === 'running' ? deadline : deadline + 1;
        });
        if (outcome === 'report') await assert.rejects(pending, error => error === interrupted);
        else if (outcome === 'finish') assert.equal((await pending).seats.length, 0);
        else reply = await pending;
      } finally { prisma.$transaction = transact; }
      const rows = await prisma.appToken.findMany({ where: { runnerId }, orderBy: { createdAt: 'asc' },
        select: { id: true, tokenExpiresAt: true, isRevoked: true } });
      if (recovering) {
        assert.equal(overlapped, outcome === 'overlap');
        assert.equal(reports, 1);
        assert.equal((await prisma.agentRunner.findUniqueOrThrow({ where: { id: runnerId } })).state, 'working');
        assert.equal(reply.runner.trial.usedAt.toISOString(), renewal.runner.trial.usedAt);
        assert.deepEqual(Array.from(reply.seats, s => [s.id, s.ownerId, s.problem]), [[ada.id, lvMember, undefined]]);
        const [fresh] = reply.seats;
        assert.ok(fresh.token && fresh.expiresAt >= pendingDeadline);
        assert.deepEqual(rows.filter(row => !row.isRevoked).map(row => row.id), [replacement.tokenId, fresh.tokenId]);
        assert.equal(rows[0].tokenExpiresAt.getTime(), deadline);
        assert.deepEqual(rows[1].tokenExpiresAt, pendingDeadline);
        const auth = timedMiddleware(() => now);
        assert.equal((await authenticateToken(auth, fresh.token)).success, true);
        assert.equal((await authenticateToken(auth, replacement.token)).error?.code, 'invalid_token');
        await assert.rejects(start(), { code: 'runner_trial_used' });
        return;
      }
      assert.deepEqual(rows, [
        { id: tokenId, tokenExpiresAt: new Date(deadline), isRevoked: false },
        { id: replacement.tokenId, tokenExpiresAt: pendingDeadline, isRevoked: false },
      ]);
      assert.equal((await authenticateToken(timedMiddleware(() => now), replacement.token)).success, true);
    });
  }

  for (const failure of ['finish', 'report']) {
    await t.test(`a trial retry waiting past the held token's deadline keeps the usable renewal after a late ${failure}`, async t => {
      const { credential, runnerId, tokenId, start, refresh } = await trialAtCheckout(t);
      const { run } = await start();
      const deadline = run.leaseUntil.getTime() - 1000;
      await prisma.appToken.update({ where: { id: tokenId }, data: { tokenExpiresAt: new Date(deadline) } });
      const [, renewal] = await refresh();
      const [replacement] = renewal.seats;
      assert.notEqual(replacement.tokenId, tokenId);
      let now = deadline - 1;
      class Clock extends Date {
        constructor(value = now) { super(value); }
        static now() { return now; }
      }
      const retry = loadRunners(Clock, loadTokens(Clock));
      const interrupted = new Error('state report interrupted');
      let pending;
      await prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM "AppToken" WHERE id = ${tokenId} FOR UPDATE`;
        pending = afterRead(prisma, '$transaction', async () => {
          if (failure === 'report') interruptReports(interrupted);
          else await prisma.agentRun.update({ where: { id: run.id }, data: { state: 'finished', endedAt: new Date(now) } });
        }, () => retry.fetchSeats(credential, [tokenId], { state: 'working' }));
        assert.ok(await waitsFor('AppToken'));
        now = failure === 'report' ? deadline : deadline + 1;
      });
      if (failure === 'report') await assert.rejects(pending, error => error === interrupted);
      else assert.equal((await pending).seats.length, 0);
      assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId, isRevoked: false }, select: { id: true, tokenExpiresAt: true } }),
        [{ id: replacement.tokenId, tokenExpiresAt: new Date(replacement.expiresAt) }]);
      assert.equal((await authenticateToken(timedMiddleware(() => deadline + 1), replacement.token)).success, true);
    });

    await t.test(`first use of an equal-deadline replacement pruned by a retry cannot invalidate the held token after a late ${failure}`, async t => {
      const { credential, runnerId, tokenId, token, start, refresh } = await trialAtCheckout(t);
      const { run } = await start();
      await prisma.appToken.update({ where: { id: tokenId }, data: { tokenExpiresAt: new Date(Date.now() + 86_400_000) } });
      const [code, renewal] = await refresh();
      assert.equal(code, 200);
      const [replacement] = renewal.seats;
      assert.notEqual(replacement.tokenId, tokenId);
      const { tokenExpiresAt } = await prisma.appToken.findUniqueOrThrow({ where: { id: tokenId } });
      await setPendingDeadline(replacement.tokenId, tokenExpiresAt);
      const transact = prisma.$transaction;
      const interrupted = new Error('state report interrupted');
      let firstUse;
      const retry = loadRunners(Date, { createAgentToken: async input => {
        const minted = await tokens.createAgentToken({ ...input, seat: async (...args) => {
          const original = await input.seat(...args);
          firstUse = me(replacement.token);
          assert.ok(await waitsFor('User'), 'first use must overlap the uncommitted retry');
          return original;
        } });
        if (failure === 'report') interruptReports(interrupted);
        else await prisma.agentRun.update({ where: { id: run.id }, data: { state: 'finished', endedAt: new Date() } });
        return minted;
      } });
      try {
        const answer = retry.fetchSeats(credential, [tokenId], { state: 'working' });
        if (failure === 'report') await assert.rejects(answer, error => error === interrupted);
        else assert.equal((await answer).seats.length, 0);
      } finally { prisma.$transaction = transact; }
      assert.equal(await firstUse, 401);
      assert.equal(await me(token), 200);
      assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId, isRevoked: false }, select: { id: true } }), [{ id: tokenId }]);
    });

    for (const when of ['issued before', 'issued after', 'adopted before']) await t.test(`two retries keep the replacement ${when} their reads despite a late ${failure}`, { timeout: 15_000 }, async t => {
      const { credential, runnerId, tokenId, start, refresh } = await trialAtCheckout(t);
      const { run } = await start();
      await prisma.appToken.update({ where: { id: tokenId }, data: { tokenExpiresAt: new Date(Date.now() + 86_400_000) } });
      const renew = async () => {
        const [code, first] = await refresh();
        assert.equal(code, 200);
        return first.seats[0];
      };
      let replacement = when === 'issued before' ? await renew() : null;
      const active = () => prisma.appToken.findMany({ where: { runnerId, isRevoked: false }, select: { id: true } });
      const adopt = async () => {
        replacement ??= await renew();
        assert.equal(await me(replacement.token), 200);
        assert.deepEqual(await active(), [{ id: replacement.tokenId }]);
      };
      const early = when === 'adopted before';
      if (early) await adopt();
      const interrupted = new Error('state report interrupted');
      const transact = prisma.$transaction;
      let prepared = 0, issued = 0, beforeCleanup;
      const ready = Promise.withResolvers(), done = Promise.withResolvers();
      const retry = loadRunners(Date, { createAgentToken: async input => {
        if (++prepared === 2) ready.resolve(early ? undefined : adopt());
        await ready.promise;
        const minted = await matchingDeadlineIssuer(replacement.expiresAt).createAgentToken(input);
        assert.equal(minted.expiresAt.toISOString(), replacement.expiresAt);
        if (++issued === 2) {
          beforeCleanup = await active();
          if (failure === 'report') interruptReports(interrupted, 2);
          else await prisma.agentRun.update({ where: { id: run.id }, data: { state: 'finished', endedAt: new Date() } });
          done.resolve();
        }
        await done.promise;
        return minted;
      } });
      const request = () => retry.fetchSeats(credential, [tokenId], { state: 'working' });
      let responses;
      try { responses = await Promise.allSettled([request(), request()]); }
      finally { prisma.$transaction = transact; }
      for (const response of responses) {
        if (failure === 'report') assert.equal(response.reason, interrupted);
        else assert.equal(response.value.seats.length, 0);
      }
      assert.equal(beforeCleanup.length, 2);
      assert.ok(beforeCleanup.some(row => row.id === replacement.tokenId));
      assert.equal(await me(replacement.token), 200);
      assert.deepEqual(await active(), [{ id: replacement.tokenId }]);
    });

    await t.test(`a replacement adopted during renewal survives a late ${failure}`, async t => {
      const { credential, tokenId, runnerId, start, replace } = await trialAtCheckout(t);
      const { run } = await start();
      await prisma.appToken.update({ where: { id: tokenId }, data: { tokenExpiresAt: new Date(Date.now() + 86_400_000) } });
      const [code, first] = await replace();
      assert.equal(code, 200);
      const adopted = first.seats[0].tokenId;
      assert.notEqual(adopted, tokenId);
      const original = prisma.$transaction;
      const interrupted = new Error('state report interrupted');
      let readBoth = false;
      // A different connection adopts the first reply while this request is deciding what to keep.
      prisma.$transaction = async (operation, ...options) => {
        if (readBoth && failure === 'report') {
          prisma.$transaction = original;
          throw interrupted;
        }
        const result = await original.call(prisma, tx => afterRead(tx.appToken, 'findMany', async ({ where }) => {
          if (readBoth || where.runnerId !== runnerId) return;
          readBoth = true;
          await prisma.appToken.update({ where: { id: tokenId }, data: { isRevoked: true, revokedAt: new Date() } });
        }, () => operation(tx)), ...options);
        if (readBoth && failure === 'finish')
          await prisma.agentRun.update({ where: { id: run.id }, data: { state: 'finished', endedAt: new Date() } });
        return result;
      };
      try {
        const next = runners.fetchSeats(credential, [tokenId], { state: 'working' });
        if (failure === 'report') await assert.rejects(next, error => error === interrupted);
        else assert.equal((await next).seats.length, 0);
      } finally { prisma.$transaction = original; }
      assert.ok(readBoth);
      assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId, isRevoked: false }, select: { id: true } }), [{ id: adopted }]);
    });
  }

  await t.test('a late renewal preserves the replacement already in use when the run finishes', async t => {
    const { runnerId, tokenId, start, refresh, replace } = await trialAtCheckout(t);
    const { run } = await start();
    await prisma.appToken.update({ where: { id: tokenId }, data: { tokenExpiresAt: new Date(Date.now() + 86_400_000) } });
    let adopting = false, adopted;
    const [status, answer] = await afterRead(prisma.appToken, 'findMany', async () => {
      if (adopting) return;
      adopting = true;
      const [code, reply] = await replace();
      assert.equal(code, 200);
      assert.notEqual(reply.seats[0].tokenId, tokenId);
      assert.equal(await me(reply.seats[0].token), 200);
      adopted = reply.seats[0].tokenId;
    }, () => afterRead(prisma, '$transaction', async () => {
      if (adopted) await prisma.agentRun.update({ where: { id: run.id }, data: { state: 'finished', endedAt: new Date() } });
    }, refresh));
    assert.equal(status, 200);
    assert.deepEqual(answer.seats, []);
    assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId, isRevoked: false }, select: { id: true } }), [{ id: adopted }]);
  });

  await t.test('a run ending while renewal or replacement waits prevents issuance', async t => {
    const { runnerId, tokenId, start, refresh, replace } = await trialAtCheckout(t);
    await start();
    const run = await prisma.agentRun.findFirstOrThrow({ where: { runnerId, seatId: ada.id, state: 'running', endedAt: null } });
    await prisma.appToken.update({ where: { id: tokenId }, data: { tokenExpiresAt: new Date(Date.now() + 86_400_000) } });
    const audits = () => prisma.appAuditLog.count({ where: { workspaceId: 'lv', action: 'agent_token.created' } });
    const before = await audits();
    for (const renewal of [true, false]) {
      await prisma.agentRun.update({ where: { id: run.id }, data: { leaseUntil: run.leaseUntil } });
      let pending;
      await prisma.$transaction(async tx => {
        if (renewal) await tx.$queryRaw`SELECT "id" FROM "Project" WHERE "id" = ${project} FOR UPDATE`;
        else await tx.$queryRaw`SELECT "id" FROM "AgentSeat" WHERE "id" = ${ada.id} FOR UPDATE`;
        pending = renewal ? refresh() : replace();
        assert.ok(await waitsFor(renewal ? 'Project' : 'AgentSeat'), 'mint must reach the row lock');
        await tx.agentRun.update({ where: { id: run.id }, data: renewal
          ? { leaseUntil: new Date(0) } : { state: 'finished', endedAt: new Date() } });
      }, { timeout: 10000 });
      const [status, answer] = await pending;
      assert.equal(status, 200);
      assert.deepEqual(answer.seats, []);
      assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId }, select: { id: true, isRevoked: true } }),
        [{ id: tokenId, isRevoked: false }], renewal ? 'expiry during renewal' : 'finish during replacement');
      assert.equal(await audits(), before);
    }
  });
};

module.exports.repeatedReports = async function repeatedReports(t, {
  sharedSeat, runners, room, history, loadTokens, prisma, load, deps, seats, globals, savedRoom, checkDeadlines,
  makeSeat, otherRunner, delayDelivery, tokens, timedRunners,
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

  for (const paused of [true, false]) for (const scenario of ['original', 'second seat', 'unmeasured', 'replacement']) await t.test(
    `a late ${paused ? 'working' : 'pause'} report cannot change capacity at revocation (${scenario})`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `state at loss ${paused} ${scenario}`, false);
    const sibling = scenario === 'second seat', measured = scenario !== 'unmeasured';
    const other = sibling && await makeSeat(`still connected ${paused}`, 'owner', seat.workspaceId);
    if (other) t.after(() => seats.retireSeat({ workspaceId: seat.workspaceId, actorId: 'owner', seatId: other.id }));
    const selected = other ? [seat, other] : [seat];
    const empty = measured ? { state: 'working', rooms: selected.map(row => ({ ...room(row), room: 0 })) } : { state: 'paused' };
    const own = await runners.fetchSeats(personal.credential, [], empty);
    const held = (await runners.fetchSeats(pool.credential, [], { state: 'working', rooms: measured ? selected.map(room) : [] })).seats;
    const have = held.map(row => row.tokenId);
    let tokenId = held.find(row => row.id === seat.id).tokenId;
    if (paused) await runners.fetchSeats(pool.credential, have, { state: 'paused' });
    const events = await history(seat), start = events.at(-1).createdAt;
    assert.equal(events.at(-1).action, paused ? 'agent_seat.no_room' : 'agent_seat.room_back');
    const loss = new Date(start.getTime() + 5 * 60_000);
    let now = loss.getTime() - 250;
    class Clock extends Date { constructor(value = now) { super(value); } }
    const issuer = loadTokens(Clock);
    if (scenario === 'replacement') {
      const renewing = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats, '@/lib/agent-tokens': issuer }, { ...globals, Date: Clock });
      const [next] = (await renewing.fetchSeats(pool.credential, [])).seats;
      assert.ok(next.token && next.tokenId !== tokenId);
      assert.equal(await issuer.revokeAgentToken({ ...input, tokenId }), true);
      tokenId = next.tokenId;
      have[0] = tokenId;
    }
    const client = prisma.$extends({ query: { async $queryRaw({ args, query }) {
      const rows = await query(args);
      if (now < loss.getTime() && rows.some(row => row.id === tokenId && row.runnerId === pool.id)) {
        now += 250;
        assert.equal(await issuer.revokeAgentToken({ ...input, tokenId }), true);
        now += 250;
      }
      return rows;
    } } });
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats, '@/lib/prisma': { prisma: client } }, { ...globals, Date: Clock });
    const reply = await service.fetchSeats(pool.credential, have, { state: paused ? 'working' : 'paused' });
    assert.equal(reply.seats.find(row => row.id === seat.id).problem, 'handoff_unavailable');
    if (other) {
      t.after(() => runners.runnerGoodbye(pool.credential));
      assert.equal(reply.seats.find(row => row.id === other.id).tokenId, held.find(row => row.id === other.id).tokenId);
      assert.equal((await savedRoom(other)).room, paused ? 80 : 0);
      await checkDeadlines(other, paused ? null : new Date(now), new Date(now));
    } else assert.equal((await service.runnerGoodbye(pool.credential)).revokedTokens, 0);
    for (const minute of [6, 7]) {
      now = start.getTime() + minute * 60_000;
      await service.fetchSeats(personal.credential, own.seats.map(row => row.tokenId), empty);
      assert.deepEqual(await history(seat), paused ? events : [...events, { action: 'agent_seat.no_room', createdAt: loss }]);
      await checkDeadlines(seat, paused ? start : loss, new Date(now));
    }
  });

  for (const reverse of [false, true]) for (const repeat of ['figure', 'pause', 'figure after expiry']) await t.test(
    `a late ${repeat} preserves the last positive loss (reverse cleanup ${reverse})`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `late ${repeat} ${reverse}`, false);
    const peer = await otherRunner('company', undefined, seat.workspaceId);
    for (const box of [pool, peer]) t.after(() => runners.runnerGoodbye(box.credential));
    await runners.fetchSeats(personal.credential, [], { state: 'working', rooms: [{ ...room(seat), room: 0 }] });
    const zero = await savedRoom(seat);
    const a = await delayDelivery(t, seat, pool, { state: 'working', rooms: [room(seat)] });
    const report = { state: 'working', rooms: [{ ...room(seat), room: 90 }] };
    const b = await delayDelivery(t, seat, peer, report);
    const events = await history(seat);
    let now = Date.now() + 1000, loss;
    class Clock extends Date { constructor(value = now) { super(value); } }
    const issuer = loadTokens(Clock);
    const client = prisma.$extends({ query: { async $queryRaw({ args, query }) {
      const rows = await query(args);
      if (!loss && rows.some(row => row.id === b.tokenId && row.runnerId === peer.id)) {
        now += 250;
        assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: a.tokenId }), true);
        now += 250;
        loss = new Date(now);
        if (repeat === 'figure after expiry') await prisma.appToken.update({ where: { id: b.tokenId }, data: { tokenExpiresAt: loss } });
        else assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: b.tokenId }), true);
        now += 250;
      }
      return rows;
    } } });
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats, '@/lib/prisma': { prisma: client } }, { ...globals, Date: Clock });
    const reply = await service.fetchSeats(peer.credential, [b.tokenId], repeat === 'pause' ? { state: 'paused' } : { rooms: report.rooms });
    assert.equal(reply.seats[0].problem, 'handoff_unavailable');
    assert.ok(loss);
    if (repeat === 'pause') assert.equal((await prisma.agentRunner.findUniqueOrThrow({ where: { id: peer.id } })).state, 'paused');
    else {
      const reading = await prisma.agentSeatRoom.findUniqueOrThrow({ where: { seatId_runnerId: { seatId: seat.id, runnerId: peer.id } } });
      assert.deepEqual([reading.room, reading.at], [90, new Date(now)]);
    }
    const expected = [...events, { action: 'agent_seat.no_room', createdAt: loss }];
    assert.deepEqual(await history(seat), expected);
    await checkDeadlines(seat, loss, new Date(now));
    for (const pending of reverse ? [b, a] : [a, b]) {
      now += 250;
      assert.equal((await pending.finish(now)).seats[0].problem, 'handoff_unavailable');
      assert.deepEqual(await savedRoom(seat), zero);
      assert.deepEqual(await history(seat), expected);
      await checkDeadlines(seat, loss, new Date(now));
    }
  });

  for (const [scenario, zeroState] of [
    ['positive peer'], ['alone'], ['renewed'], ['paused zero', 'paused'], ['full disk with zero', 'disk_full'],
  ]) for (const goodbyeFirst of [true, false]) await t.test(
    scenario === 'positive peer' ? `a working peer without a figure outlasts a positive peer (goodbye first ${goodbyeFirst})`
      : `the last working runner without a figure sets both waits (${scenario}, goodbye first ${goodbyeFirst})`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `last working peer ${scenario} ${goodbyeFirst}`, false);
    const measured = scenario === 'positive peer';
    const peer = measured ? await otherRunner('company', undefined, seat.workspaceId) : pool;
    await runners.fetchSeats(personal.credential, [], { state: zeroState ?? 'paused', rooms: zeroState ? [{ ...room(seat), room: 0 }] : [] });
    const zero = zeroState && await savedRoom(seat);
    if (measured) await runners.fetchSeats(pool.credential, [], { state: 'working', rooms: [room(seat)] });
    const pending = await delayDelivery(t, seat, peer, { state: 'working' });
    const events = await history(seat);
    let now = Date.now() + 1000;
    class Clock extends Date { constructor(value = now) { super(value); } }
    const issuer = loadTokens(Clock);
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-tokens': issuer, '@/lib/agent-seats': seats }, { ...globals, Date: Clock });
    if (measured) await service.runnerGoodbye(pool.credential);
    let tokenId = pending.tokenId;
    if (scenario === 'renewed') {
      const [renewal] = (await service.fetchSeats(peer.credential, [])).seats;
      assert.ok(renewal.token && renewal.tokenId !== tokenId);
      now += 250;
      assert.equal(await issuer.revokeAgentToken({ ...input, tokenId }), true);
      tokenId = renewal.tokenId;
    }
    assert.deepEqual(await history(seat), events);
    await checkDeadlines(seat, null, new Date(now));
    now = zero ? zero.roomAt.getTime() + 5 * 60_000 : now + 250;
    const loss = new Date(now);
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId }), true);
    for (const goodbye of [goodbyeFirst, !goodbyeFirst]) {
      now += 250;
      if (goodbye) assert.equal((await service.runnerGoodbye(peer.credential)).revokedTokens, 0);
      else assert.equal((await pending.finish(now)).seats[0].problem, 'handoff_unavailable');
      if (zero) assert.deepEqual(await savedRoom(seat), zero);
      assert.deepEqual(await history(seat), [...events, { action: 'agent_seat.no_room', createdAt: loss }]);
      await checkDeadlines(seat, loss, new Date(now));
    }
  });

  for (const zero of [true, false]) await t.test(`a delayed state-only withdrawal restores both waits ${zero ? 'with zero' : 'without figures'}`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `overlapping pause ${zero}`, false);
    t.after(() => runners.runnerGoodbye(pool.credential));
    const own = await runners.fetchSeats(personal.credential, [], zero ? { state: 'working', rooms: [room(seat)] } : { state: 'paused' });
    const pending = await delayDelivery(t, seat, pool, { state: zero ? 'working' : 'paused' });
    if (zero) await runners.fetchSeats(personal.credential, [own.seats[0].tokenId], { state: 'paused', rooms: [{ ...room(seat), room: 0 }] });
    else await runners.fetchSeats(pool.credential, [pending.tokenId], { state: 'working' });
    assert.equal((await savedRoom(seat)).room, null);
    const events = await history(seat);
    assert.deepEqual(events.slice(-2).map(row => row.action), zero ? [] : ['agent_seat.no_room', 'agent_seat.room_back']);
    assert.equal(await tokens.revokeAgentToken({ ...input, tokenId: pending.tokenId }), true);
    const { revokedAt } = await prisma.appToken.findUniqueOrThrow({ where: { id: pending.tokenId } });
    const now = new Date(revokedAt.getTime() + 750);
    assert.equal((await pending.finish(now.getTime())).seats[0].problem, 'handoff_unavailable');
    assert.equal((await savedRoom(seat)).room, zero ? 0 : null);
    assert.deepEqual(await history(seat), [...events, { action: 'agent_seat.no_room', createdAt: revokedAt }]);
    await checkDeadlines(seat, revokedAt, now);
  });

  const repeatReport = async (seat, personal, tokenId, since, report = { state: 'paused' }) => {
    const events = await history(seat);
    let now;
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats }, {
      ...globals, Date: class extends Date { constructor(value = now) { super(value); } },
    });
    for (const minute of [6, 7]) {
      now = since.getTime() + minute * 60_000;
      await service.fetchSeats(personal.credential, [tokenId], report);
      if (report.rooms) assert.deepEqual((await savedRoom(seat)).roomAt, new Date(now));
      assert.deepEqual(await history(seat), events);
      await checkDeadlines(seat, since, new Date(now));
    }
  };

  for (const poll of [false, true]) for (const zeroFirst of [true, false]) for (const reverse of [false, true]) await t.test(
    `a working peer counts only if it outlasts the zero (zero first ${zeroFirst}, reverse cleanup ${reverse}, quiet poll ${poll})`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `zero coverage ${zeroFirst} ${reverse} ${poll}`, false);
    const peer = await otherRunner('company', undefined, seat.workspaceId);
    for (const box of [pool, peer]) t.after(() => runners.runnerGoodbye(box.credential));
    const [own] = (await runners.fetchSeats(personal.credential, [], { state: 'paused', rooms: poll ? [{ ...room(seat), room: 0 }] : [] })).seats;
    const zero = await delayDelivery(t, seat, pool, { state: 'working', rooms: [{ ...room(seat), room: 0 }] });
    const worker = await delayDelivery(t, seat, peer, { state: 'working' });
    const events = await history(seat), start = events.at(-1).createdAt;
    assert.equal(events.at(-1).action, 'agent_seat.no_room');
    const [first, last] = zeroFirst ? [zero, worker] : [worker, zero];
    const loss = new Date(start.getTime() + 5 * 60_000);
    let now = start.getTime() + 60_000;
    class Clock extends Date { constructor(value = now) { super(value); } }
    const issuer = loadTokens(Clock);
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: first.tokenId }), true);
    now = loss.getTime();
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: last.tokenId }), true);
    if (poll) {
      now += 30_000;
      const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats }, { ...globals, Date: Clock });
      await service.fetchSeats(personal.credential, [own.tokenId]);
      assert.deepEqual(await history(seat), events);
    }
    now += 60_000;
    for (const pending of reverse ? [worker, zero] : [zero, worker]) {
      assert.equal((await pending.finish(now)).seats[0].problem, 'handoff_unavailable');
      assert.deepEqual(await history(seat), zeroFirst ? [...events, { action: 'agent_seat.no_room', createdAt: loss }] : events);
      await checkDeadlines(seat, zeroFirst ? loss : start, new Date(now));
    }
  });

  for (const stale of [false, true]) for (const state of ['paused', 'disk_full', 'working', 'zero only']) await t.test(
    `a fresh zero keeps both waits through a masked worker's goodbye and repeated ${state} reports (stale figure ${stale})`, async t => {
    const { seat, personal, pool } = await sharedSeat(t, `masked worker ${state} ${stale}`, false);
    let now = Date.now() + 1000;
    class Clock extends Date { constructor(value = now) { super(value); } }
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats, '@/lib/agent-tokens': loadTokens(Clock) }, { ...globals, Date: Clock });
    if (stale) {
      const [held] = (await service.fetchSeats(pool.credential, [], { state: 'working', rooms: [room(seat)] })).seats;
      for (let i = 0; i < 2; i++) {
        now += 8 * 60_000;
        await service.fetchSeats(pool.credential, [held.tokenId]);
      }
    }
    const rooms = [{ ...room(seat), room: 0 }];
    const [own] = (await service.fetchSeats(personal.credential, [], { state: 'working', rooms })).seats;
    const zero = await savedRoom(seat);
    if (!stale) await service.fetchSeats(pool.credential, [], { state: 'working' });
    now += 5 * 60_000;
    assert.equal((await service.runnerGoodbye(pool.credential)).revokedTokens, 1);
    assert.deepEqual(await history(seat), [{ action: 'agent_seat.no_room', createdAt: zero.roomAt }]);
    const report = state === 'zero only' ? { rooms } : state === 'working' ? { state, rooms } : { state };
    await repeatReport(seat, personal, own.tokenId, zero.roomAt, report);
    if (report.rooms) {
      const peer = await otherRunner('company', undefined, seat.workspaceId);
      t.after(() => runners.runnerGoodbye(peer.credential));
      now = zero.roomAt.getTime() + 8 * 60_000;
      await service.fetchSeats(peer.credential, [], report);
      now += 30_000;
      await service.fetchSeats(personal.credential, [own.tokenId], report);
      await checkDeadlines(seat, zero.roomAt, new Date(now));
    }
  });

  for (const action of ['goodbye', 'remove', 'renew']) await t.test(
    `a repeated company zero still masks the departed worker after ${action} clears the cache`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `departing zero ${action}`, false);
    const worker = await otherRunner('company', undefined, seat.workspaceId);
    const { service, at, setMinute } = timedRunners();
    const [owner] = (await service.fetchSeats(personal.credential, [], { state: 'paused' })).seats;
    const rooms = [{ ...room(seat), room: 0 }];
    setMinute(1);
    const [held] = (await service.fetchSeats(pool.credential, [], { state: 'working', rooms })).seats;
    const events = await history(seat);
    assert.deepEqual(events.at(-1), { action: 'agent_seat.no_room', createdAt: at(1) });
    setMinute(2);
    await service.fetchSeats(worker.credential, [], { state: 'working' });
    setMinute(5);
    await service.runnerGoodbye(worker.credential);
    setMinute(6);
    await service.fetchSeats(pool.credential, [held.tokenId], { rooms });
    assert.deepEqual((await savedRoom(seat)).roomAt, at(6));
    setMinute(7);
    if (action === 'goodbye') await service.runnerGoodbye(pool.credential);
    else if (action === 'remove') await service.removeRunner(input);
    else {
      await service.renewRunnerTokens(input);
      t.after(() => runners.runnerGoodbye(pool.credential));
    }
    assert.deepEqual(await savedRoom(seat), { room: null, roomAt: null, roomProgram: null });
    await checkDeadlines(seat, at(1), at(7));
    setMinute(8);
    await service.fetchSeats(personal.credential, [owner.tokenId], { state: 'paused' });
    assert.deepEqual(await history(seat), events);
    await checkDeadlines(seat, at(1), at(8));
  });

  for (const reverse of [false, true]) for (const [newerLast, refresh = '', state = 'working', figure = 90] of [
    [false], [true], [true, ' report'], [true, ' renewal'], [true, '', 'working', 0], [true, '', 'working', null], [true, '', 'paused'], [true, '', 'disk_full'],
    [true, ' report', 'working', 0], [true, ' renewal', 'working', 0], [true, ' report', 'paused'], [true, ' report', 'disk_full'],
  ]) await t.test(
    `both waits start at the last working runner's loss (reverse cleanup ${reverse}, newer lost last ${newerLast}${refresh}${state === 'working' && figure === 90 ? '' : `, ${state} ${figure}`})`, async t => {
    const { seat, personal, pool } = await sharedSeat(t, `last peer ${reverse} ${newerLast}${refresh} ${state} ${figure}`, false);
    const peer = await otherRunner('company', undefined, seat.workspaceId);
    for (const box of [pool, peer]) t.after(() => runners.runnerGoodbye(box.credential));
    const [own] = (await runners.fetchSeats(personal.credential, [], { state: 'working', rooms: [{ ...room(seat), room: 0 }] })).seats;
    const zero = await savedRoom(seat);
    const a = await delayDelivery(t, seat, pool, { state: 'working', rooms: [room(seat)] });
    const b = await delayDelivery(t, seat, peer, { state, rooms: figure === null ? [] : [{ ...room(seat), room: figure }] });
    const available = state === 'working' && figure > 0;
    assert.equal((await savedRoom(seat)).room, available ? 90 : 80);
    const events = await history(seat), last = new Date(Date.now() + 1000);
    const [first, second] = newerLast ? [a, b] : [b, a];
    const earlier = new Date(last.getTime() - 750);
    await prisma.appToken.update({ where: { id: first.tokenId }, data: { isRevoked: true, revokedAt: earlier } });
    const renew = refresh === ' renewal';
    if (refresh) {
      const at = last.getTime() - 500;
      class Clock extends Date {
        constructor(value = at) { super(value); }
        static now() { return at; }
      }
      const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-tokens': loadTokens(Clock), '@/lib/agent-seats': seats }, { ...globals, Date: Clock });
      const report = state === 'working' ? { state, rooms: [{ ...room(seat), room: figure }] } : { state };
      const [updated] = (await service.fetchSeats(peer.credential, renew ? [] : [second.tokenId], report)).seats;
      assert.equal(updated.tokenId !== second.tokenId, renew);
      assert.deepEqual((await savedRoom(seat)).roomAt, state === 'working' ? new Date(at) : zero.roomAt);
      if (!available) {
        assert.deepEqual(await history(seat), [...events, { action: 'agent_seat.no_room', createdAt: earlier }]);
        await checkDeadlines(seat, earlier, new Date(at));
      }
      if (renew) await prisma.appToken.update({ where: { id: updated.tokenId }, data: { tokenExpiresAt: last } });
    }
    const revokedAt = renew ? new Date(last.getTime() - 250) : last;
    await prisma.appToken.update({ where: { id: second.tokenId }, data: newerLast && !refresh && figure ? { tokenExpiresAt: last } : { isRevoked: true, revokedAt } });
    const since = available ? last : earlier;
    for (const item of reverse ? [b, a] : [a, b]) {
      const now = new Date(last.getTime() + 750);
      assert.equal((await item.finish(now.getTime())).seats[0].problem, 'handoff_unavailable');
      assert.deepEqual(await savedRoom(seat), zero);
      assert.deepEqual(await history(seat), [...events, { action: 'agent_seat.no_room', createdAt: since }]);
      await checkDeadlines(seat, since, now);
    }
    if (figure === null) await repeatReport(seat, personal, own.tokenId, since);
  });
};

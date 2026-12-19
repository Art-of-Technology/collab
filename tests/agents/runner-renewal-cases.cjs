const assert = require('node:assert/strict');
const deliveryCases = require('./runner-delivery-cases.cjs');

module.exports = async function runnerRenewalCases(t, fixtures) {
  const {
    prisma, seats, runners, ada, ben, company, personalBox, ordinaryRenewal, trialAtCheckout,
    ask, post, me, fetchAda, authenticateToken, goodbyeRoute, loadRunners, loadTokens,
    timedMiddleware, renewalClock, afterRead, setPendingDeadline, startTimeout, waitsFor,
    tokens, setTrialOwnerActive, poolSeat, primary, another, lvAdmin, lvOwner, project,
  } = fixtures;
  const status = active => prisma.workspaceMember.update({ where: { userId_workspaceId: { workspaceId: 'lv', userId: ada.userId } },
    data: { status: active } });
  const pauseAda = async (issuer, input) => {
    assert.equal(input.name, ada.name);
    await status(false);
    try {
      const result = await issuer.createAgentToken(input);
      assert.equal(result.error, 'paused');
      return result;
    } finally { await status(true); }
  };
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
        if (input.name === ada.name && change === 'paused') return pauseAda(tokens, input);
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

  await deliveryCases(t, { ...fixtures, pauseAda }, status);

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
    // Exercise an issuer clock ahead of the revocation without depending on database latency.
    const issuerAt = at + (connection === 'new' && separate === 'revoked' && !failRead ? 500 : 0);
    const service = loadRunners(class extends Date { constructor(value = at) { super(value); } }, loadTokens(renewalClock(issuerAt)), client);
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
      await setPendingDeadline(replacement.tokenId, new Date(deadline));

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
          : afterRead(tx.appToken, 'updateMany', async ({ data }) => {
            if (!data.isRevoked) return;
            retiredDuringWrite = (await held(tx)).isRevoked;
            advance();
          }, () => operation(tx)), ...options);
      let result;
      try { result = await authenticate(replacement.token); } finally { prisma.$transaction = transact; }
      assert.equal(now, deadline + delay);
      assert.equal(result.error?.statusCode, 401);
      assert.equal(result.error.code, delay === 0 ? 'invalid_token' : 'token_expired');
      if (phase === 'retirement') assert.equal(retiredDuringWrite, true);
      if (equal) {
        const row = await prisma.appToken.findUniqueOrThrow({ where: { id: replacement.tokenId }, select: { createdAt: true, updatedAt: true } });
        assert.deepEqual(row.updatedAt, retired ? new Date(deadline - 1) : row.createdAt);
      } else assert.equal(await me(token), 200);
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
      if (audit) await setPendingDeadline(replacement.tokenId, pendingDeadline);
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
      const [adopted] = first.seats;
      assert.notEqual(adopted.tokenId, tokenId);
      const active = () => prisma.appToken.findMany({ where: { runnerId, isRevoked: false }, select: { id: true } });
      const original = prisma.$transaction;
      const interrupted = new Error('state report interrupted');
      let used = false;
      // The retry selected the old connection. Complete first use before issuance takes the account lock.
      const retry = loadRunners(Date, { createAgentToken: async input => {
        assert.deepEqual((await active()).map(row => row.id).sort(), [tokenId, adopted.tokenId].sort());
        assert.equal(await me(adopted.token), 200);
        assert.deepEqual(await active(), [{ id: adopted.tokenId }]);
        const row = await prisma.appToken.findUniqueOrThrow({ where: { id: adopted.tokenId } });
        assert.ok(row.updatedAt > row.createdAt, 'the replacement must already be in use');
        used = true;
        const minted = await tokens.createAgentToken(input);
        if (failure === 'report') interruptReports(interrupted);
        else await prisma.agentRun.update({ where: { id: run.id }, data: { state: 'finished', endedAt: new Date() } });
        return minted;
      } });
      try {
        const next = retry.fetchSeats(credential, [tokenId], { state: 'working' });
        if (failure === 'report') await assert.rejects(next, error => error === interrupted);
        else assert.equal((await next).seats.length, 0);
      } finally { prisma.$transaction = original; }
      assert.ok(used);
      assert.deepEqual(await active(), [{ id: adopted.tokenId }]);
      assert.equal(await me(adopted.token), 200);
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
  cleanupRunner, fetchFor, runnersAt, lostRoom, next, status,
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
    assert.deepEqual(events.at(-1), { action: 'agent_seat.no_room', createdAt: at(0) });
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
    await checkDeadlines(seat, at(0), at(7));
    setMinute(8);
    await service.fetchSeats(personal.credential, [owner.tokenId], { state: 'paused' });
    assert.deepEqual(await history(seat), events);
    await checkDeadlines(seat, at(0), at(8));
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
      if (renew) assert.equal(await prisma.$executeRaw`UPDATE "AppToken" SET "tokenExpiresAt" = ${last}
        WHERE id = ${updated.tokenId} AND "updatedAt" = "createdAt"`, 1);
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

  for (const reverse of [false, true]) for (const [action, scenario = 'zero'] of [
    ['renew'], ['remove'], ['goodbye'], ['renew', 'recovery'], ['renew', 'state only'],
  ]) await t.test(`${action} preserves both waits from the last working peer's loss (${scenario}, reverse cleanup ${reverse})`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `peer departure ${action} ${scenario} ${reverse}`, false);
    const peer = await otherRunner('company', undefined, seat.workspaceId);
    cleanupRunner(t, pool);
    if (action === 'renew') cleanupRunner(t, peer);
    const stateOnly = scenario === 'state only';
    const empty = stateOnly ? { state: 'paused' } : { state: 'working', rooms: [{ ...room(seat), room: 0 }] };
    await fetchFor(runners, personal, [], empty);
    const original = await savedRoom(seat);
    const a = await delayDelivery(t, seat, pool, { state: 'working', rooms: stateOnly ? [] : [room(seat)] });
    const b = await delayDelivery(t, seat, peer, empty);
    const events = await history(seat);
    assert.deepEqual(events.map(row => row.action), ['agent_seat.no_room', 'agent_seat.room_back']);
    assert.equal(await tokens.revokeAgentToken({ ...input, tokenId: a.tokenId }), true);
    const { revokedAt } = await prisma.appToken.findUniqueOrThrow({ where: { id: a.tokenId } });
    let now = revokedAt.getTime() + 250;
    const service = runnersAt(() => now);
    if (scenario === 'recovery') {
      await fetchFor(service, peer, [b.tokenId], { state: 'working', rooms: [{ ...room(seat), room: 90 }] });
      assert.equal((await savedRoom(seat)).room, 90);
      await checkDeadlines(seat, null, new Date(now));
    }
    now += 500;
    const manage = { ...input, runnerId: peer.id };
    if (action === 'renew') await service.renewRunnerTokens(manage);
    else if (action === 'remove') await service.removeRunner(manage);
    else await service.runnerGoodbye(peer.credential);
    const since = scenario === 'recovery' ? new Date(now) : revokedAt;
    const checkWait = async () => {
      assert.deepEqual(await savedRoom(seat), original);
      assert.deepEqual(await history(seat), [...events, lostRoom(since)]);
      await checkDeadlines(seat, since, new Date(now));
    };
    await checkWait();
    for (const pending of reverse ? [b, a] : [a, b]) {
      now += 250;
      assert.equal((await pending.finish(now)).seats[0].problem, 'handoff_unavailable');
      await checkWait();
    }
  });

  for (const trial of [true, false]) await t.test(`a delayed ${trial ? 'trial' : 'company'} withdrawal leaves the replacement seat and its waits untouched`, async t => {
    const personal = await otherRunner('person', undefined, 'w');
    cleanupRunner(t, personal);
    await fetchFor(runners, personal, [], { state: 'paused' });
    const seat = await makeSeat(`reused during delivery ${trial}`, 'member');
    const pool = await otherRunner('company', trial ? { seatId: seat.id } : undefined, 'w');
    const pending = await delayDelivery(t, seat, pool, { state: 'working' });
    await seats.retireSeat({ workspaceId: 'w', actorId: 'owner', seatId: seat.id });
    const replacement = await makeSeat(seat.name, 'owner');
    assert.equal(replacement.id, seat.id);
    t.after(() => seats.retireSeat({ workspaceId: 'w', actorId: 'owner', seatId: seat.id }));
    const before = await history(replacement), cached = await savedRoom(replacement);
    if (trial) await assert.rejects(pending.finish(), { code: 'runner_refused' });
    else {
      assert.equal((await pending.finish()).seats.some(row => row.id === seat.id), false);
      await runners.renewRunnerTokens({ workspaceId: 'w', actorId: 'owner', runnerId: pool.id });
      assert.deepEqual(await history(replacement), before);
      await runners.runnerGoodbye(pool.credential);
    }
    assert.equal(await prisma.appToken.count({ where: { runnerId: pool.id, userId: seat.userId, isRevoked: false } }), 0);
    assert.deepEqual(await savedRoom(replacement), cached);
    assert.deepEqual(await history(replacement), before);
    await checkDeadlines(replacement, null);
  });

  for (const change of ['owner', 'same owner', 'reassigned', 'role', 'custom role', 'trial role', 'trial custom role']) await t.test(
    `a company report cannot follow a seat changed after selection (${change})`, async t => {
    const seat = await makeSeat(`selection ${change}`, 'member');
    const trial = change.startsWith('trial');
    const pool = await otherRunner('company', trial ? { seatId: seat.id } : undefined, 'w');
    cleanupRunner(t, pool);
    const retire = () => seats.retireSeat({ workspaceId: 'w', actorId: 'owner', seatId: seat.id });
    t.after(retire);
    const initial = await fetchFor(runners, pool);
    const have = initial.seats.filter(row => change !== 'same owner' || row.id !== seat.id).map(row => row.tokenId);
    const custom = change.endsWith('custom role') && await prisma.agentCustomRole.create({
      data: { workspaceId: 'w', name: `New ${change}`, baseRole: 'developer', instructions: 'Test fixtures' },
    });
    let replacement;
    const client = prisma.$extends({ query: { agentSeat: { async findMany({ args, query }) {
      const rows = await query(args);
      if (!replacement) {
        if (change.endsWith('role')) replacement = await prisma.agentSeat.update({ where: { id: seat.id },
          data: custom ? { customRoleId: custom.id } : { role: 'reviewer' } });
        else if (change === 'reassigned') replacement = await prisma.agentSeat.update({ where: { id: seat.id }, data: { ownerId: 'owner' } });
        else {
          await retire();
          replacement = await makeSeat(seat.name, change === 'owner' ? 'owner' : 'member');
        }
      }
      return rows;
    } } } });
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats, '@/lib/prisma': { prisma: client } }, globals);
    const reply = await fetchFor(service, pool, have, { state: 'working', rooms: trial ? [room(seat)] : [room(seat), room(next)] });
    assert.equal(replacement.id, seat.id);
    assert.deepEqual(Array.from(reply.refused), [seat.id]);
    assert.equal(reply.seats.some(row => row.id === seat.id), false);
    if (!trial) assert.equal(reply.seats.find(row => row.id === next.id).tokenId, initial.seats.find(row => row.id === next.id).tokenId);
    assert.deepEqual(await prisma.agentSeatRoom.findMany({ where: { runnerId: pool.id }, select: { seatId: true } }), trial ? [] : [{ seatId: next.id }]);
    assert.deepEqual(await savedRoom(replacement), { room: null, roomAt: null, roomProgram: null });
    assert.deepEqual(await history(replacement), []);
    if (change !== 'reassigned') assert.equal(await prisma.appToken.count({ where: { userId: seat.userId, runnerId: pool.id } }), 1);
    if (custom) {
      const fresh = await fetchFor(runners, pool, have);
      assert.equal('customRoleId' in fresh.seats.find(row => row.id === seat.id), false);
    }
  });

  for (const [kind, revokeAt, last] of [['personal', null, 200], ['company', null, 200], ['company', 50, 100], ['company', 150, 150]]) await t.test(
    `the last ${kind} connection lost during report commit starts both waits at +${last}ms`, async t => {
    const { seat, personal, pool } = await sharedSeat(t, `last loss ${kind} ${last}`, false);
    cleanupRunner(t, pool);
    const [source, peer] = kind === 'personal' ? [personal, pool] : [pool, personal];
    await fetchFor(runners, peer, [], { state: 'working', rooms: [{ ...room(seat), room: 0 }] });
    const zero = await savedRoom(seat);
    const [held] = (await fetchFor(runners, source)).seats;
    const [pending] = (await fetchFor(runners, source)).seats;
    const start = Date.now() + 1000;
    for (const [token, offset] of [[held, 100], [pending, 200]]) {
      await prisma.$executeRaw`UPDATE "AppToken" SET "tokenExpiresAt" = ${new Date(start + offset)} WHERE id = ${token.tokenId}`;
    }
    let now = start, reports = 0;
    const client = prisma.$extends({ query: {
      agentRunner: { update({ args, query }) { reports++; return query(args); } },
      async $queryRaw({ args, query }) {
        if (reports && now === start && (await savedRoom(seat)).room === 80) {
          if (revokeAt) await prisma.appToken.update({ where: { id: pending.tokenId }, data: { isRevoked: true, revokedAt: new Date(start + revokeAt) } });
          now += revokeAt === 50 ? 75 : 750;
        } else if (now > start) now = start + 750;
        return query(args);
      },
    } });
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats, '@/lib/prisma': { prisma: client } }, {
      ...globals, Date: class extends Date { constructor(value = now) { super(value); } },
    });
    const [row] = (await fetchFor(service, source, [held.tokenId], { state: 'working', rooms: [room(seat)] })).seats;
    assert.deepEqual([reports, row.tokenId, row.expiresAt, row.problem], [1, null, null, 'handoff_unavailable']);
    assert.deepEqual(await savedRoom(seat), zero);
    assert.deepEqual((await history(seat)).at(-1), lostRoom(new Date(start + last)));
    await checkDeadlines(seat, new Date(start + last), new Date(now));
    assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId: source.id }, orderBy: { createdAt: 'asc' }, select: { id: true, revokedAt: true } }),
      [{ id: held.tokenId, revokedAt: null }, { id: pending.tokenId, revokedAt: revokeAt && new Date(start + revokeAt) }]);
  });

  for (const trial of [false, true]) await t.test(`removing a ${trial ? 'trial' : 'company runner'} while the seat owner is inactive restores their zero`, async t => {
    const seat = await makeSeat(`inactive owner ${trial}`, 'member');
    const personal = await runners.startPairing('member');
    await runners.admitRunner({ workspaceId: 'w', actorId: 'member', code: personal.code });
    cleanupRunner(t, personal);
    t.after(() => seats.retireSeat({ workspaceId: 'w', actorId: 'owner', seatId: seat.id }));
    await fetchFor(runners, personal, [], { state: 'working', rooms: [{ ...room(seat), room: 0 }] });
    const zero = await savedRoom(seat);
    const pool = await otherRunner('company', trial ? { seatId: seat.id } : undefined, 'w');
    await fetchFor(runners, pool, [], { state: 'working', rooms: [room(seat)] });
    assert.equal((await savedRoom(seat)).room, 80);
    await status(false);
    try { await runners.removeRunner({ workspaceId: 'w', actorId: 'owner', runnerId: pool.id }); }
    finally { await status(true); }
    const { removedAt } = await prisma.agentRunner.findUniqueOrThrow({ where: { id: pool.id } });
    assert.deepEqual(await savedRoom(seat), zero);
    await checkDeadlines(seat, removedAt);
  });

  for (const [renewed, state] of [[false, 'working'], [true, 'working'], ['revoked', 'working'], ['quick', 'paused']]) await t.test(
    `a new seat cannot postpone another seat's loss (renewed ${renewed}, ${state})`, async t => {
    const seat = await makeSeat('earlier loss ' + renewed, 'member');
    t.after(() => seats.retireSeat({ workspaceId: 'w', actorId: 'owner', seatId: seat.id }));
    const personal = await runners.startPairing('member');
    await runners.admitRunner({ workspaceId: 'w', actorId: 'member', code: personal.code });
    cleanupRunner(t, personal);
    const pool = await otherRunner('company', undefined, 'w');
    const { service, issuer, at, setMinute } = timedRunners();
    await fetchFor(service, personal, [], { rooms: [{ ...room(seat), room: 0 }] });
    const zero = await savedRoom(seat);
    setMinute(1);
    let { seats: held } = await fetchFor(service, pool, [], { state: 'working', rooms: [room(seat)] });
    if (renewed) {
      setMinute(renewed === 'quick' ? 1.25 : 2);
      if (renewed === true) await service.renewRunnerTokens({ workspaceId: 'w', actorId: 'owner', runnerId: pool.id });
      else assert.ok(await issuer.revokeAgentToken({ workspaceId: 'w', actorId: 'owner', tokenId: held.find(row => row.id === seat.id).tokenId }));
      setMinute(renewed === 'quick' ? 1.5 : 3);
      held = (await fetchFor(service, pool, [], { state: 'working' })).seats;
    }
    const cached = await savedRoom(seat);
    assert.equal(cached.room, 80);
    const { tokenId } = held.find(row => row.id === seat.id);
    setMinute(5);
    assert.equal(await issuer.revokeAgentToken({ workspaceId: 'w', actorId: 'owner', tokenId }), true);
    if (!renewed) {
      const before = await history(seat);
      const reply = await fetchFor(service, personal, [], { ended: [{ run: 'previous', program: 'test' }] });
      assert.deepEqual(Array.from(reply.refusedRuns), ['previous']);
      assert.deepEqual(await history(seat), before);
      assert.equal((await savedRoom(seat)).room, 80);
    }
    const other = await makeSeat('new connection ' + renewed, 'owner');
    t.after(() => seats.retireSeat({ workspaceId: 'w', actorId: 'owner', seatId: other.id }));
    await status(false);
    try {
      setMinute(6);
      const reply = await fetchFor(service, pool, held.map(row => row.tokenId), { state });
      assert.ok(reply.seats.find(row => row.id === other.id)?.tokenId);
      assert.ok(!reply.seats.some(row => row.id === seat.id));
      assert.deepEqual(await savedRoom(seat), cached);
    } finally { await status(true); }
    setMinute(7);
    await service.runnerGoodbye(pool.credential);
    assert.deepEqual(await savedRoom(seat), zero);
    assert.deepEqual((await history(seat)).at(-1), lostRoom(at(5)));
    await checkDeadlines(seat, at(5), at(7));
  });
};

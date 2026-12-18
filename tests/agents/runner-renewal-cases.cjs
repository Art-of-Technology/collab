const assert = require('node:assert/strict');

module.exports = async function runnerRenewalCases(t, {
  prisma, seats, runners, ada, ben, company, ordinaryRenewal, me, fetchAda, authenticateToken,
  loadRunners, loadTokens, timedMiddleware, renewalClock, afterRead, delayedError,
}) {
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
};

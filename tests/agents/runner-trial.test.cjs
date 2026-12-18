const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('../security/helpers.cjs');
const { seatsDatabase } = require('./seats-db.cjs');

test('one seat for a company trial', async t => {
  const scopes = ['issues:read', 'issues:write', 'user:read'];
  const db = await seatsDatabase(async prisma => {
    await prisma.user.createMany({ data: ['owner', 'member'].map(id => ({ id, name: id, email: id + '@example.test' })) });
    for (const id of ['w', 'other', 'isolated']) {
      await prisma.workspace.create({ data: { id, name: id, slug: id, ownerId: 'owner' } });
      await prisma.project.create({ data: { id, workspaceId: id, name: id, slug: id, issuePrefix: 'P' } });
    }
    await prisma.workspaceMember.create({ data: { id: 'membership', workspaceId: 'w', userId: 'member' } });
    await prisma.app.create({ data: { id: 'agent', name: 'agent', slug: 'collab-agent', publisherId: 'system', status: 'PUBLISHED',
      visibility: 'PRIVATE', isSystemApp: true, scopes: { create: scopes.map(scope => ({ scope })) } } });
  });
  t.after(db.stop);
  const { prisma } = db;
  const database = { prisma }, zod = require('zod'), crypto = require('node:crypto');
  const globals = { Date, Buffer, console, URL, process: { env: { NEXTAUTH_URL: 'https://collab.test' } } };
  const handoffs = load('src/lib/agent-handoffs.ts', { 'node:crypto': crypto, 'node:buffer': require('node:buffer'), zod,
    '@/lib/prisma': database, '@/lib/issue-finder': load('src/lib/issue-finder.ts', { '@/lib/prisma': database }), '@/lib/oauth-scopes': load('src/lib/oauth-scopes.ts') }, globals);
  const loadTokens = clock => load('src/lib/agent-tokens.ts', { crypto, '@/lib/prisma': database,
    '@/lib/apps/crypto': { encryptToken: async value => Buffer.from(value), getEncryptionKey: () => {} } }, { ...globals, Date: clock });
  const tokens = loadTokens(Date);
  const deps = { crypto, '@/lib/prisma': database, '@/lib/agent-handoffs': handoffs, '@/lib/agent-tokens': tokens };
  const seats = load('src/lib/agent-seats.ts', { ...deps, '@/lib/issue-assignee': load('src/lib/issue-assignee.ts', { './agent-handoffs': handoffs }) }, globals);
  const runners = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats }, globals);
  const route = as => load('src/app/api/workspaces/[workspaceId]/agent-runners/route.ts', {
    zod, 'next/server': { NextResponse: Response }, '@/lib/auth-options': { authOptions: {} }, '@/lib/agent-runners': runners,
    '@/lib/request-session': { getServerSession: async () => ({ user: { id: as } }) },
  }, globals);
  const admit = async (as, body) => {
    const response = await route(as).POST(new Request('https://collab.test/api', { method: 'POST', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', Origin: 'https://collab.test' } }), { params: Promise.resolve({ workspaceId: 'w' }) });
    return [response.status, await response.json()];
  };
  const makeSeat = async (name, ownerId, workspaceId = 'w', byRunner = true) =>
    (await seats.createSeat({ workspaceId, projectId: workspaceId, actorId: 'owner', ownerId, name, role: 'developer', byRunner, expiresInDays: 30 })).seat;
  const chosen = await makeSeat('selected', 'member'), next = await makeSeat('other seat', 'owner');
  const away = await makeSeat('another workspace', 'owner', 'other'), hand = await makeSeat('hand', 'owner', 'w', false);
  const status = value => prisma.workspaceMember.update({ where: { id: 'membership' }, data: { status: value } });
  const pairing = await runners.startPairing('one');
  const body = { code: pairing.code, kind: 'company', trial: { seatId: chosen.id } };
  const connect = async (request = body) => {
    const [code, result] = await admit('owner', request);
    assert.equal(code, 201, result.error);
    return result.runner;
  };

  await t.test('trial choices show the workspace role name alongside its built-in role', async () => {
    const role = await prisma.agentCustomRole.create({ data: { workspaceId: 'w', name: 'QA Tester', baseRole: 'developer', instructions: 'Test fixtures' } });
    const assign = customRoleId => prisma.agentSeat.update({ where: { id: next.id }, data: { customRoleId } });
    await assign(role.id);
    try {
      const get = async viewer => (await route(viewer).GET(new Request('https://collab.test/api'),
        { params: Promise.resolve({ workspaceId: 'w' }) })).json();
      const { trialSeats } = await get('owner');
      const choice = trialSeats.find(seat => seat.id === next.id);
      assert.equal(choice.role, 'developer');
      assert.equal(choice.customRole, 'QA Tester');
      assert.equal(trialSeats.find(seat => seat.id === chosen.id).customRole, null);
      assert.equal((await get('member')).trialSeats, undefined);
    } finally {
      await assign(null);
    }
  });

  await t.test('only authorized company admission can bind an eligible seat', async () => {
    const choices = await runners.listRunners('w', 'owner');
    assert.deepEqual(Array.from(choices.trialSeats, s => s.id).sort(), [chosen.id, next.id].sort());
    assert.equal((await runners.listRunners('w', 'member')).trialSeats, undefined);
    assert.equal((await admit('member', body))[0], 403);
    for (const trial of [null, {}, true, { seatId: chosen.id, runs: 2 }]) {
      assert.equal((await admit('owner', { ...body, trial }))[0], 400);
    }
    for (const seatId of [null, 1, '', ' ', 'a b', chosen.id + '\n', 'a\u0000b', '\uD800', '\uDFFF', 'x'.repeat(129)]) {
      const request = { ...body, trial: { seatId } };
      assert.equal((await admit('owner', request))[0], 400);
      await assert.rejects(runners.admitRunner({ workspaceId: 'w', actorId: 'owner', ...request }), { code: 'invalid_request', status: 400 });
    }
    assert.equal((await admit('owner', { ...body, kind: 'person' }))[0], 400);
    const denied = async seatId => assert.equal((await admit('owner', { ...body, trial: { seatId } }))[0], 422);
    for (const seatId of [away.id, hand.id, 'missing']) await denied(seatId);
    await status(false);
    try { await denied(chosen.id); } finally { await status(true); }
    await prisma.project.update({ where: { id: 'w' }, data: { isArchived: true } });
    try { await denied(chosen.id); } finally { await prisma.project.update({ where: { id: 'w' }, data: { isArchived: false } }); }
    assert.equal(await prisma.agentRunner.count({ where: { workspaceId: 'w' } }), 0);
  });

  const runner = await connect();
  const admin = () => ({ workspaceId: 'w', actorId: 'owner', runnerId: runner.id });
  const fetch = (have = [], report) => runners.fetchSeats(pairing.credential, have, report);
  const row = async as => (await runners.listRunners('w', as)).company.find(r => r.id === runner.id);
  const room = seat => ({ seat: seat.id, room: 80, program: 'test' });
  await t.test('delivery and capacity never include a second seat', async () => {
    assert.equal(runner.trial.seatId, chosen.id);
    assert.equal((await row('owner')).seats, 1);
    assert.equal((await row('member')).trial.seatId, undefined);
    const first = await fetch([], { rooms: [room(chosen), room(next)], state: 'working' });
    assert.deepEqual(Array.from(first.seats, seat => seat.id), [chosen.id]);
    assert.equal(first.runner.kind, 'company');
    assert.equal(first.runner.ownerId, null);
    assert.equal(first.seats[0].ownerId, 'member');
    assert.ok(first.seats[0].token);
    assert.deepEqual(Array.from(first.refused), [next.id]);
    const held = [first.seats[0].tokenId];
    assert.deepEqual((await prisma.agentSeatRoom.findMany()).map(r => r.seatId), [chosen.id]);
    const now = new Date();
    const readings = await seats.runnerRooms(prisma, [chosen.id, next.id], now);
    for (const holders of [runners.seatRunnerHolders(readings, now), await runners.seatRunners(prisma, [chosen.id, next.id])]) {
      assert.deepEqual(Array.from(holders.get(chosen.id), row => [row.runnerId, row.tokenState, row.room.room]), [[runner.id, 'held', 80]]);
      assert.equal(holders.get(next.id).length, 0);
    }
    assert.equal(seats.bestRoom(readings.get(chosen.id), now).room.room, 80);
    const kept = await fetch(held);
    assert.deepEqual(Array.from(kept.seats, seat => seat.id), [chosen.id]);
    assert.equal(kept.seats[0].ownerId, 'member');
    assert.equal(kept.seats[0].token, undefined);
    const where = { userId_workspaceId: { userId: chosen.userId, workspaceId: 'w' } };
    await prisma.workspaceMember.update({ where, data: { status: false } });
    try {
      const paused = await fetch();
      assert.deepEqual(Array.from(paused.seats, seat => [seat.id, seat.ownerId, seat.problem, seat.token]),
        [[chosen.id, 'member', 'paused', undefined]]);
    } finally { await prisma.workspaceMember.update({ where, data: { status: true } }); }
    await fetch(held, { state: 'paused' });
    await status(false);
    try {
      const inactive = await fetch(held, { state: 'working', rooms: [room(chosen)] });
      assert.equal(inactive.seats.length, 0);
      assert.deepEqual(Array.from(inactive.refused), [chosen.id]);
      assert.equal((await fetch(held)).seats.length, 0);
      assert.equal((await row('owner')).seats, 0);
    } finally { await status(true); }
    assert.equal((await prisma.agentRunner.findUniqueOrThrow({ where: { id: runner.id } })).state, 'paused');
    await fetch(held, { state: 'working' });
    await runners.renewRunnerTokens(admin());
    assert.ok((await fetch(held)).seats[0].token);
    assert.equal(await prisma.appToken.count({ where: { runnerId: runner.id, userId: { not: chosen.userId } } }), 0);
  });

  await t.test('first use and renewal never widen the runner', async () => {
    const { checkout, actOnRun } = load('src/lib/agent-runs.ts', {
      zod, '@/lib/agent-seats': seats, '@/lib/agent-tokens': tokens, '@/lib/prisma': database,
      '@/lib/forge/legacy-write-guard': { assertLegacyIssueWriteAllowed: async () => {} },
      '@/lib/permissions': load('src/lib/permissions.ts', { './prisma': database }, { console }),
      '@/lib/notification-issue-events': { tellIssueEvent: () => {} }, '@/lib/issue-comment-acks': { recordCommentAcks: async () => {} },
    }, globals);
    await prisma.projectStatus.createMany({ data: ['to_do', 'in_progress', 'done'].map((name, order) => ({
      id: name, name, displayName: name, projectId: 'w', order, isFinal: name === 'done',
    })) });
    await prisma.issue.create({ data: { id: 'i', title: 'only', workspaceId: 'w', projectId: 'w', issueKey: 'P-1',
      statusId: 'to_do', assigneeId: chosen.userId } });
    // Use the identity returned by seat delivery, including after renewal.
    const caller = async seat => {
      const token = await prisma.appToken.findUniqueOrThrow({ where: { id: seat.tokenId },
        select: { userId: true, runnerId: true, app: { select: { id: true, slug: true } } } });
      assert.equal(token.runnerId, runner.id);
      assert.equal(token.userId, chosen.userId);
      return { user: { id: token.userId }, workspace: { id: 'w' }, app: token.app,
        installation: { id: 'system_' + seat.tokenId }, token: { runnerId: token.runnerId } };
    };
    const claim = who => checkout(who, { issue: 'i', generation: 'g', runner: 'test' });
    const { run } = await claim(await caller((await fetch()).seats[0]));
    const used = (await row('owner')).trial.usedAt;
    assert.ok(used);
    await runners.renewRunnerTokens(admin());
    const live = await fetch();
    assert.equal(live.seats[0].id, chosen.id);
    assert.equal(live.runner.trial.usedAt.getTime(), used.getTime());
    assert.equal((await row('owner')).seats, 0);
    // A waiting job with a live lease may still renew its selected seat.
    await prisma.agentRun.update({ where: { id: run.id }, data: { state: 'waiting' } });
    await prisma.appToken.update({ where: { id: live.seats[0].tokenId }, data: { tokenExpiresAt: new Date(Date.now() + 86_400_000) } });
    const renewal = await fetch([live.seats[0].tokenId]);
    assert.deepEqual(Array.from(renewal.seats, seat => seat.id), [chosen.id]);
    assert.ok(renewal.seats[0].token);
    assert.notEqual(renewal.seats[0].tokenId, live.seats[0].tokenId);
    const renewed = await caller(renewal.seats[0]);

    const tokenCount = () => prisma.appToken.count({ where: { runnerId: runner.id } });
    const before = await tokenCount();
    const held = [renewal.seats[0].tokenId];
    for (const state of ['running', 'waiting']) {
      await prisma.agentRun.update({ where: { id: run.id }, data: { state, leaseUntil: run.leaseUntil } });
      await prisma.issue.update({ where: { id: run.issueId }, data: { deletedAt: new Date() } });
      try {
        assert.equal((await fetch(held)).seats.length, 0, `${state} run in Trash returned a held seat`);
        assert.equal((await fetch()).seats.length, 0, `${state} run in Trash returned a fresh token`);
      } finally {
        await prisma.issue.update({ where: { id: run.issueId }, data: { deletedAt: null } });
      }
      const restored = await fetch(held);
      assert.deepEqual(Array.from(restored.seats, seat => [seat.id, seat.tokenId, seat.token]), [[chosen.id, held[0], undefined]]);
      assert.equal(restored.runner.trial.usedAt.getTime(), used.getTime());

      await prisma.agentRun.update({ where: { id: run.id }, data: { leaseUntil: new Date(0) } });
      assert.equal((await fetch(held)).seats.length, 0, `expired ${state} lease returned a held seat`);
      assert.equal((await fetch()).seats.length, 0, `expired ${state} lease returned a fresh token`);
    }
    assert.equal(await tokenCount(), before);
    await prisma.agentRun.update({ where: { id: run.id }, data: { state: run.state, leaseUntil: run.leaseUntil } });

    await actOnRun(renewed, run.id, { event: 'renew', generation: 'g' });
    await assert.rejects(claim(renewed), { code: 'runner_trial_used' });
    await actOnRun(renewed, run.id, { event: 'finish', generation: 'g', outcome: 'done',
      note: ['Done', 'Decisions', 'Evidence', 'Next'].map(h => '## ' + h + '\nVerified').join('\n') });
    const sibling = await prisma.agentRun.create({ data: { workspaceId: 'w', seatId: chosen.id, issueId: 'i', userId: chosen.userId,
      runner: 'test', generation: 'g', runnerId: null, state: 'finished', endedAt: new Date() } });
    const ended = await fetch(held, {
      rooms: [room(chosen), room(next)], ended: [run, sibling].map(r => ({ run: r.id, program: 'test' })),
    });
    assert.equal(ended.seats.length, 0);
    assert.equal(ended.runner.kind, 'company');
    assert.equal(ended.runner.ownerId, null);
    assert.deepEqual(Array.from(ended.refused), [chosen.id, next.id]);
    assert.deepEqual(Array.from(ended.refusedRuns), [sibling.id]);
    assert.equal((await prisma.agentRun.findUniqueOrThrow({ where: { id: run.id } })).program, 'test');
    assert.equal((await prisma.agentRun.findUniqueOrThrow({ where: { id: sibling.id } })).program, null);
    await runners.renewRunnerTokens(admin());
    assert.equal((await fetch()).seats.length, 0);
    assert.equal(await prisma.appToken.count({ where: { runnerId: runner.id, isRevoked: false } }), 0);
    await prisma.issue.delete({ where: { id: 'i' } });
    assert.equal((await fetch()).seats.length, 0);
    assert.equal((await row('owner')).trial.usedAt.getTime(), used.getTime());
    await runners.removeRunner(admin());
    await assert.rejects(fetch(), { code: 'runner_refused' });
  });

  await t.test('company fetch identifies each seat owner and leaves personal responses alone', async () => {
    const company = await runners.startPairing('ordinary');
    await connect({ code: company.code, kind: 'company' });
    const owners = answer => {
      assert.equal(answer.runner.kind, 'company');
      assert.equal(answer.runner.ownerId, null);
      assert.equal(answer.runner.trial, undefined);
      assert.deepEqual(Array.from(answer.seats, seat => [seat.id, seat.ownerId]).sort(), [[chosen.id, 'member'], [next.id, 'owner']].sort());
    };
    const fresh = await runners.fetchSeats(company.credential, []);
    owners(fresh);
    const held = await runners.fetchSeats(company.credential, fresh.seats.map(seat => seat.tokenId));
    owners(held);
    assert.ok(held.seats.every(seat => seat.token === undefined));
    const own = await runners.startPairing('personal');
    await connect({ code: own.code, kind: 'person' });
    const personal = await runners.fetchSeats(own.credential, []);
    assert.equal(personal.runner.ownerId, 'owner');
    assert.equal(personal.runner.kind, undefined);
    assert.equal(personal.runner.trial, undefined);
    assert.deepEqual(Array.from(personal.seats, seat => [seat.id, seat.ownerId]), [[next.id, undefined]]);
  });

  const fetchTrial = async seat => {
    const { code, credential } = await runners.startPairing(seat.name);
    const { id } = await connect({ code, kind: 'company', trial: { seatId: seat.id } });
    const first = await runners.fetchSeats(credential, []);
    assert.deepEqual(Array.from(first.seats, row => row.id), [seat.id]);
    assert.ok(first.seats[0].tokenId);
    return { id, credential, tokenId: first.seats[0].tokenId };
  };

  const otherRunner = async (kind, trial, workspaceId = 'other') => {
    const { code, credential } = await runners.startPairing(kind);
    const { runner } = await runners.admitRunner({ workspaceId, actorId: 'owner', code, kind, trial });
    return { id: runner.id, credential };
  };
  const savedRoom = (seat = away) => prisma.agentSeat.findUniqueOrThrow({ where: { id: seat.id },
    select: { room: true, roomAt: true, roomProgram: true } });
  const history = (seat = away) => prisma.appAuditLog.findMany({ where: { actorId: seat.userId,
    action: { in: ['agent_seat.no_room', 'agent_seat.room_back'] } }, orderBy: { createdAt: 'asc' },
    select: { action: true, createdAt: true } });
  const hasTrialHistory = async (seat, runnerId) => {
    const rows = await seats.runnerRooms(prisma, [seat.id], new Date());
    const source = rows.get(seat.id).find(row => row.id === runnerId);
    assert.ok(source);
    return 'onTrialSeat' in source;
  };
  const checkDeadlines = async (seat, since, now = new Date()) => {
    assert.deepEqual(await seats.noRoomDue(prisma, seat, now), since && new Date(since.getTime() + 10 * 60_000));
    assert.deepEqual(await seats.noRoomDue(prisma, seat, now, seats.STARTED_MOVE_MS), since && new Date(since.getTime() + 30 * 60_000));
  };

  await t.test('a quiet company poll preserves the zero and its history on rollback and interrupted delivery', async t => {
    const pool = await otherRunner('company');
    t.after(() => runners.runnerGoodbye(pool.credential));
    const first = await runners.fetchSeats(pool.credential, [], { state: 'working', rooms: [{ ...room(away), room: 0 }] });
    const zero = await savedRoom(), events = await history();
    assert.equal(zero.room, 0);
    assert.deepEqual(events.map(event => event.action), ['agent_seat.no_room']);
    for (const minutes of [1, 8, 15, 16]) for (const rollback of [true, false]) {
      const now = zero.roomAt.getTime() + minutes * 60_000;
      const interrupted = new Error(rollback ? 'issuance rolled back' : 'final read failed');
      const transact = prisma.$transaction;
      let issued;
      prisma.$transaction = (work, ...options) => transact.call(prisma, async tx => {
        if (issued && options[0]?.isolationLevel === 'RepeatableRead') throw interrupted;
        const result = await work(tx);
        if (result?.id) {
          issued = result.id;
          if (rollback) throw interrupted;
        }
        return result;
      }, ...options);
      const peer = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats }, {
        ...globals, Date: class extends Date { constructor(value = now) { super(value); } },
      });
      try { await assert.rejects(peer.fetchSeats(pool.credential, []), error => error === interrupted); }
      finally { prisma.$transaction = transact; }
      assert.ok(issued);
      assert.deepEqual(await prisma.appToken.findUnique({ where: { id: issued }, select: { isRevoked: true } }),
        rollback ? null : { isRevoked: true });
      assert.deepEqual(await savedRoom(), zero);
      assert.deepEqual(await history(), events);
    }
    assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId: pool.id, isRevoked: false }, select: { id: true } }),
      [{ id: first.seats[0].tokenId }]);
  });

  // These fresh pools first read the eligible seats, then check delivery after issuance.
  const interruptDelivery = async (pool, poll, during) => {
    const interrupted = new Error('final read failed');
    const transact = prisma.$transaction;
    prisma.$transaction = async (work, ...options) => {
      if (options[0]?.isolationLevel !== 'RepeatableRead' || !await prisma.appToken.count({ where: { runnerId: pool.id } }))
        return transact.call(prisma, work, ...options);
      prisma.$transaction = transact;
      await during?.();
      throw interrupted;
    };
    try { await assert.rejects(poll, error => error === interrupted); }
    finally { prisma.$transaction = transact; }
  };

  await t.test("a failed first quiet company poll preserves eight minutes of the paused owner's wait", async t => {
    const personal = await otherRunner('person'), pool = await otherRunner('company');
    t.after(() => runners.runnerGoodbye(pool.credential));
    t.after(() => runners.runnerGoodbye(personal.credential));
    await runners.fetchSeats(personal.credential, [], { state: 'paused', rooms: [{ ...room(away), room: 0 }] });
    const zero = await savedRoom(), events = await history();
    assert.equal(zero.room, 0);
    assert.equal(events.at(-1).action, 'agent_seat.no_room');
    const now = events.at(-1).createdAt.getTime() + 8 * 60_000;
    const due = new Date(now + 2 * 60_000);
    assert.deepEqual(await seats.noRoomDue(prisma, away, new Date(now)), due);
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats }, {
      ...globals, Date: class extends Date { constructor(value = now) { super(value); } },
    });
    await interruptDelivery(pool, () => service.fetchSeats(pool.credential, []));
    assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId: pool.id }, select: { isRevoked: true } }), [{ isRevoked: true }]);
    assert.deepEqual(await savedRoom(), zero);
    assert.deepEqual(await history(), events);
    assert.deepEqual(await seats.noRoomDue(prisma, away, new Date(now)), due);
  });

  const sharedSeat = async (t, name, trial) => {
    const seat = await makeSeat(name, 'owner', 'isolated');
    const personal = await otherRunner('person', undefined, seat.workspaceId);
    const pool = await otherRunner('company', trial ? { seatId: seat.id } : undefined, seat.workspaceId);
    t.after(() => runners.runnerGoodbye(personal.credential));
    t.after(() => seats.retireSeat({ workspaceId: seat.workspaceId, actorId: 'owner', seatId: seat.id }));
    return { seat, personal, pool, input: { workspaceId: seat.workspaceId, actorId: 'owner', runnerId: pool.id } };
  };

  const timedRunners = (capacity = seats) => {
    const start = Date.now() + 1000, at = minute => new Date(start + minute * 60_000);
    let now = start;
    class Clock extends Date {
      constructor(value = now) { super(value); }
      static now() { return now; }
    }
    const issuer = loadTokens(Clock);
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': capacity, '@/lib/agent-tokens': issuer }, { ...globals, Date: Clock });
    return { service, issuer, Clock, at, setMinute(minute) { now = +at(minute); } };
  };

  for (const report of [{}, { state: 'paused' }]) await t.test(`a ${report.state || 'silent'} poll keeps the previous contact for capacity`, async t => {
    const { seat, pool } = await sharedSeat(t, 'contact', false);
    t.after(() => runners.runnerGoodbye(pool.credential));
    const seen = [];
    const { service, issuer, at, setMinute } = timedRunners({ ...seats, async touchCompanyRunner(db, workspaceId, id, now) {
      assert.equal(workspaceId, seat.workspaceId);
      const where = { id: pool.id };
      seen.push(+(await db.agentRunner.findUniqueOrThrow({ where })).lastSeenAt);
      await db.agentRunner.update({ where: { id }, data: { lastSeenAt: now } });
    } });
    const { seats: [held] } = await service.fetchSeats(pool.credential, [], { state: 'working' });
    setMinute(4);
    await service.fetchSeats(pool.credential, [held.tokenId], { state: 'working' });
    setMinute(10.5);
    await issuer.revokeAgentToken({ workspaceId: seat.workspaceId, actorId: 'owner', tokenId: held.tokenId });
    for (const minute of [11, 11.5]) {
      setMinute(minute);
      await service.fetchSeats(pool.credential, [held.tokenId], report);
    }
    assert.deepEqual(seen, [+at(4)]);
  });

  await t.test('a working trial can outlast a cached figure from another runner', async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, 'cached peer', true);
    const early = await otherRunner('company', undefined, seat.workspaceId);
    t.after(() => runners.runnerGoodbye(early.credential));
    const { service, issuer, at, setMinute } = timedRunners();
    await service.fetchSeats(personal.credential, [], { state: 'paused' });
    setMinute(1);
    const { seats: [peer] } = await service.fetchSeats(early.credential, [], { rooms: [room(seat)] });
    setMinute(2);
    const { seats: [worker] } = await service.fetchSeats(pool.credential, [], { state: 'working' });
    for (const [minute, reply] of [[3, peer], [5, worker]]) {
      setMinute(minute);
      assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: reply.tokenId }), true);
    }
    setMinute(7);
    await service.runnerGoodbye(pool.credential);
    assert.deepEqual((await history(seat)).at(-1), { action: 'agent_seat.no_room', createdAt: at(5) });
    await checkDeadlines(seat, at(5), at(7));
  });

  await t.test('a silent reconnection outlives its old figure until it leaves', async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, 'silent reconnect', false);
    const { service, at, setMinute } = timedRunners();
    const { seats: [owner] } = await service.fetchSeats(personal.credential, [], { state: 'paused' });
    setMinute(1);
    const { seats: [old] } = await service.fetchSeats(pool.credential, [], { rooms: [room(seat)] });
    setMinute(2);
    await service.renewRunnerTokens(input);
    setMinute(3);
    const { seats: [next] } = await service.fetchSeats(pool.credential, []);
    assert.ok(next.tokenId && next.tokenId !== old.tokenId);
    for (const minute of [8, 16]) {
      setMinute(minute);
      await service.fetchSeats(personal.credential, [owner.tokenId]);
      await service.fetchSeats(pool.credential, [next.tokenId]);
    }
    setMinute(18);
    await service.runnerGoodbye(pool.credential);
    await checkDeadlines(seat, at(18), at(18));
  });

  await t.test('a replacement minted after expiry cannot revive a peer on a slower clock', async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, 'clock reversal', true);
    const early = await otherRunner('company', undefined, seat.workspaceId);
    t.after(() => runners.runnerGoodbye(early.credential));
    const { service, issuer, at, setMinute } = timedRunners();
    await service.fetchSeats(personal.credential, [], { state: 'paused' });
    setMinute(1);
    const { seats: [worker] } = await service.fetchSeats(pool.credential, [], { rooms: [room(seat)] });
    setMinute(2);
    const { seats: [peer] } = await service.fetchSeats(early.credential, [], { rooms: [{ ...room(seat), room: 60 }] });
    await prisma.appToken.update({ where: { id: peer.tokenId }, data: { tokenExpiresAt: at(5) } });
    setMinute(5 + 1 / 60);
    const { seats: [next] } = await service.fetchSeats(early.credential, []);
    assert.ok(next.tokenId && next.tokenId !== peer.tokenId);
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: next.tokenId }), true);
    setMinute(4.5);
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: worker.tokenId }), true);
    setMinute(4.9);
    await service.runnerGoodbye(pool.credential);
    await checkDeadlines(seat, at(4.5), at(4.9));
  });

  for (const kind of ['person', 'company', 'trial']) for (const token of ['revoked', 'held', 'renewing']) await t.test(
    `a listed but paused seat cannot overwrite the ${kind} runner's state or room${token === 'revoked' ? '' : ' with a ' + token + ' token'}`, async t => {
    const { seat, personal, pool } = await sharedSeat(t, `denied ${kind} ${token}`, kind === 'trial');
    t.after(() => runners.runnerGoodbye(pool.credential));
    const holder = kind === 'person' ? personal : pool;
    const { service, issuer, at, setMinute } = timedRunners();
    const { seats: [issued] } = await service.fetchSeats(holder.credential, [], { state: 'working', rooms: [room(seat)] });
    assert.equal(issued.id, seat.id);
    const where = { seatId_runnerId: { seatId: seat.id, runnerId: holder.id } };
    const before = await prisma.agentSeatRoom.findUniqueOrThrow({ where });
    assert.equal(before.room, 80);
    setMinute(2);
    if (token === 'revoked') assert.equal(await issuer.revokeAgentToken({ workspaceId: seat.workspaceId, actorId: 'owner', tokenId: issued.tokenId }), true);
    else {
      if (token === 'renewing') await prisma.appToken.update({ where: { id: issued.tokenId }, data: { tokenExpiresAt: at(5) } });
      await prisma.workspaceMember.update({ where: { userId_workspaceId: { workspaceId: seat.workspaceId, userId: seat.userId } }, data: { status: false } });
    }
    setMinute(3);
    const reply = await service.fetchSeats(holder.credential, [issued.tokenId], { state: 'paused', rooms: [{ ...room(seat), room: 0 }] });
    assert.equal(reply.seats[0].problem, 'paused');
    assert.equal(reply.seats[0].tokenId, null);
    assert.deepEqual(Array.from(reply.refused ?? []), [seat.id]);
    assert.equal((await prisma.agentRunner.findUniqueOrThrow({ where: { id: holder.id } })).state, 'working');
    assert.deepEqual(await prisma.agentSeatRoom.findUniqueOrThrow({ where }), before);
  });

  await t.test('refused figures leave another connected seat’s zero and both waits intact', async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, 'connected zero', false);
    const blocked = await makeSeat('refused figure', 'owner', seat.workspaceId);
    t.after(() => seats.retireSeat({ workspaceId: seat.workspaceId, actorId: 'owner', seatId: blocked.id }));
    const { service, issuer, at, setMinute } = timedRunners();
    const own = await service.fetchSeats(personal.credential, [], { state: 'paused', rooms: [{ ...room(seat), room: 0 }] });
    const zero = await savedRoom(seat), events = await history(seat);
    assert.equal(zero.room, 0);
    setMinute(1);
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: own.seats.find(row => row.id === blocked.id).tokenId }), true);
    setMinute(7);
    const peer = await service.fetchSeats(pool.credential, []);
    for (const [box, initial, minute] of [[personal, own, 8], [pool, peer, 8.5]]) {
      setMinute(minute);
      const held = initial.seats.find(row => row.id === seat.id).tokenId;
      const reply = await service.fetchSeats(box.credential, [held], { rooms: [room(blocked)] });
      assert.deepEqual(Array.from(reply.refused), [blocked.id]);
      assert.equal(reply.seats.find(row => row.id === seat.id).tokenId, held);
      assert.deepEqual((await prisma.agentRunner.findUniqueOrThrow({ where: { id: box.id } })).lastSeenAt, at(minute));
      assert.deepEqual(await savedRoom(seat), zero);
      assert.deepEqual(await history(seat), events);
    }
    setMinute(9);
    await service.runnerGoodbye(pool.credential);
    await checkDeadlines(seat, at(0), at(9));
  });

  await t.test('a refused trial report cannot undo an earlier pause', async t => {
    const { seat, personal, pool } = await sharedSeat(t, 'silent trial refusal', true);
    const { service, issuer, at, setMinute } = timedRunners();
    await service.fetchSeats(personal.credential, [], { state: 'paused' });
    await service.renewRunnerTokens({ workspaceId: seat.workspaceId, actorId: 'owner', runnerId: personal.id });
    const { seats: [held] } = await service.fetchSeats(pool.credential, []);
    setMinute(0.5);
    assert.equal(await issuer.revokeAgentToken({ workspaceId: seat.workspaceId, actorId: 'owner', tokenId: held.tokenId }), true);
    setMinute(0.4);
    const { seats: [reply], refused } = await service.fetchSeats(pool.credential, [], { state: 'working', rooms: [room(seat)] });
    assert.equal(reply.tokenId, null);
    assert.deepEqual(Array.from(refused ?? []), [seat.id]);
    await checkDeadlines(seat, at(0), at(0.4));
    setMinute(1);
    await service.runnerGoodbye(pool.credential);
    await checkDeadlines(seat, at(0), at(1));
  });

  for (const kind of ['person', 'company']) for (const figure of [false, true]) for (const recent of [false, true]) for (const pause of [false, true]) await t.test(
    `${kind} report reads the preceding contact before ${pause ? 'pausing' : 'zero'} (figure ${figure}, recent ${recent})`, async t => {
    const { seat, personal, pool } = await sharedSeat(t, `prior contact ${kind} ${figure} ${recent} ${pause}`, false);
    t.after(() => runners.runnerGoodbye(pool.credential));
    const box = kind === 'person' ? personal : pool;
    const start = Date.now() + 1000, seen = [];
    let now = start;
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': {
      ...seats, async runnerRooms(...args) {
        const rows = await seats.runnerRooms(...args);
        const source = rows.get(seat.id).find(row => row.id === box.id);
        seen.push((source.lastSeenAt.getTime() - start) / 60_000);
        return rows;
      },
    } }, { ...globals, Date: class extends Date { constructor(value = now) { super(value); } } });
    const [held] = (await service.fetchSeats(box.credential, [], { state: 'working', rooms: figure ? [{ ...room(seat), room: 60 }] : [] })).seats;
    assert.deepEqual(seen.splice(0), [0, 0]);
    if (recent) {
      now = start + 4 * 60_000;
      await service.fetchSeats(box.credential, [held.tokenId], { state: 'working' });
      assert.deepEqual(seen.splice(0), [0, 4]);
    }
    now = start + 12 * 60_000;
    await service.fetchSeats(box.credential, [held.tokenId], pause ? { state: 'paused' } : { rooms: [{ ...room(seat), room: 0 }] });
    assert.deepEqual(seen, [recent ? 4 : 0, 12]);
  });

  await t.test('a delayed report preserves a newer contact and the one-minute heartbeat throttle', async t => {
    const { personal, pool } = await sharedSeat(t, 'contact ordering', false);
    t.after(() => runners.runnerGoodbye(pool.credential));
    const [held] = (await runners.fetchSeats(personal.credential, [], { state: 'working' })).seats;
    const seen = async () => (await prisma.agentRunner.findUniqueOrThrow({ where: { id: personal.id } })).lastSeenAt;
    const start = (await seen()).getTime();
    let now = start + 2 * 60_000;
    const clock = { ...globals, Date: class extends Date { constructor(value = now) { super(value); } } };
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats }, clock);
    const client = prisma.$extends({ query: { agentRunner: { async findUnique({ args, query }) {
      const row = await query(args);
      now = start + 4 * 60_000;
      await service.fetchSeats(personal.credential, [held.tokenId], { state: 'working' });
      return row;
    } } } });
    const delayed = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats, '@/lib/prisma': { prisma: client } }, clock);
    await delayed.fetchSeats(personal.credential, [held.tokenId], { state: 'paused' });
    assert.deepEqual(await seen(), new Date(start + 4 * 60_000));
    now += 60_000;
    await service.fetchSeats(personal.credential, [held.tokenId], { state: 'working' });
    assert.deepEqual(await seen(), new Date(start + 4 * 60_000));
    now++;
    await service.fetchSeats(personal.credential, [held.tokenId]);
    assert.deepEqual(await seen(), new Date(now));
  });

  await t.test('losing a working peer and repeating a company pause take constant reads across seats', async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, 'batch wait', false);
    t.after(() => runners.runnerGoodbye(pool.credential));
    let reads = 0, now = Date.now() + 1000, held = [];
    class Clock extends Date { constructor(value = now) { super(value); } }
    const issuer = loadTokens(Clock);
    const client = prisma.$extends({ query: { $queryRaw({ args, query }) { reads++; return query(args); } } });
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats, '@/lib/agent-tokens': issuer,
      '@/lib/prisma': { prisma: client } }, { ...globals, Date: Clock });
    const pause = () => service.fetchSeats(pool.credential, held, { state: 'paused' });
    const measure = async selected => {
      held = (await pause()).seats.map(row => row.tokenId);
      now += 1000;
      await service.fetchSeats(personal.credential, [], { state: 'working' });
      now += 1000;
      const loss = new Date(now);
      reads = 0;
      assert.equal((await service.renewRunnerTokens({ ...input, runnerId: personal.id })).revokedTokens, selected.length);
      const onLoss = reads;
      now += 60_000;
      reads = 0;
      assert.equal((await pause()).seats.length, selected.length);
      assert.ok(onLoss && reads);
      for (const row of selected) await checkDeadlines(row, loss, new Date(now));
      return [onLoss, reads];
    };
    const single = await measure([seat]);
    const batch = [seat];
    for (let i = 1; i < 5; i++) {
      const extra = await makeSeat(`batch wait ${i}`, 'owner', seat.workspaceId);
      t.after(() => seats.retireSeat({ workspaceId: seat.workspaceId, actorId: 'owner', seatId: extra.id }));
      batch.push(extra);
    }
    assert.deepEqual(await measure(batch), single);

    const working = await service.fetchSeats(personal.credential, [], { state: 'working', rooms: batch.map(room) });
    const losses = new Map();
    for (const { id, tokenId } of working.seats) {
      now += 1000;
      assert.equal(await issuer.revokeAgentToken({ ...input, tokenId }), true);
      losses.set(id, new Date(now));
    }
    now += 1000;
    await pause();
    for (const row of batch) await checkDeadlines(row, losses.get(row.id), new Date(now));
    const timelines = await Promise.all(batch.map(history));
    now += 60_000;
    reads = 0;
    assert.equal((await pause()).seats.length, batch.length);
    assert.equal(reads, single[1]);
    assert.deepEqual(await Promise.all(batch.map(history)), timelines);
    for (const row of batch) await checkDeadlines(row, losses.get(row.id), new Date(now));
  });

  await t.test('revoking a spent trial leaves both waits at the last working peer\'s loss', async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, 'spent trial loss', true);
    const peer = await otherRunner('company', undefined, seat.workspaceId);
    for (const box of [pool, peer]) t.after(() => runners.runnerGoodbye(box.credential));
    const [own] = (await runners.fetchSeats(personal.credential, [], { state: 'paused' })).seats;
    const report = { state: 'working', rooms: [room(seat)] };
    const [working] = (await runners.fetchSeats(peer.credential, [], report)).seats;
    const [trial] = (await runners.fetchSeats(pool.credential, [], report)).seats;
    await prisma.agentRunner.update({ where: { id: pool.id }, data: { trialUsedAt: new Date() } });
    const events = await history(seat);
    let now = Date.now() + 1000;
    class Clock extends Date { constructor(value = now) { super(value); } }
    const issuer = loadTokens(Clock);
    const loss = new Date(now);
    for (const { tokenId } of [working, trial]) {
      assert.equal(await issuer.revokeAgentToken({ ...input, tokenId }), true);
      now += 1000;
    }
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats }, { ...globals, Date: Clock });
    await service.fetchSeats(personal.credential, [own.tokenId], { state: 'paused' });
    assert.deepEqual(await history(seat), [...events, { action: 'agent_seat.no_room', createdAt: loss }]);
    await checkDeadlines(seat, loss, new Date(now));
  });

  for (const item of ['room', 'ended']) await t.test(`a rejected ${item} on first trial contact preserves the paused owner's wait`, async t => {
    const { seat, personal, pool } = await sharedSeat(t, `rejected first ${item}`, true);
    await runners.fetchSeats(personal.credential, [], { state: 'paused', rooms: [{ ...room(seat), room: 0 }] });
    const events = await history(seat), zero = await savedRoom(seat);
    assert.deepEqual(events.map(row => row.action), ['agent_seat.no_room']);
    const report = item === 'room' ? { rooms: [room(next)] } : { ended: [{ run: 'previous', program: 'test' }] };
    const reply = await runners.fetchSeats(pool.credential, [], report);
    assert.ok(reply.seats[0].token);
    if (item === 'room') assert.deepEqual(Array.from(reply.refused), [next.id]);
    else assert.deepEqual(Array.from(reply.refusedRuns), ['previous']);
    assert.deepEqual(await history(seat), events);
    assert.deepEqual(await savedRoom(seat), zero);
    await runners.runnerGoodbye(pool.credential);
    assert.deepEqual(await history(seat), events);
    await checkDeadlines(seat, events[0].createdAt);
  });

  for (const contact of ['quiet', 'rejected room', 'rejected run', 'concurrent pause']) await t.test(
    `withdrawing a failed first trial poll preserves the owner's wait history (${contact})`, async t => {
    const concurrent = contact === 'concurrent pause';
    const personal = await otherRunner('person', undefined, 'isolated');
    t.after(() => runners.runnerGoodbye(personal.credential));
    await runners.fetchSeats(personal.credential, [], { state: concurrent ? 'working' : 'paused' });
    const seat = await makeSeat(`failed first trial ${contact}`, 'owner', 'isolated');
    t.after(() => seats.retireSeat({ workspaceId: seat.workspaceId, actorId: 'owner', seatId: seat.id }));
    const pool = await otherRunner('company', { seatId: seat.id }, seat.workspaceId);
    const before = await savedRoom(seat);
    assert.deepEqual(await history(seat), []);
    const interrupted = new Error('trial delivery interrupted');
    const pauseAt = new Date(Date.now() + 1000);
    let now = pauseAt.getTime() - 500;
    const clock = class extends Date { constructor(value = now) { super(value); } };
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats }, { ...globals, Date: clock });
    const client = prisma.$extends({ query: { async $queryRaw({ args, query }) {
      const rows = await query(args);
      if (rows[0]?.tokenExpiresAt) {
        now = pauseAt.getTime();
        if (concurrent) await service.fetchSeats(personal.credential, [], { state: 'paused' });
        now += 750;
        throw interrupted;
      }
      return rows;
    } } });
    const trial = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats, '@/lib/prisma': { prisma: client } }, { ...globals, Date: clock });
    const report = contact === 'rejected room' ? { rooms: [room(next)] }
      : contact === 'rejected run' ? { ended: [{ run: 'previous', program: 'test' }] } : {};
    await assert.rejects(trial.fetchSeats(pool.credential, [], report), error => error === interrupted);
    assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId: pool.id }, select: { isRevoked: true } }), [{ isRevoked: true }]);
    const expected = concurrent ? [{ action: 'agent_seat.no_room', createdAt: pauseAt }] : [];
    assert.deepEqual(await history(seat), expected);
    assert.deepEqual(await savedRoom(seat), before);
    await checkDeadlines(seat, concurrent ? pauseAt : null, new Date(now));
    await service.runnerGoodbye(pool.credential);
    assert.deepEqual(await history(seat), expected);
  });

  for (const quiet of [false, true]) for (const persistent of [false, true]) await t.test(
    `${quiet ? 'quiet' : 'state-only'} withdrawal and a new pause stay atomic through ${persistent ? 'persistent' : 'temporary'} room failure`, async t => {
    const { seat, personal, pool } = await sharedSeat(t, `atomic pause ${quiet} ${persistent}`, false);
    let failed = false, failures = 0;
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': {
      ...seats, async runnerRooms(...args) {
        const rows = await seats.runnerRooms(...args);
        if (failed && (persistent || !failures) && await args[0].appToken.count({ where: { runnerId: pool.id, isRevoked: true } })) {
          failures++;
          throw new Error('room lookup failed');
        }
        return rows;
      },
    } }, globals);
    await interruptDelivery(pool, () => service.fetchSeats(pool.credential, [], quiet ? {} : { state: 'working' }), async () => {
      await runners.fetchSeats(personal.credential, [], { state: 'paused' });
      assert.deepEqual(await history(seat), []);
      failed = true;
    });
    assert.ok(persistent ? failures > 1 : failures === 1);
    const { isRevoked, revokedAt } = await prisma.appToken.findFirstOrThrow({ where: { runnerId: pool.id, userId: seat.userId } });
    assert.equal(isRevoked, !persistent);
    assert.equal(await prisma.agentSeatRoom.count({ where: { seatId: seat.id } }), 0);
    assert.deepEqual(await history(seat), persistent ? [] : [{ action: 'agent_seat.no_room', createdAt: revokedAt }]);
    await checkDeadlines(seat, revokedAt);
    await runners.runnerGoodbye(pool.credential);
    const { removedAt } = await prisma.agentRunner.findUniqueOrThrow({ where: { id: pool.id } });
    await checkDeadlines(seat, revokedAt ?? removedAt);
  });

  for (const outcome of ['personal', 'company overlap', 'trial fallback', 'trial omitted', 'trial recovery', 'trial recovery without gap', 'trial renewed', 'trial renewed without gap', 'trial renewed before report', 'trial recovery paused']) await t.test(
    `a held connection revoked ${outcome === 'trial renewed before report' ? 'before' : 'after'} reporting leaves the surviving room and wait (${outcome})`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `held loss ${outcome}`, outcome !== 'company overlap');
    const early = outcome === 'trial renewed before report';
    const direct = outcome === 'trial recovery' || outcome === 'trial recovery without gap';
    const renewed = outcome === 'trial renewed' || outcome === 'trial renewed without gap';
    const recovered = early || renewed || direct;
    if (!recovered) t.after(() => runners.runnerGoodbye(pool.credential));
    const [source, peer] = outcome === 'personal' ? [personal, pool] : [pool, personal];
    await runners.fetchSeats(peer.credential, [], { state: 'working', rooms: [{ ...room(seat), room: 0 }] });
    const zero = await savedRoom(seat);
    const [held] = (await runners.fetchSeats(source.credential, [])).seats;
    const pause = () => prisma.workspaceMember.update({ where: { userId_workspaceId: { workspaceId: seat.workspaceId, userId: seat.userId } }, data: { status: false } });
    if (outcome === 'trial fallback') {
      await prisma.appToken.update({ where: { id: held.tokenId }, data: { tokenExpiresAt: new Date(Date.now() + 86_400_000) } });
    }
    const tracksLoss = direct && await hasTrialHistory(seat, pool.id);
    const reportedAt = Date.now(), gap = outcome.endsWith('without gap') ? 0 : 750;
    let reports = 0, loss, now = reportedAt;
    const client = prisma.$extends({ query: {
      agentRunner: { update({ args, query }) { reports++; return query(args); } },
      appToken: { async findMany({ args, query }) {
        const rows = await query(args);
        if (outcome === 'trial fallback') await pause();
        if (early && !loss) {
          assert.equal((await runners.renewRunnerTokens(input)).revokedTokens, 1);
          loss = (await prisma.appToken.findUniqueOrThrow({ where: { id: held.tokenId } })).revokedAt;
          now = loss.getTime() + gap;
        }
        return rows;
      } },
      async $queryRaw({ args, query }) {
        if (reports && !loss && (await savedRoom(seat)).room === 80) {
          if (outcome === 'company overlap') {
            const later = await runners.fetchSeats(source.credential, [held.tokenId], { rooms: [{ ...room(seat), room: 90, program: 'later' }] });
            assert.equal(later.seats[0].tokenId, held.tokenId);
            assert.equal((await savedRoom(seat)).room, 90);
          }
          if (renewed) {
            assert.equal((await runners.renewRunnerTokens(input)).revokedTokens, 1);
            assert.deepEqual(await savedRoom(seat), zero);
          } else assert.equal(await tokens.revokeAgentToken({ ...input, tokenId: held.tokenId }), true);
          loss = (await prisma.appToken.findUniqueOrThrow({ where: { id: held.tokenId } })).revokedAt;
          now = loss.getTime() + gap;
          if (outcome === 'trial recovery paused') await pause();
          if (outcome === 'trial omitted') await prisma.project.update({ where: { id: seat.projectId }, data: { isArchived: true } });
        }
        return query(args);
      },
    } });
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats, '@/lib/prisma': { prisma: client } }, {
      ...globals, Date: class extends Date { constructor(value = now) { super(value); } },
    });
    let reply;
    try { reply = await service.fetchSeats(source.credential, [held.tokenId], { state: 'working', rooms: [room(seat)] }); }
    finally {
      if (outcome === 'trial omitted') await prisma.project.update({ where: { id: seat.projectId }, data: { isArchived: false } });
    }
    assert.equal(reports, 1);
    assert.ok(loss);
    if (early || renewed) {
      assert.ok(reply.seats[0].token && reply.seats[0].tokenId !== held.tokenId);
      const reading = await prisma.agentSeatRoom.findUniqueOrThrow({ where: { seatId_runnerId: { seatId: seat.id, runnerId: pool.id } } });
      assert.deepEqual(await savedRoom(seat), { room: 80, roomProgram: 'test', roomAt: reading.at });
      assert.deepEqual((await history(seat)).slice(-2), [
        { action: 'agent_seat.no_room', createdAt: early ? zero.roomAt : loss }, { action: 'agent_seat.room_back', createdAt: new Date(gap ? now : now + 1) },
      ]);
      await checkDeadlines(seat, null, new Date(now));
    } else if (direct) {
      assert.ok(reply.seats[0].token && reply.seats[0].tokenId !== held.tokenId);
      const replacement = await prisma.appToken.findUniqueOrThrow({ where: { id: reply.seats[0].tokenId } });
      assert.equal(replacement.createdAt.getTime() - loss.getTime(), gap);
      assert.deepEqual(await savedRoom(seat), { room: 80, roomAt: new Date(reportedAt), roomProgram: 'test' });
      const events = [
        { action: 'agent_seat.no_room', createdAt: zero.roomAt },
        { action: 'agent_seat.room_back', createdAt: new Date(reportedAt) },
      ];
      if (tracksLoss && gap > 0) events.push({ action: 'agent_seat.room_back', createdAt: new Date(now) });
      assert.deepEqual(await history(seat), events);
      await checkDeadlines(seat, null, new Date(now));
    } else {
      if (outcome === 'trial omitted') assert.equal(reply.seats.length, 0);
      else assert.deepEqual([reply.seats[0].tokenId, reply.seats[0].problem], [null, outcome.startsWith('trial') ? 'paused' : 'handoff_unavailable']);
      assert.deepEqual(await savedRoom(seat), zero);
      await checkDeadlines(seat, loss, new Date(now));
    }
    if (recovered) {
      const events = await history(seat);
      now += 2 * 60_000;
      assert.equal((await service.removeRunner(input)).revokedTokens, 1);
      assert.deepEqual(await savedRoom(seat), zero);
      assert.deepEqual(await history(seat), [...events, { action: 'agent_seat.no_room', createdAt: new Date(now) }]);
      await checkDeadlines(seat, new Date(now), new Date(now));
    }
  });

  const delayDelivery = async (t, seat, box, report) => {
    const { seats: held } = await runners.fetchSeats(box.credential, []);
    const { tokenId } = held.find(row => row.id === seat.id);
    const committed = Promise.withResolvers(), resume = Promise.withResolvers();
    t.after(() => resume.resolve(Date.now()));
    let reports = 0, now;
    const client = prisma.$extends({ query: {
      agentRunner: { update({ args, query }) { reports++; return query(args); } },
      async $queryRaw({ args, query }) {
        if (reports && !now && await prisma.agentRunner.count({ where: { id: box.id, state: report.state } })) {
          committed.resolve();
          now = await resume.promise;
        }
        return query(args);
      },
    } });
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats, '@/lib/prisma': { prisma: client } }, {
      ...globals, Date: class extends Date { constructor(value = now ?? Date.now()) { super(value); } },
    });
    const reply = service.fetchSeats(box.credential, held.map(row => row.tokenId), report);
    await Promise.race([committed.promise, reply.then(() => assert.fail('delivery was not delayed'))]);
    return { tokenId, finish: async (time = Date.now()) => {
      resume.resolve(time);
      try { return await reply; } finally { assert.equal(reports, 1); }
    } };
  };

  for (const reconnect of [false, true]) for (const [action, silent] of [['goodbye'], ['remove'], ['renew'], ['replace'], ['revoke then goodbye'], ['expire then goodbye'],
    ['goodbye', 'first'], ['goodbye', 'last'], ['revoke then goodbye', 'last']]) await t.test(
    `both waits restart ${reconnect ? 'after a quiet reconnect with fresh room' : "when a working runner's zero has gone stale"} before ${action}${silent ? ', silent peer leaves ' + silent : ''}`, async t => {
    const seat = await makeSeat(`room loss ${reconnect} ${action} ${silent ?? ''}`, 'owner', 'isolated');
    const { workspaceId } = seat;
    const replacing = action === 'replace';
    const other = await otherRunner(replacing ? 'company' : 'person', undefined, workspaceId);
    const working = await otherRunner(replacing ? 'person' : 'company', undefined, workspaceId);
    t.after(() => runners.runnerGoodbye(other.credential));
    t.after(() => seats.retireSeat({ workspaceId, actorId: 'owner', seatId: seat.id }));
    const input = { workspaceId, actorId: 'owner', runnerId: working.id };
    const empty = { state: 'working', rooms: [{ ...room(seat), room: 0 }] };
    const zero = await runners.fetchSeats(reconnect ? other.credential : working.credential, [], empty);
    const own = reconnect ? zero : await runners.fetchSeats(other.credential, [], { state: 'paused' });
    if (reconnect) {
      await runners.fetchSeats(working.credential, [], { state: 'working', rooms: [room(seat)] });
      await runners.renewRunnerTokens(input);
    }
    const events = await history(seat), cached = await savedRoom(seat);
    assert.deepEqual(events.map(row => row.action), reconnect
      ? ['agent_seat.no_room', 'agent_seat.room_back', 'agent_seat.no_room'] : ['agent_seat.no_room']);
    const start = events.at(-1).createdAt.getTime() + 500;
    let now = start;
    class Clock extends Date { constructor(value = now) { super(value); } }
    const issuer = loadTokens(Clock);
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-tokens': issuer, '@/lib/agent-seats': seats }, { ...globals, Date: Clock });
    const peer = reconnect ? await service.fetchSeats(working.credential, []) : zero;
    for (const minutes of reconnect ? [8] : [8, 16]) {
      now = start + minutes * 60_000;
      await service.fetchSeats(other.credential, own.seats.map(row => row.tokenId));
      await service.fetchSeats(working.credential, peer.seats.map(row => row.tokenId));
      assert.deepEqual(await savedRoom(seat), cached);
      assert.deepEqual(await history(seat), events);
      await checkDeadlines(seat, !reconnect && minutes === 8 ? events[0].createdAt : null, new Date(now));
    }
    if (reconnect) {
      const sources = await seats.runnerRooms(prisma, [seat.id], new Date(now));
      assert.equal(seats.bestRoom(sources.get(seat.id), new Date(now)).room.room, 80);
    }
    const quiet = silent && await otherRunner('company', undefined, workspaceId);
    if (quiet) {
      await service.fetchSeats(quiet.credential, []);
      if (silent === 'first') await service.runnerGoodbye(quiet.credential);
      assert.deepEqual(await history(seat), events);
      now += 250;
    }
    const loss = new Date(now);
    if (action === 'revoke then goodbye') {
      assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: peer.seats[0].tokenId }), true);
      now += 750;
    } else if (action === 'expire then goodbye') {
      await prisma.appToken.update({ where: { id: peer.seats[0].tokenId }, data: { tokenExpiresAt: loss } });
      now += 750;
    }
    if (replacing) {
      const replacement = await service.startPairing('new laptop');
      await service.admitRunner({ workspaceId, actorId: 'owner', code: replacement.code });
      t.after(() => runners.runnerGoodbye(replacement.credential));
    } else if (action === 'remove') await service.removeRunner(input);
    else if (action === 'renew') {
      await service.renewRunnerTokens(input);
      t.after(() => runners.runnerGoodbye(working.credential));
    } else await service.runnerGoodbye(working.credential);
    if (silent === 'last') {
      assert.deepEqual(await history(seat), [...events, { action: 'agent_seat.no_room', createdAt: loss }]);
      if (!reconnect) {
        now += 250;
        await service.fetchSeats(other.credential, own.seats.map(row => row.tokenId), { state: 'paused' });
      }
      now += 500;
      await service.runnerGoodbye(quiet.credential);
    }
    if (reconnect) assert.deepEqual(await savedRoom(seat), cached);
    assert.deepEqual(await history(seat), [...events, { action: 'agent_seat.no_room', createdAt: loss }]);
    await checkDeadlines(seat, loss, new Date(now));
  });

  for (const action of ['goodbye', 'remove', 'renew', 'revocation', 'expiry', 'expiry during a report']) for (const repeat of [false, true]) for (const silent of [false, true]) await t.test(
    `a stale figure starts both waits at ${action} when it covered an earlier departure (repeated ${repeat}, silent peer ${silent})`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `stale peer ${action} ${repeat}`, false);
    const first = await otherRunner('company', undefined, seat.workspaceId);
    const { service, issuer, at, setMinute, Clock } = timedRunners();
    const [owner] = (await service.fetchSeats(personal.credential, [], { state: 'paused' })).seats;
    setMinute(1);
    await service.fetchSeats(first.credential, [], { state: 'working', rooms: [room(seat)] });
    setMinute(2);
    const report = { rooms: [{ ...room(seat), room: 60 }] };
    const [held] = (await service.fetchSeats(pool.credential, [], report)).seats;
    setMinute(3);
    await service.runnerGoodbye(first.credential);
    assert.equal((await savedRoom(seat)).room, 60);
    const events = await history(seat);
    assert.equal(events.at(-1).action, 'agent_seat.room_back');
    if (repeat) {
      setMinute(4);
      await service.fetchSeats(pool.credential, [held.tokenId], report);
    }
    for (const minute of [8, 16]) {
      setMinute(minute);
      await service.fetchSeats(personal.credential, [owner.tokenId]);
      await service.fetchSeats(pool.credential, [held.tokenId]);
    }
    const minute = repeat ? 20 : 18;
    if (silent) {
      const quiet = await otherRunner('company', undefined, seat.workspaceId);
      t.after(() => runners.runnerGoodbye(quiet.credential));
      setMinute(minute - 1);
      await service.fetchSeats(quiet.credential, []);
    }
    setMinute(action === 'expiry during a report' ? minute - 1 : minute);
    const rows = await seats.runnerRooms(prisma, [seat.id], new Clock());
    assert.equal(seats.bestRoom(rows.get(seat.id), new Clock()).room.kind, 'unknown');
    if (action.startsWith('expiry')) await prisma.appToken.update({ where: { id: held.tokenId }, data: { tokenExpiresAt: at(minute) } });
    if (action === 'expiry during a report') {
      const client = prisma.$extends({ query: { agentRunner: { async update({ args, query }) {
        const row = await query(args);
        setMinute(minute + 2);
        return row;
      } } } });
      const peer = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats, '@/lib/prisma': { prisma: client } }, { ...globals, Date: Clock });
      await peer.fetchSeats(personal.credential, [owner.tokenId], { state: 'paused' });
      t.after(() => runners.runnerGoodbye(pool.credential));
    } else if (action === 'revocation' || action === 'expiry') {
      if (action === 'revocation') assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: held.tokenId }), true);
      setMinute(minute + 2);
      await service.runnerGoodbye(pool.credential);
    } else if (action === 'goodbye') await service.runnerGoodbye(pool.credential);
    else if (action === 'remove') await service.removeRunner(input);
    else {
      await service.renewRunnerTokens(input);
      t.after(() => runners.runnerGoodbye(pool.credential));
    }
    assert.deepEqual(await history(seat), [...events, { action: 'agent_seat.no_room', createdAt: at(minute) }]);
    if (silent) {
      await checkDeadlines(seat, null, new Clock());
      setMinute(minute + 4);
      await service.fetchSeats(personal.credential, [owner.tokenId]);
      setMinute(minute + 10);
    }
    await checkDeadlines(seat, at(minute), new Clock());
  });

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

  for (const reverse of [false, true]) for (const [action, scenario = 'zero'] of [
    ['renew'], ['remove'], ['goodbye'], ['renew', 'recovery'], ['renew', 'state only'],
  ]) await t.test(`${action} preserves both waits from the last working peer's loss (${scenario}, reverse cleanup ${reverse})`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `peer departure ${action} ${scenario} ${reverse}`, false);
    const peer = await otherRunner('company', undefined, seat.workspaceId);
    t.after(() => runners.runnerGoodbye(pool.credential));
    if (action === 'renew') t.after(() => runners.runnerGoodbye(peer.credential));
    const stateOnly = scenario === 'state only';
    const empty = stateOnly ? { state: 'paused' } : { state: 'working', rooms: [{ ...room(seat), room: 0 }] };
    await runners.fetchSeats(personal.credential, [], empty);
    const original = await savedRoom(seat);
    const a = await delayDelivery(t, seat, pool, { state: 'working', rooms: stateOnly ? [] : [room(seat)] });
    const b = await delayDelivery(t, seat, peer, empty);
    const events = await history(seat);
    assert.deepEqual(events.map(row => row.action), ['agent_seat.no_room', 'agent_seat.room_back']);
    assert.equal(await tokens.revokeAgentToken({ ...input, tokenId: a.tokenId }), true);
    const { revokedAt } = await prisma.appToken.findUniqueOrThrow({ where: { id: a.tokenId } });
    let now = revokedAt.getTime() + 250;
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats }, {
      ...globals, Date: class extends Date { constructor(value = now) { super(value); } },
    });
    if (scenario === 'recovery') {
      await service.fetchSeats(peer.credential, [b.tokenId], { state: 'working', rooms: [{ ...room(seat), room: 90 }] });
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
      assert.deepEqual(await history(seat), [...events, { action: 'agent_seat.no_room', createdAt: since }]);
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
    t.after(() => runners.runnerGoodbye(personal.credential));
    await runners.fetchSeats(personal.credential, [], { state: 'paused' });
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
    t.after(() => runners.runnerGoodbye(pool.credential));
    const retire = () => seats.retireSeat({ workspaceId: 'w', actorId: 'owner', seatId: seat.id });
    t.after(retire);
    const initial = await runners.fetchSeats(pool.credential, []);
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
    const reply = await service.fetchSeats(pool.credential, have, { state: 'working', rooms: trial ? [room(seat)] : [room(seat), room(next)] });
    assert.equal(replacement.id, seat.id);
    assert.deepEqual(Array.from(reply.refused), [seat.id]);
    assert.equal(reply.seats.some(row => row.id === seat.id), false);
    if (!trial) assert.equal(reply.seats.find(row => row.id === next.id).tokenId, initial.seats.find(row => row.id === next.id).tokenId);
    assert.deepEqual(await prisma.agentSeatRoom.findMany({ where: { runnerId: pool.id }, select: { seatId: true } }), trial ? [] : [{ seatId: next.id }]);
    assert.deepEqual(await savedRoom(replacement), { room: null, roomAt: null, roomProgram: null });
    assert.deepEqual(await history(replacement), []);
    if (change !== 'reassigned') assert.equal(await prisma.appToken.count({ where: { userId: seat.userId, runnerId: pool.id } }), 1);
    if (custom) {
      const fresh = await runners.fetchSeats(pool.credential, have);
      assert.equal('customRoleId' in fresh.seats.find(row => row.id === seat.id), false);
    }
  });

  for (const [kind, revokeAt, last] of [['personal', null, 200], ['company', null, 200], ['company', 50, 100], ['company', 150, 150]]) await t.test(
    `the last ${kind} connection lost during report commit starts both waits at +${last}ms`, async t => {
    const { seat, personal, pool } = await sharedSeat(t, `last loss ${kind} ${last}`, false);
    t.after(() => runners.runnerGoodbye(pool.credential));
    const [source, peer] = kind === 'personal' ? [personal, pool] : [pool, personal];
    await runners.fetchSeats(peer.credential, [], { state: 'working', rooms: [{ ...room(seat), room: 0 }] });
    const zero = await savedRoom(seat);
    const [held] = (await runners.fetchSeats(source.credential, [])).seats;
    const [pending] = (await runners.fetchSeats(source.credential, [])).seats;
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
    const [row] = (await service.fetchSeats(source.credential, [held.tokenId], { state: 'working', rooms: [room(seat)] })).seats;
    assert.deepEqual([reports, row.tokenId, row.expiresAt, row.problem], [1, null, null, 'handoff_unavailable']);
    assert.deepEqual(await savedRoom(seat), zero);
    assert.deepEqual((await history(seat)).at(-1), { action: 'agent_seat.no_room', createdAt: new Date(start + last) });
    await checkDeadlines(seat, new Date(start + last), new Date(now));
    assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId: source.id }, orderBy: { createdAt: 'asc' }, select: { id: true, revokedAt: true } }),
      [{ id: held.tokenId, revokedAt: null }, { id: pending.tokenId, revokedAt: revokeAt && new Date(start + revokeAt) }]);
  });

  for (const trial of [false, true]) await t.test(`removing a ${trial ? 'trial' : 'company runner'} while the seat owner is inactive restores their zero`, async t => {
    const seat = await makeSeat(`inactive owner ${trial}`, 'member');
    const personal = await runners.startPairing('member');
    await runners.admitRunner({ workspaceId: 'w', actorId: 'member', code: personal.code });
    t.after(() => runners.runnerGoodbye(personal.credential));
    t.after(() => seats.retireSeat({ workspaceId: 'w', actorId: 'owner', seatId: seat.id }));
    await runners.fetchSeats(personal.credential, [], { state: 'working', rooms: [{ ...room(seat), room: 0 }] });
    const zero = await savedRoom(seat);
    const pool = await otherRunner('company', trial ? { seatId: seat.id } : undefined, 'w');
    await runners.fetchSeats(pool.credential, [], { state: 'working', rooms: [room(seat)] });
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
    t.after(() => runners.runnerGoodbye(personal.credential));
    const pool = await otherRunner('company', undefined, 'w');
    const { service, issuer, at, setMinute } = timedRunners();
    await service.fetchSeats(personal.credential, [], { rooms: [{ ...room(seat), room: 0 }] });
    const zero = await savedRoom(seat);
    setMinute(1);
    let { seats: held } = await service.fetchSeats(pool.credential, [], { state: 'working', rooms: [room(seat)] });
    if (renewed) {
      setMinute(renewed === 'quick' ? 1.25 : 2);
      if (renewed === true) await service.renewRunnerTokens({ workspaceId: 'w', actorId: 'owner', runnerId: pool.id });
      else assert.ok(await issuer.revokeAgentToken({ workspaceId: 'w', actorId: 'owner', tokenId: held.find(row => row.id === seat.id).tokenId }));
      setMinute(renewed === 'quick' ? 1.5 : 3);
      held = (await service.fetchSeats(pool.credential, [], { state: 'working' })).seats;
    }
    const cached = await savedRoom(seat);
    assert.equal(cached.room, 80);
    const { tokenId } = held.find(row => row.id === seat.id);
    setMinute(5);
    assert.equal(await issuer.revokeAgentToken({ workspaceId: 'w', actorId: 'owner', tokenId }), true);
    if (!renewed) {
      const before = await history(seat);
      const reply = await service.fetchSeats(personal.credential, [], { ended: [{ run: 'previous', program: 'test' }] });
      assert.deepEqual(Array.from(reply.refusedRuns), ['previous']);
      assert.deepEqual(await history(seat), before);
      assert.equal((await savedRoom(seat)).room, 80);
    }
    const other = await makeSeat('new connection ' + renewed, 'owner');
    t.after(() => seats.retireSeat({ workspaceId: 'w', actorId: 'owner', seatId: other.id }));
    await status(false);
    try {
      setMinute(6);
      const reply = await service.fetchSeats(pool.credential, held.map(row => row.tokenId), { state });
      assert.ok(reply.seats.find(row => row.id === other.id)?.tokenId);
      assert.ok(!reply.seats.some(row => row.id === seat.id));
      assert.deepEqual(await savedRoom(seat), cached);
    } finally { await status(true); }
    setMinute(7);
    await service.runnerGoodbye(pool.credential);
    assert.deepEqual(await savedRoom(seat), zero);
    assert.deepEqual((await history(seat)).at(-1), { action: 'agent_seat.no_room', createdAt: at(5) });
    await checkDeadlines(seat, at(5), at(7));
  });

  await t.test('a denied poll cannot count an idle runner as working at revocation', async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, 'idle before revocation', false);
    const { service, issuer, at, setMinute } = timedRunners();
    const [owner] = (await service.fetchSeats(personal.credential, [], { state: 'paused', rooms: [{ ...room(seat), room: 0 }] })).seats;
    const [worker] = (await service.fetchSeats(pool.credential, [], { state: 'working' })).seats;
    setMinute(11);
    await service.fetchSeats(personal.credential, [owner.tokenId], { state: 'paused' });
    const events = await history(seat);
    assert.deepEqual(events.at(-1), { action: 'agent_seat.no_room', createdAt: at(11) });
    setMinute(12);
    for (const { tokenId } of [owner, worker]) assert.equal(await issuer.revokeAgentToken({ ...input, tokenId }), true);
    setMinute(13);
    assert.equal((await service.fetchSeats(pool.credential, [worker.tokenId])).seats[0].problem, 'paused');
    setMinute(14);
    await service.runnerGoodbye(pool.credential);
    assert.deepEqual(await history(seat), events);
    await checkDeadlines(seat, at(11), at(14));
  });

  const reports = ['state-only company runner', 'state-only trial', 'company runner without state'];
  for (const [revoked, renewing, poll = false] of [[false, false], [true, false], [true, true], [true, true, true]])
    for (const action of ['goodbye', 'remove', 'renew']) for (const kind of poll ? ['state-only company runner'] : reports) await t.test(
    `a ${kind} restores the paused owner's zero on ${action}${revoked ? ' after separate revocation' : ''}${renewing ? ' during personal renewal' : ''}${poll ? ' and a paused poll' : ''}`, async t => {
    const trial = kind === 'state-only trial', implicit = kind === 'company runner without state';
    const { seat, personal, pool, input } = await sharedSeat(t, `${kind} ${action} ${revoked} ${renewing}${poll ? ' poll' : ''}`, trial);
    const paused = { state: 'paused', rooms: [{ ...room(seat), room: 0 }] };
    const own = await runners.fetchSeats(personal.credential, [], paused);
    assert.equal((await savedRoom(seat)).room, 0);
    const reply = await runners.fetchSeats(pool.credential, [], implicit ? undefined : { state: 'working' });
    const holder = reply.seats.find(row => row.id === seat.id);
    assert.ok(holder.tokenId);
    if (implicit) {
      assert.equal((await savedRoom(seat)).room, 0);
      await runners.fetchSeats(personal.credential, own.seats.map(row => row.tokenId), paused);
    }
    const reading = await prisma.agentSeatRoom.findUniqueOrThrow({ where: { seatId_runnerId: { seatId: seat.id, runnerId: personal.id } } });
    const zero = { room: 0, roomAt: reading.at, roomProgram: 'test' };
    assert.equal((await savedRoom(seat)).room, null);
    const back = (await history(seat)).at(-1);
    assert.equal(back.action, 'agent_seat.room_back');
    if (renewing) {
      assert.equal((await runners.renewRunnerTokens({ ...input, runnerId: personal.id })).revokedTokens, 1);
      assert.equal((await savedRoom(seat)).room, null);
      assert.deepEqual((await history(seat)).at(-1), back);
    }
    const tracksLoss = trial && await hasTrialHistory(seat, pool.id);
    const revokedAt = async () => (await prisma.appToken.findUniqueOrThrow({ where: { id: holder.tokenId } })).revokedAt;
    let now = back.createdAt.getTime() + (poll ? 5 * 60_000 : 0);
    class Clock extends Date { constructor(value = now) { super(value); } }
    const issuer = poll ? loadTokens(Clock) : tokens;
    if (revoked) assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: holder.tokenId }), true);
    const prior = await revokedAt();
    assert.equal(!!prior, revoked);
    now = Math.max(now, prior?.getTime() ?? 0);
    if (revoked) await checkDeadlines(seat, tracksLoss ? prior : null, new Date(now));
    if (poll) {
      assert.deepEqual(prior, new Date(back.createdAt.getTime() + 5 * 60_000));
      now += 60_000;
      const quiet = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-tokens': issuer, '@/lib/agent-seats': seats }, { ...globals, Date: Clock });
      const [denied] = (await quiet.fetchSeats(pool.credential, [holder.tokenId])).seats;
      assert.deepEqual([denied.tokenId, denied.problem], [null, 'paused']);
      assert.deepEqual((await prisma.agentRunner.findUniqueOrThrow({ where: { id: pool.id } })).lastSeenAt, new Date(now));
      assert.deepEqual((await history(seat)).at(-1), back);
    }
    const change = new Date(now + (poll ? 60_000 : 750));
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': {
      ...seats, async runnerRooms(...args) {
        const rows = await seats.runnerRooms(...args);
        now = change.getTime();
        return rows;
      },
    } }, { ...globals, Date: Clock });
    if (action === 'goodbye') await service.runnerGoodbye(pool.credential);
    else if (action === 'remove') await service.removeRunner(input);
    else await service.renewRunnerTokens(input);
    assert.deepEqual(await revokedAt(), revoked ? prior : change);
    if (action !== 'renew') assert.deepEqual((await prisma.agentRunner.findUniqueOrThrow({ where: { id: pool.id } })).removedAt, change);
    assert.deepEqual(await savedRoom(seat), zero);
    const events = await history(seat);
    const last = events.at(-1);
    assert.equal(last.action, 'agent_seat.no_room');
    const since = revoked && !implicit ? prior : change;
    assert.deepEqual(last.createdAt, since);
    await checkDeadlines(seat, since, change);
    if (action === 'renew') {
      assert.equal((await service.renewRunnerTokens(input)).revokedTokens, 0);
      assert.equal((await service.runnerGoodbye(pool.credential)).revokedTokens, 0);
      assert.deepEqual(await history(seat), events);
      assert.deepEqual(await savedRoom(seat), zero);
      await checkDeadlines(seat, since, change);
    }
  });

  for (const [ownerLeaves, renewing] of [[false, false], [true, false], [false, true]]) for (const pausedFirst of [false, true]) for (const zero of [false, true]) await t.test(
    `separate withdrawal of the working ${ownerLeaves ? 'owner' : 'company runner'} restores a ${pausedFirst ? 'prior pause across overlapping runners' : 'first pause'} ${zero ? 'with zero' : 'without a figure'}${renewing ? ' during personal renewal' : ''}`, async t => {
    const seat = await makeSeat(`withdrawal ${ownerLeaves} ${pausedFirst} ${zero} ${renewing}`, 'owner', 'isolated');
    const { workspaceId } = seat;
    const survivor = await otherRunner(ownerLeaves ? 'company' : 'person', undefined, workspaceId);
    const departing = await otherRunner(ownerLeaves ? 'person' : 'company', undefined, workspaceId);
    t.after(() => runners.runnerGoodbye(survivor.credential));
    t.after(() => seats.retireSeat({ workspaceId, actorId: 'owner', seatId: seat.id }));
    const pause = () => runners.fetchSeats(survivor.credential, [], { state: 'paused', rooms: zero ? [{ ...room(seat), room: 0 }] : [] });
    let overlap;
    if (pausedFirst) {
      await pause();
      overlap = await otherRunner('company', undefined, workspaceId);
      await runners.fetchSeats(overlap.credential, [], { state: 'working' });
    }
    const reply = await runners.fetchSeats(departing.credential, [], { state: 'working' });
    const { tokenId } = reply.seats.find(row => row.id === seat.id);
    if (overlap) await runners.runnerGoodbye(overlap.credential);
    else await pause();
    if (renewing) assert.equal((await runners.renewRunnerTokens({ workspaceId, actorId: 'owner', runnerId: survivor.id })).revokedTokens, 1);
    assert.equal((await savedRoom(seat)).room, null);
    const events = await history(seat);
    assert.deepEqual(events.map(row => row.action), pausedFirst ? ['agent_seat.no_room', 'agent_seat.room_back'] : []);
    assert.equal(await tokens.revokeAgentToken({ workspaceId, actorId: 'owner', tokenId }), true);
    const { revokedAt } = await prisma.appToken.findUniqueOrThrow({ where: { id: tokenId } });
    const change = new Date(revokedAt.getTime() + 750);
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats }, {
      ...globals, Date: class extends Date { constructor(value = change) { super(value); } },
    });
    const input = { workspaceId, actorId: 'owner', runnerId: departing.id };
    if (!pausedFirst) {
      assert.equal((await service.renewRunnerTokens(input)).revokedTokens, 0);
      t.after(() => runners.runnerGoodbye(departing.credential));
    } else if (ownerLeaves) {
      const replacement = await service.startPairing('replacement');
      await service.admitRunner({ workspaceId, actorId: 'owner', code: replacement.code });
      t.after(() => runners.runnerGoodbye(replacement.credential));
    } else if (zero) await service.runnerGoodbye(departing.credential);
    else await service.removeRunner(input);
    const reading = await prisma.agentSeatRoom.findUnique({ where: { seatId_runnerId: { seatId: seat.id, runnerId: survivor.id } } });
    assert.equal(reading?.room, zero ? 0 : undefined);
    assert.deepEqual(await savedRoom(seat), { room: zero ? 0 : null, roomProgram: zero ? 'test' : null, roomAt: reading?.at ?? null });
    assert.deepEqual(await history(seat), [...events, { action: 'agent_seat.no_room', createdAt: revokedAt }]);
    await checkDeadlines(seat, revokedAt, change);
  });

  for (const renewing of [false, true]) await t.test(
    `withdrawal clears a separately revoked winner when the owner has no figure (renewing ${renewing})`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `withdrawn winner ${renewing}`, false);
    t.after(() => runners.runnerGoodbye(pool.credential));
    await runners.fetchSeats(personal.credential, [], { state: 'working' });
    if (renewing) assert.equal((await runners.renewRunnerTokens({ ...input, runnerId: personal.id })).revokedTokens, 1);
    const pending = await delayDelivery(t, seat, pool, { state: 'working', rooms: [room(seat)] });
    const winner = await savedRoom(seat);
    assert.deepEqual([winner.room, winner.roomProgram], [80, 'test']);
    assert.ok(winner.roomAt);
    assert.equal(await tokens.revokeAgentToken({ ...input, tokenId: pending.tokenId }), true);
    assert.equal((await pending.finish()).seats[0].problem, 'handoff_unavailable');
    assert.deepEqual(await savedRoom(seat), { room: null, roomAt: null, roomProgram: null });
    assert.deepEqual(await history(seat), []);
    await checkDeadlines(seat, null);
  });

  for (const action of ['goodbye', 'remove', 'renew', 'failed delivery']) await t.test(
    `an offline winner's figure cannot pass to an owner renewing without a reading on ${action}`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `offline winner ${action}`, action === 'remove');
    const start = Date.now();
    let now = start;
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats }, {
      ...globals, Date: class extends Date { constructor(value = now) { super(value); } },
    });
    const report = () => service.fetchSeats(pool.credential, [], { state: 'working', rooms: [room(seat)] });
    const renewOwner = async () => {
      now += 8 * 60_000;
      await service.fetchSeats(personal.credential, [], { state: 'working' });
      assert.equal((await service.renewRunnerTokens({ ...input, runnerId: personal.id })).revokedTokens, 1);
      assert.deepEqual(await savedRoom(seat), { room: 80, roomAt: new Date(start), roomProgram: 'test' });
      now += 3 * 60_000;
      assert.deepEqual(await seats.noRoomDue(prisma, seat, new Date(now)), new Date(start + 10 * 60_000));
      assert.deepEqual(await history(seat), []);
    };
    const expectedHistory = [];
    if (action === 'failed delivery') {
      await interruptDelivery(pool, report, renewOwner);
      t.after(() => runners.runnerGoodbye(pool.credential));
    } else {
      await report();
      await renewOwner();
      if (action === 'remove' && await hasTrialHistory(seat, pool.id)) expectedHistory.push({ action: 'agent_seat.room_back', createdAt: new Date(now) });
      if (action === 'goodbye') await service.runnerGoodbye(pool.credential);
      else if (action === 'remove') await service.removeRunner(input);
      else {
        await service.renewRunnerTokens(input);
        t.after(() => runners.runnerGoodbye(pool.credential));
      }
    }
    assert.deepEqual(await savedRoom(seat), { room: null, roomAt: null, roomProgram: null });
    assert.deepEqual(await history(seat), expectedHistory);
    await checkDeadlines(seat, null, new Date(now));
  });

  for (const reverse of [false, true]) await t.test(
    `two quiet company fetches preserve the paused owner's zero and both waits when the ${reverse ? 'second' : 'first'} leaves first`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `two quiet peers ${reverse}`, false);
    await runners.fetchSeats(personal.credential, [], { state: 'paused', rooms: [{ ...room(seat), room: 0 }] });
    const zero = await savedRoom(seat), events = await history(seat);
    const since = events.at(-1).createdAt, now = new Date(since.getTime() + 8 * 60_000);
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats }, {
      ...globals, Date: class extends Date { constructor(value = now) { super(value); } },
    });
    const peer = await otherRunner('company', undefined, seat.workspaceId);
    for (const box of [pool, peer]) {
      const reply = await service.fetchSeats(box.credential, [], box === pool ? undefined : { rooms: [], ended: [] });
      assert.ok(reply.seats.find(row => row.id === seat.id)?.tokenId);
    }
    const [first, last] = reverse ? [peer, pool] : [pool, peer];
    assert.equal((await service.renewRunnerTokens({ ...input, runnerId: first.id })).revokedTokens, 1);
    assert.deepEqual(await savedRoom(seat), zero);
    assert.deepEqual(await history(seat), events);
    assert.equal((await service.runnerGoodbye(first.credential)).revokedTokens, 0);
    assert.equal((await service.removeRunner({ ...input, runnerId: last.id })).revokedTokens, 1);
    assert.deepEqual(await savedRoom(seat), zero);
    assert.deepEqual(await history(seat), events);
    await checkDeadlines(seat, since, now);
  });

  await t.test("a tokenless owner's later renewal leaves a newer company pause alone", async t => {
    const { seat, pool, personal, input } = await sharedSeat(t, 'later company pause', false);
    t.after(() => runners.runnerGoodbye(pool.credential));
    const own = { ...input, runnerId: personal.id };
    await runners.fetchSeats(personal.credential, [], { state: 'working', rooms: [room(seat)] });
    const reply = await runners.fetchSeats(pool.credential, [], { state: 'working' });
    assert.equal((await runners.renewRunnerTokens(own)).revokedTokens, 1);
    const now = new Date(Date.now() + 750);
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats }, {
      ...globals, Date: class extends Date { constructor(value = now) { super(value); } },
    });
    await service.fetchSeats(pool.credential, reply.seats.map(row => row.tokenId), { state: 'paused', rooms: [{ ...room(seat), room: 0 }] });
    const current = await savedRoom(seat), events = await history(seat);
    assert.equal(events.at(-1).action, 'agent_seat.no_room');
    assert.equal((await service.renewRunnerTokens(own)).revokedTokens, 0);
    assert.deepEqual(await savedRoom(seat), current);
    assert.deepEqual(await history(seat), events);
    await checkDeadlines(seat, events.at(-1).createdAt, now);
  });

  await t.test("a company runner without state can mask the paused owner's first zero before any wait", async t => {
    const { seat, personal, pool } = await sharedSeat(t, 'first zero', false);
    const reply = await runners.fetchSeats(pool.credential, []);
    const holder = reply.seats.find(row => row.id === seat.id);
    await runners.fetchSeats(personal.credential, [], { state: 'paused', rooms: [{ ...room(seat), room: 0 }] });
    assert.equal((await savedRoom(seat)).room, null);
    assert.deepEqual(await history(seat), []);
    assert.equal(await tokens.revokeAgentToken({ workspaceId: seat.workspaceId, actorId: 'owner', tokenId: holder.tokenId }), true);
    assert.equal((await runners.runnerGoodbye(pool.credential)).revokedTokens, 0);
    const { removedAt } = await prisma.agentRunner.findUniqueOrThrow({ where: { id: pool.id } });
    const { at } = await prisma.agentSeatRoom.findUniqueOrThrow({ where: { seatId_runnerId: { seatId: seat.id, runnerId: personal.id } } });
    assert.deepEqual(await savedRoom(seat), { room: 0, roomAt: at, roomProgram: 'test' });
    await checkDeadlines(seat, removedAt);
  });

  for (const stale of [false, true]) for (const revoked of [false, true]) for (const signal of ['zero', 'paused', 'disk_full']) await t.test(
    `an owner's ${signal} after ${revoked ? 'revocation' : 'goodbye'} ${stale ? 'restarts both waits after an unknown interval' : 'keeps both waits while zero is fresh'}`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `owner decline ${signal} ${stale} ${revoked}`, false);
    const { service, issuer, at, setMinute } = timedRunners();
    const zero = { rooms: [{ ...room(seat), room: 0 }] };
    const [owner] = (await service.fetchSeats(personal.credential, [], zero)).seats;
    setMinute(1);
    const [worker] = (await service.fetchSeats(pool.credential, [], { state: 'working', rooms: [room(seat)] })).seats;
    setMinute(2);
    if (revoked) {
      assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: worker.tokenId }), true);
      t.after(() => runners.runnerGoodbye(pool.credential));
    } else await service.runnerGoodbye(pool.credential);
    const events = await history(seat);
    await checkDeadlines(seat, revoked ? null : at(2), at(2));
    if (stale) {
      for (const minute of [8, 16]) {
        setMinute(minute);
        await service.fetchSeats(personal.credential, [owner.tokenId]);
      }
      assert.deepEqual(await history(seat), events);
      await checkDeadlines(seat, null, at(16));
    }
    const since = at(stale ? 17 : 2);
    if (stale || revoked) events.push({ action: 'agent_seat.no_room', createdAt: since });
    for (const minute of stale ? [17, 18] : [4, 5]) {
      setMinute(minute);
      await service.fetchSeats(personal.credential, [owner.tokenId], signal === 'zero' ? zero : { state: signal });
      assert.deepEqual(await history(seat), events);
      await checkDeadlines(seat, since, at(minute));
    }
  });

  for (const repeat of ['none', 'before', 'during']) for (const action of ['zero', 'zero without state', 'goodbye']) await t.test(
    `a silent company peer's ${action} after trial withdrawal (owner repeats pause ${repeat})`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `silent after trial ${repeat} ${action}`, true);
    const peer = await otherRunner('company', undefined, seat.workspaceId);
    t.after(() => runners.runnerGoodbye(pool.credential));
    const start = Date.now() + 1000, at = minute => new Date(start + minute * 60_000);
    let now = start;
    class Clock extends Date { constructor(value = now) { super(value); } }
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats, '@/lib/agent-tokens': loadTokens(Clock) }, { ...globals, Date: Clock });
    const [owner] = (await service.fetchSeats(personal.credential, [], { state: 'paused' })).seats;
    const pause = () => service.fetchSeats(personal.credential, [owner.tokenId], { state: 'paused' });
    now = +at(1);
    await service.fetchSeats(pool.credential, [], { state: 'working' });
    now = +at(2);
    await service.renewRunnerTokens(input);
    await checkDeadlines(seat, at(2), at(2));
    const events = await history(seat);
    now = +at(3);
    if (repeat === 'before') await pause();
    now = +at(8);
    const [held] = (await service.fetchSeats(peer.credential, [])).seats;
    now = +at(8.1);
    if (repeat === 'during') await pause();
    await checkDeadlines(seat, null, at(8.2));
    now = +at(8.3);
    if (action === 'goodbye') await service.runnerGoodbye(peer.credential);
    else {
      t.after(() => runners.runnerGoodbye(peer.credential));
      const rooms = [{ ...room(seat), room: 0 }];
      await service.fetchSeats(peer.credential, [held.tokenId], action === 'zero' ? { state: 'working', rooms } : { rooms });
      events.push({ action: 'agent_seat.no_room', createdAt: at(8.3) });
    }
    const since = action === 'goodbye' ? at(2) : at(8.3);
    await checkDeadlines(seat, since, at(8.3));
    now = +at(9);
    await pause();
    assert.deepEqual(await history(seat), events);
    await checkDeadlines(seat, since, at(9));
  });

  for (const trial of [false, true]) for (const figure of [false, true]) await t.test(
    `renewing a tokenless ${trial ? 'trial' : 'company runner'} ${figure ? 'with' : 'without'} a prior figure preserves the wait across a quiet peer poll`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `quiet peer ${trial} ${figure}`, trial);
    await runners.fetchSeats(personal.credential, [], { state: 'paused' });
    await runners.fetchSeats(pool.credential, [], { state: 'working', rooms: figure ? [room(seat)] : [] });
    await runners.renewRunnerTokens(input);
    const events = await history(seat);
    assert.deepEqual(events.map(row => row.action), ['agent_seat.no_room', 'agent_seat.room_back', 'agent_seat.no_room']);
    const since = events.at(-1).createdAt;
    const now = new Date(since.getTime() + 8 * 60_000);
    await checkDeadlines(seat, since, now);
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats }, {
      ...globals, Date: class extends Date { constructor(value = now) { super(value); } },
    });
    const peer = await otherRunner('company', undefined, seat.workspaceId);
    const quiet = await service.fetchSeats(peer.credential, []);
    assert.ok(quiet.seats.find(row => row.id === seat.id)?.tokenId);
    assert.equal((await service.renewRunnerTokens(input)).revokedTokens, 0);
    assert.deepEqual(await history(seat), events);
    await service.runnerGoodbye(peer.credential);
    assert.deepEqual(await history(seat), events);
    await checkDeadlines(seat, since, now);
    const current = await otherRunner('company', undefined, seat.workspaceId);
    t.after(() => runners.runnerGoodbye(current.credential));
    await service.fetchSeats(current.credential, [], { rooms: [room(seat)] });
    const reading = await savedRoom(seat);
    assert.deepEqual(reading, { room: 80, roomAt: now, roomProgram: 'test' });
    assert.equal((await service.runnerGoodbye(pool.credential)).revokedTokens, 0);
    assert.deepEqual(await savedRoom(seat), reading);
    await checkDeadlines(seat, null, now);
  });

  for (const trial of [false, true]) await t.test(
    `disconnect restores personal zero after separate revocation of the last ${trial ? 'trial' : 'company'} token`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `revoked winner ${trial}`, trial);
    const { service, issuer, at, setMinute } = timedRunners();
    await service.fetchSeats(personal.credential, [], { state: 'working', rooms: [{ ...room(seat), room: 0 }] });
    const zero = await savedRoom(seat);
    assert.equal(zero.room, 0);
    setMinute(1);
    const { seats: [holder] } = await service.fetchSeats(pool.credential, [], { state: 'working', rooms: [room(seat)] });
    assert.equal((await savedRoom(seat)).room, 80);
    assert.equal((await history(seat)).at(-1).action, 'agent_seat.room_back');
    setMinute(5);
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: holder.tokenId }), true);
    setMinute(7);
    assert.equal((await service.runnerGoodbye(pool.credential)).revokedTokens, 0);
    assert.deepEqual(await savedRoom(seat), zero);
    assert.deepEqual((await history(seat)).at(-1), { action: 'agent_seat.no_room', createdAt: at(5) });
    await checkDeadlines(seat, at(5), at(7));
  });

  for (const renew of [true, false]) await t.test(`a trial recovered after a post-report ${renew ? 'renewal' : 'revocation'} loses room at the next revocation`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, 'post-report recovery ' + renew, true);
    await runners.fetchSeats(personal.credential, [], { rooms: [{ ...room(seat), room: 0 }] });
    const pending = await delayDelivery(t, seat, pool, { state: 'working', rooms: [room(seat)] });
    const { service, issuer, at, setMinute } = timedRunners();
    setMinute(2);
    if (renew) assert.equal((await service.renewRunnerTokens(input)).revokedTokens, 1);
    else assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: pending.tokenId }), true);
    const [recovered] = (await pending.finish(+at(3))).seats;
    assert.ok(recovered.token && recovered.tokenId !== pending.tokenId);
    assert.equal((await savedRoom(seat)).room, 80);
    setMinute(5);
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: recovered.tokenId }), true);
    setMinute(7);
    await service.runnerGoodbye(pool.credential);
    await checkDeadlines(seat, at(5), at(7));
  });

  for (const trial of [true, false]) for (const gap of [false, true]) for (const denied of trial && gap ? [false, true] : [false]) await t.test(
    `a ${trial ? 'trial' : 'company runner'} counts successive renewals only while connected (gap ${gap})${denied ? ' after a refused report' : ''}`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `overlapping renewals ${trial} ${gap} ${denied}`, trial);
    const { service, issuer, at, setMinute } = timedRunners();
    const { seats: [owner] } = await service.fetchSeats(personal.credential, [], { rooms: [{ ...room(seat), room: 0 }] });
    setMinute(1);
    let [held] = (await service.fetchSeats(pool.credential, [], { rooms: [room(seat)] })).seats;
    if (gap) {
      setMinute(1.1);
      assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: held.tokenId }), true);
    }
    for (const minute of [1.2, 1.6]) {
      setMinute(minute);
      const [next] = (await service.fetchSeats(pool.credential, [])).seats;
      assert.ok(next.token && next.tokenId !== held.tokenId);
      setMinute(minute + 0.1);
      if (!gap || minute === 1.6) assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: held.tokenId }), true);
      held = next;
    }
    setMinute(5);
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: held.tokenId }), true);
    if (denied) {
      setMinute(5.5);
      assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: owner.tokenId }), true);
      setMinute(6);
      const reply = await service.fetchSeats(pool.credential, [], { state: 'paused' });
      assert.equal(reply.seats[0].problem, 'paused');
    }
    setMinute(7);
    await service.runnerGoodbye(pool.credential);
    await checkDeadlines(seat, at(gap ? 1.1 : 5), at(7));
  });

  for (const [trial, action] of [[true, 'renewal'], [false, 'renewal'], [false, 'revocation']]) await t.test(
    `a ${trial ? 'trial' : 'company runner'} reporting working after ${action} loses capacity at revocation, even with a later mint`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `renewed contact ${trial} ${action}`, trial);
    const { service, issuer, at, setMinute, Clock } = timedRunners();
    await service.fetchSeats(personal.credential, [], { state: 'paused', rooms: [{ ...room(seat), room: 0 }] });
    setMinute(1);
    const { seats: [original] } = await service.fetchSeats(pool.credential, [], { state: 'working', rooms: [room(seat)] });
    setMinute(2);
    if (action === 'revocation') assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: original.tokenId }), true);
    else assert.equal((await service.renewRunnerTokens(input)).revokedTokens, 1);
    setMinute(3);
    const later = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats,
      '@/lib/agent-tokens': { ...issuer, createAgentToken(...args) {
        setMinute(3 + 1 / 60_000);
        return issuer.createAgentToken(...args);
      } },
    }, { ...globals, Date: Clock });
    const { seats: [active] } = await later.fetchSeats(pool.credential, [], { state: 'working' });
    const { createdAt } = await prisma.appToken.findUniqueOrThrow({ where: { id: active.tokenId } });
    assert.ok(createdAt > at(3));
    await checkDeadlines(seat, null, createdAt);
    setMinute(5);
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: active.tokenId }), true);
    setMinute(7);
    await service.runnerGoodbye(pool.credential);
    await checkDeadlines(seat, at(5), at(7));
  });

  await t.test('a peer pausing during a quiet withdrawal keeps its no-room deadline', async t => {
    const personal = await otherRunner('person'), pool = await otherRunner('company');
    t.after(() => runners.runnerGoodbye(pool.credential));
    t.after(() => runners.runnerGoodbye(personal.credential));
    const { service: peer, issuer, Clock, at, setMinute } = timedRunners();
    const own = await peer.fetchSeats(personal.credential, [], { state: 'working' });
    const events = await history();
    const interrupted = new Error('final read failed');
    let failed = false, pause;
    const client = prisma.$extends({ query: {
      async $queryRaw({ args, query }) {
        if (failed || !await prisma.appToken.count({ where: { runnerId: pool.id } })) return query(args);
        failed = true;
        throw interrupted;
      },
      appToken: { async updateMany({ args, query }) {
        const unlocked = await prisma.$queryRaw`SELECT id FROM "AgentSeat" WHERE id = ${away.id} FOR UPDATE SKIP LOCKED`;
        setMinute(2);
        pause = peer.fetchSeats(personal.credential, [own.seats[0].tokenId], { state: 'paused' });
        if (unlocked.length) await pause;
        return query(args);
      } },
    } });
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats, '@/lib/agent-tokens': issuer,
      '@/lib/prisma': { prisma: client } }, { ...globals, Date: Clock });
    setMinute(1);
    await assert.rejects(service.fetchSeats(pool.credential, []), error => error === interrupted);
    await pause;
    assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId: pool.id }, select: { isRevoked: true, revokedAt: true } }),
      [{ isRevoked: true, revokedAt: at(1) }]);
    assert.deepEqual(await history(), [...events, { action: 'agent_seat.no_room', createdAt: at(2) }]);
    await checkDeadlines(away, at(2), at(3));
  });

  await t.test('without figures a quiet renewal keeps the wait and a revoked working trial reopens it on goodbye', async t => {
    const seat = await makeSeat('state only', 'owner', 'other');
    const personal = await otherRunner('person'), pool = await otherRunner('company', { seatId: seat.id });
    t.after(() => runners.runnerGoodbye(personal.credential));
    await runners.fetchSeats(personal.credential, [], { state: 'paused' });
    const due = await seats.noRoomDue(prisma, seat);
    assert.ok(due);
    await runners.fetchSeats(pool.credential, []);
    await runners.renewRunnerTokens({ workspaceId: 'other', actorId: 'owner', runnerId: pool.id });
    assert.deepEqual(await seats.noRoomDue(prisma, seat), due);
    const { seats: [holder] } = await runners.fetchSeats(pool.credential, [], { state: 'working' });
    assert.equal(await prisma.agentSeatRoom.count({ where: { seatId: seat.id } }), 0);
    const tracksLoss = await hasTrialHistory(seat, pool.id);
    assert.equal(await tokens.revokeAgentToken({ workspaceId: 'other', actorId: 'owner', tokenId: holder.tokenId }), true);
    const { revokedAt } = await prisma.appToken.findUniqueOrThrow({ where: { id: holder.tokenId } });
    assert.ok(revokedAt);
    await checkDeadlines(seat, tracksLoss ? revokedAt : null);
    await runners.runnerGoodbye(pool.credential);
    await checkDeadlines(seat, revokedAt);
  });

  await t.test('quiet peer polls update contact without changing zero room or closing its spell after a trial', async () => {
    const disconnected = await makeSeat('disconnected', 'member');
    const removed = await makeSeat('spent and removed', 'member');
    const linked = await makeSeat('spent and linked', 'member');
    const selected = [disconnected, removed, linked];
    for (const seat of selected) {
      const trial = await fetchTrial(seat);
      if (seat !== disconnected) await prisma.agentRunner.update({ where: { id: trial.id }, data: { trialUsedAt: new Date() } });
      if (seat !== linked) await runners.runnerGoodbye(trial.credential);
    }
    const company = await runners.startPairing('peer');
    const { id } = await connect({ code: company.code, kind: 'company' });
    let now = Date.now();
    const peer = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats }, {
      ...globals, Date: class extends Date { constructor(value = now) { super(value); } },
    });
    const rooms = room => selected.map(seat => ({ seat: seat.id, room, program: 'test' }));
    const cached = () => prisma.agentSeat.findMany({ where: { id: { in: selected.map(seat => seat.id) } }, orderBy: { id: 'asc' },
      select: { id: true, room: true, roomProgram: true, roomAt: true, rooms: { where: { runnerId: id }, select: { room: true, at: true } } } });
    const events = action => prisma.appAuditLog.count({ where: { actorId: { in: selected.map(seat => seat.userId) }, action } });
    const first = await peer.fetchSeats(company.credential, [], { state: 'working', rooms: rooms(0) });
    const held = first.seats.map(seat => seat.tokenId);
    const zero = await cached();
    assert.deepEqual(zero.map(row => row.room), [0, 0, 0]);
    assert.equal(await events('agent_seat.no_room'), 3);
    for (const report of [undefined, { rooms: [], ended: [] }]) {
      now += 8 * 60_000;
      const result = await peer.fetchSeats(company.credential, held, report);
      assert.equal(result.seats.length, held.length);
      assert.ok(result.seats.every(row => held.includes(row.tokenId) && row.token === undefined));
      assert.equal((await prisma.agentRunner.findUniqueOrThrow({ where: { id } })).lastSeenAt.getTime(), now);
      assert.deepEqual(await cached(), zero);
      assert.equal(await events('agent_seat.no_room'), 3);
      assert.equal(await events('agent_seat.room_back'), 0);
    }
    await peer.fetchSeats(company.credential, held, { rooms: rooms(70) });
    assert.deepEqual((await cached()).map(row => row.room), [70, 70, 70]);
    assert.equal(await events('agent_seat.room_back'), 3);
  });

  await t.test('a trial cannot follow a retired seat name to another owner or project', async () => {
    await prisma.project.create({ data: { id: 'second', workspaceId: 'w', name: 'Second', slug: 'second', issuePrefix: 'S' } });
    const original = await makeSeat('replacement', 'member');
    const old = await fetchTrial(original);
    await seats.retireSeat({ workspaceId: 'w', actorId: 'owner', seatId: original.id });
    const { seat: replacement } = await seats.createSeat({ workspaceId: 'w', projectId: 'second', actorId: 'owner',
      ownerId: 'owner', name: original.name, role: 'developer', byRunner: true, expiresInDays: 30 });
    assert.equal(replacement.id, original.id);
    assert.equal(replacement.ownerId, 'owner');
    assert.equal(replacement.projectId, 'second');
    for (const have of [[], [old.tokenId]]) {
      await assert.rejects(runners.fetchSeats(old.credential, have), { code: 'runner_refused', status: 401 });
    }
    await assert.rejects(runners.fetchSeats(old.credential, [], { rooms: [room(replacement)] }), { code: 'runner_refused' });
    assert.equal(await prisma.appToken.count({ where: { runnerId: old.id, isRevoked: false } }), 0);
    assert.equal(await prisma.agentSeatRoom.count({ where: { runnerId: old.id } }), 0);
    assert.ok(!(await runners.listRunners('w', 'owner')).company.some(row => row.id === old.id));
    const fresh = await fetchTrial(replacement);
    const held = await runners.fetchSeats(fresh.credential, [fresh.tokenId]);
    assert.deepEqual(Array.from(held.seats, seat => [seat.id, seat.ownerId]), [[replacement.id, 'owner']]);
  });

  await t.test('retiring or deleting the selected seat cannot expose other seats', async () => {
    const other = await runners.startPairing('retire');
    await connect({ ...body, code: other.code });
    await prisma.agentSeat.update({ where: { id: chosen.id }, data: { retiredAt: new Date() } });
    assert.equal((await runners.fetchSeats(other.credential, [])).seats.length, 0);
    await prisma.agentSeat.delete({ where: { id: chosen.id } });
    assert.equal((await runners.fetchSeats(other.credential, [])).seats.length, 0);
  });
});

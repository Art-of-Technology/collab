const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('../security/helpers.cjs');
const { seatsDatabase } = require('./seats-db.cjs');

test('one seat for a company trial', async t => {
  const scopes = ['issues:read', 'issues:write', 'user:read'];
  const db = await seatsDatabase(async prisma => {
    await prisma.user.createMany({ data: ['owner', 'member'].map(id => ({ id, name: id, email: id + '@example.test' })) });
    for (const id of ['w', 'other', 'isolated', 'skew']) {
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
  const runnersAt = (now, issuer = tokens) => load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats, '@/lib/agent-tokens': issuer }, {
    ...globals, Date: class extends Date { constructor(value = now()) { super(value); } },
  });
  const cleanupRunner = (t, runner) => t.after(() => runners.runnerGoodbye(runner.credential));
  const lostRoom = createdAt => ({ action: 'agent_seat.no_room', createdAt });
  const roomBack = createdAt => ({ action: 'agent_seat.room_back', createdAt });
  const fetchFor = (service, runner, have = [], report) => service.fetchSeats(runner.credential, have, report);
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
  const fetch = (have = [], report) => fetchFor(runners, pairing, have, report);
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

      const report = state === 'running' ? { state: 'paused', rooms: [{ ...room(chosen), room: 0 }] } : { state: 'disk_full' };
      await assert.rejects(fetch([], report), { code: 'handoff_unavailable', status: 503 });
      assert.equal((await row('owner')).state, 'working');
      assert.equal((await fetch(held)).seats[0].tokenId, held[0]);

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
    const fresh = await fetchFor(runners, company);
    owners(fresh);
    const held = await fetchFor(runners, company, fresh.seats.map(seat => seat.tokenId));
    owners(held);
    assert.ok(held.seats.every(seat => seat.token === undefined));
    const own = await runners.startPairing('personal');
    await connect({ code: own.code, kind: 'person' });
    const personal = await fetchFor(runners, own);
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
    cleanupRunner(t, pool);
    const first = await fetchFor(runners, pool, [], { state: 'working', rooms: [{ ...room(away), room: 0 }] });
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
      const peer = runnersAt(() => now);
      try { await assert.rejects(fetchFor(peer, pool), error => error === interrupted); }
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

  // The eligible seat read precedes issuance. Interrupt the next delivery read.
  const interruptDelivery = async (pool, poll, during, afterConfirmation = false, final, last = false) => {
    const count = () => prisma.appToken.count({ where: { runnerId: pool.id } });
    const prior = await count();
    const interrupted = new Error('final read failed');
    const transact = prisma.$transaction;
    prisma.$transaction = async function validate(work, ...options) {
      if (options[0]?.isolationLevel !== 'RepeatableRead' || await count() <= prior)
        return transact.call(prisma, work, ...options);
      prisma.$transaction = transact;
      await during?.(() => transact.call(prisma, work, ...options));
      if (last) {
        last = false;
        during = undefined;
        prisma.$transaction = validate;
        return transact.call(prisma, work, ...options);
      }
      if (afterConfirmation) {
        prisma.$transaction = afterConfirmation === 'lost' ? async (...args) => {
          prisma.$transaction = validate;
          await transact.apply(prisma, args);
          throw new Error('lost confirmation');
        } : validate;
        afterConfirmation = false;
        during = final;
        return transact.call(prisma, work, ...options);
      }
      throw interrupted;
    };
    try { await assert.rejects(poll, error => error === interrupted); }
    finally { prisma.$transaction = transact; }
  };

  await t.test("a failed first quiet company poll preserves eight minutes of the paused owner's wait", async t => {
    const personal = await otherRunner('person'), pool = await otherRunner('company');
    cleanupRunner(t, pool);
    cleanupRunner(t, personal);
    await fetchFor(runners, personal, [], { state: 'paused', rooms: [{ ...room(away), room: 0 }] });
    const zero = await savedRoom(), events = await history();
    assert.equal(zero.room, 0);
    assert.equal(events.at(-1).action, 'agent_seat.no_room');
    const now = events.at(-1).createdAt.getTime() + 8 * 60_000;
    const due = new Date(now + 2 * 60_000);
    assert.deepEqual(await seats.noRoomDue(prisma, away, new Date(now)), due);
    const service = runnersAt(() => now);
    await interruptDelivery(pool, () => fetchFor(service, pool));
    assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId: pool.id }, select: { isRevoked: true } }), [{ isRevoked: true }]);
    assert.deepEqual(await savedRoom(), zero);
    assert.deepEqual(await history(), events);
    assert.deepEqual(await seats.noRoomDue(prisma, away, new Date(now)), due);
  });

  const sharedSeat = async (t, name, trial, owner = 'owner') => {
    const seat = await makeSeat(name, owner, 'isolated');
    const personal = await otherRunner('person', undefined, seat.workspaceId);
    const pool = await otherRunner('company', trial ? { seatId: seat.id } : undefined, seat.workspaceId);
    cleanupRunner(t, personal);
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
    cleanupRunner(t, pool);
    const seen = [];
    const { service, issuer, at, setMinute } = timedRunners({ ...seats, async touchCompanyRunner(db, workspaceId, id, now) {
      assert.equal(workspaceId, seat.workspaceId);
      const where = { id: pool.id };
      seen.push(+(await db.agentRunner.findUniqueOrThrow({ where })).lastSeenAt);
      await db.agentRunner.update({ where: { id }, data: { lastSeenAt: now } });
    } });
    const { seats: [held] } = await fetchFor(service, pool, [], { state: 'working' });
    setMinute(4);
    await fetchFor(service, pool, [held.tokenId], { state: 'working' });
    setMinute(10.5);
    await issuer.revokeAgentToken({ workspaceId: seat.workspaceId, actorId: 'owner', tokenId: held.tokenId });
    for (const minute of [11, 11.5]) {
      setMinute(minute);
      await fetchFor(service, pool, [held.tokenId], report);
    }
    assert.deepEqual(seen, [+at(4)]);
  });

  await t.test('a working trial can outlast a cached figure from another runner', async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, 'cached peer', true);
    const early = await otherRunner('company', undefined, seat.workspaceId);
    cleanupRunner(t, early);
    const { service, issuer, at, setMinute } = timedRunners();
    await fetchFor(service, personal, [], { state: 'paused' });
    setMinute(1);
    const { seats: [peer] } = await fetchFor(service, early, [], { rooms: [room(seat)] });
    setMinute(2);
    const { seats: [worker] } = await fetchFor(service, pool, [], { state: 'working' });
    for (const [minute, reply] of [[3, peer], [5, worker]]) {
      setMinute(minute);
      assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: reply.tokenId }), true);
    }
    setMinute(7);
    await service.runnerGoodbye(pool.credential);
    assert.deepEqual((await history(seat)).at(-1), lostRoom(at(5)));
    await checkDeadlines(seat, at(5), at(7));
  });

  await t.test('a silent reconnection outlives its old figure until it leaves', async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, 'silent reconnect', false);
    const { service, at, setMinute } = timedRunners();
    const { seats: [owner] } = await fetchFor(service, personal, [], { state: 'paused' });
    setMinute(1);
    const { seats: [old] } = await fetchFor(service, pool, [], { rooms: [room(seat)] });
    setMinute(2);
    await service.renewRunnerTokens(input);
    setMinute(3);
    const { seats: [next] } = await fetchFor(service, pool);
    assert.ok(next.tokenId && next.tokenId !== old.tokenId);
    for (const minute of [8, 16]) {
      setMinute(minute);
      await fetchFor(service, personal, [owner.tokenId]);
      await fetchFor(service, pool, [next.tokenId]);
    }
    setMinute(18);
    await service.runnerGoodbye(pool.credential);
    await checkDeadlines(seat, at(18), at(18));
  });

  await t.test('a replacement minted after expiry cannot revive a peer on a slower clock', async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, 'clock reversal', true);
    const early = await otherRunner('company', undefined, seat.workspaceId);
    cleanupRunner(t, early);
    const { service, issuer, at, setMinute } = timedRunners();
    await fetchFor(service, personal, [], { state: 'paused' });
    setMinute(1);
    const { seats: [worker] } = await fetchFor(service, pool, [], { rooms: [room(seat)] });
    setMinute(2);
    const { seats: [peer] } = await fetchFor(service, early, [], { rooms: [{ ...room(seat), room: 60 }] });
    await prisma.appToken.update({ where: { id: peer.tokenId }, data: { tokenExpiresAt: at(5) } });
    setMinute(5 + 1 / 60);
    const { seats: [next] } = await fetchFor(service, early);
    assert.ok(next.tokenId && next.tokenId !== peer.tokenId);
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: next.tokenId }), true);
    setMinute(4.5);
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: worker.tokenId }), true);
    setMinute(4.9);
    await service.runnerGoodbye(pool.credential);
    await checkDeadlines(seat, at(4.5), at(4.9));
  });

  for (const kind of ['person', 'company', 'trial', 'early', 'trial deadline']) await t.test(
    `revoking a ${kind} replacement after a clock correction counts only usable originals`, async t => {
    const trial = kind.startsWith('trial');
    const remains = trial || kind === 'early';
    const { seat, personal, pool, input } = await sharedSeat(t, 'replacement ' + kind, trial);
    cleanupRunner(t, pool);
    const holder = kind === 'person' ? personal : pool;
    const { service, issuer, at, setMinute } = timedRunners();
    const [original] = (await fetchFor(service, holder)).seats;
    await prisma.appToken.update({ where: { id: original.tokenId }, data: { tokenExpiresAt: at(5) } });
    setMinute(kind === 'early' ? 3 : kind === 'person' ? 5 : 6);
    const [replacement] = (await fetchFor(service, holder)).seats;
    assert.ok(replacement.token && replacement.tokenId !== original.tokenId);
    setMinute(kind === 'trial deadline' ? 5 : 4);
    const access = { ...input, tokenId: original.tokenId, allowed: true };
    assert.equal(await issuer.setAgentWorkspaceAccess({ ...access, targetWorkspaceId: 'other' }), true);
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: replacement.tokenId }), true);
    const listed = await issuer.listAgentTokens(seat.workspaceId);
    assert.equal(listed.find(row => row.id === original.tokenId).expired, !remains);
    assert.equal(await prisma.workspaceMember.count({ where: { userId: seat.userId, status: true } }), remains ? 2 : 0);
    assert.equal(await issuer.setAgentWorkspaceAccess({ ...access, targetWorkspaceId: 'w' }), remains);
    if (!remains) {
      const [refused] = (await fetchFor(service, holder, [original.tokenId])).seats;
      assert.deepEqual([refused.problem, refused.tokenId], ['paused', null]);
    }
  });

  for (const kind of ['person', 'company', 'trial']) for (const token of ['revoked', 'held', 'renewing']) await t.test(
    `a listed but paused seat cannot overwrite the ${kind} runner's state or room${token === 'revoked' ? '' : ' with a ' + token + ' token'}`, async t => {
    const { seat, personal, pool } = await sharedSeat(t, `denied ${kind} ${token}`, kind === 'trial');
    cleanupRunner(t, pool);
    const holder = kind === 'person' ? personal : pool;
    const { service, issuer, at, setMinute } = timedRunners();
    const { seats: [issued] } = await fetchFor(service, holder, [], { state: 'working', rooms: [room(seat)] });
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
    const reply = await fetchFor(service, holder, [issued.tokenId], { state: 'paused', rooms: [{ ...room(seat), room: 0 }] });
    assert.equal(reply.seats[0].problem, 'paused');
    assert.equal(reply.seats[0].tokenId, null);
    assert.deepEqual(Array.from(reply.refused ?? []), [seat.id]);
    assert.equal((await prisma.agentRunner.findUniqueOrThrow({ where: { id: holder.id } })).state, 'working');
    assert.deepEqual(await prisma.agentSeatRoom.findUniqueOrThrow({ where }), before);
  });

  for (const kind of ['person', 'company', 'trial']) for (const loss of ['expiry', 'revocation', 'deactivation']) await t.test(
    `${kind} report selected before ${loss}`, async t => {
    const { seat, personal, pool } = await sharedSeat(t, loss, kind === 'trial');
    cleanupRunner(t, pool);
    const box = kind === 'person' ? personal : pool;
    const [{ tokenId: id }] = (await fetchFor(runners, box, [], { state: 'working' })).seats;
    const inactive = loss === 'deactivation';
    let changed = false;
    const select = async ({ args, query }) => {
      const rows = await query(args);
      if (!changed && rows.some(row => row.id === id)) {
        changed = true;
        const { userId, workspaceId } = seat;
        if (inactive) await prisma.workspaceMember.update({ where: { userId_workspaceId: { userId, workspaceId } }, data: { status: false } });
        else await prisma.appToken.update({ where: { id }, data: loss === 'expiry' ? { tokenExpiresAt: new Date() } : { isRevoked: true, revokedAt: new Date() } });
      }
      return rows;
    };
    const client = prisma.$extends({ query: { $queryRaw: select, appToken: { findMany: select } } });
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats, '@/lib/prisma': { prisma: client } }, globals);
    const reply = await fetchFor(service, box, [id], { state: 'paused', rooms: [room(seat)] });
    assert.ok(changed && !reply.seats.some(row => row.tokenId === id));
    assert.deepEqual(Array.from(reply.refused ?? []), inactive ? [seat.id] : []);
    assert.equal((await prisma.agentRunner.findUniqueOrThrow({ where: { id: box.id } })).state, inactive ? 'working' : 'paused');
    assert.equal((await prisma.agentSeatRoom.findFirst({ where: { seatId: seat.id } }))?.room, inactive ? undefined : 80);
  });

  for (const kind of ['person', 'company', 'trial']) for (const loss of ['renewal', 'withdrawal', 'mixed']) {
    if (kind === 'trial' && loss === 'mixed') continue;
    await t.test(`${kind} account goes inactive before reporting during ${loss}`, async t => {
      const { seat, personal, pool, input } = await sharedSeat(t, `inactive ${loss}`, kind === 'trial');
      cleanupRunner(t, pool);
      const box = kind === 'person' ? personal : pool;
      const { workspaceId, userId } = seat;
      const peer = loss === 'mixed' && await makeSeat('still eligible', 'owner', workspaceId);
      if (peer) t.after(() => seats.retireSeat({ ...input, seatId: peer.id }));
      const group = peer ? [seat, peer] : [seat];
      const { seats: issued } = await fetchFor(runners, box, [], { state: 'working', rooms: group.map(room) });
      const id = issued.find(s => s.id === seat.id).tokenId;
      const reading = s => prisma.agentSeatRoom.findUniqueOrThrow({ where: { seatId_runnerId: { seatId: s.id, runnerId: box.id } } });
      const before = await reading(seat);
      if (loss === 'renewal') await prisma.appToken.update({ where: { id }, data: { tokenExpiresAt: new Date(Date.now() + 86_400_000) } });
      let changed = false, writes = 0;
      const select = async ({ args, query }) => {
        const rows = await query(args);
        if (!changed && rows.some(row => row.id === id)) {
          changed = true;
          await prisma.workspaceMember.update({ where: { userId_workspaceId: { workspaceId, userId } }, data: { status: false } });
          if (loss === 'withdrawal') await prisma.appToken.update({ where: { id }, data: { isRevoked: true, revokedAt: new Date() } });
        }
        return rows;
      };
      const client = prisma.$extends({ query: {
        $queryRaw: select, appToken: { findMany: select },
        agentRunner: { update({ args, query }) { if (args.data.state) writes++; return query(args); } },
      } });
      const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats, '@/lib/prisma': { prisma: client } }, globals);
      const reply = await fetchFor(service, box, issued.map(s => s.tokenId), {
        state: 'paused', rooms: group.map(s => ({ ...room(s), room: 0 })),
      });
      assert.ok(changed && !reply.seats.some(s => s.id === seat.id && s.tokenId));
      assert.deepEqual(Array.from(reply.refused), [seat.id]);
      assert.deepEqual(await reading(seat), before);
      assert.equal(writes, peer ? 1 : 0);
      assert.equal((await prisma.agentRunner.findUniqueOrThrow({ where: { id: box.id } })).state, peer ? 'paused' : 'working');
      if (peer) assert.equal((await reading(peer)).room, 0);
    });
  }

  await t.test('refused figures leave another connected seat’s zero and both waits intact', async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, 'connected zero', false);
    const blocked = await makeSeat('refused figure', 'owner', seat.workspaceId);
    t.after(() => seats.retireSeat({ workspaceId: seat.workspaceId, actorId: 'owner', seatId: blocked.id }));
    const { service, issuer, at, setMinute } = timedRunners();
    const own = await fetchFor(service, personal, [], { state: 'paused', rooms: [{ ...room(seat), room: 0 }] });
    const zero = await savedRoom(seat), events = await history(seat);
    assert.equal(zero.room, 0);
    setMinute(1);
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: own.seats.find(row => row.id === blocked.id).tokenId }), true);
    setMinute(7);
    const peer = await fetchFor(service, pool);
    for (const [box, initial, minute] of [[personal, own, 8], [pool, peer, 8.5]]) {
      setMinute(minute);
      const held = initial.seats.find(row => row.id === seat.id).tokenId;
      const reply = await fetchFor(service, box, [held], { rooms: [room(blocked)] });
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
    await fetchFor(service, personal, [], { state: 'paused' });
    await service.renewRunnerTokens({ workspaceId: seat.workspaceId, actorId: 'owner', runnerId: personal.id });
    const { seats: [held] } = await fetchFor(service, pool);
    setMinute(0.5);
    assert.equal(await issuer.revokeAgentToken({ workspaceId: seat.workspaceId, actorId: 'owner', tokenId: held.tokenId }), true);
    setMinute(0.4);
    const { seats: [reply], refused } = await fetchFor(service, pool, [], { state: 'working', rooms: [room(seat)] });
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
    cleanupRunner(t, pool);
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
    const [held] = (await fetchFor(service, box, [], { state: 'working', rooms: figure ? [{ ...room(seat), room: 60 }] : [] })).seats;
    assert.deepEqual(seen.splice(0), [0, 0]);
    if (recent) {
      now = start + 4 * 60_000;
      await fetchFor(service, box, [held.tokenId], { state: 'working' });
      assert.deepEqual(seen.splice(0), [0, 4]);
    }
    now = start + 12 * 60_000;
    await fetchFor(service, box, [held.tokenId], pause ? { state: 'paused' } : { rooms: [{ ...room(seat), room: 0 }] });
    assert.deepEqual(seen, [recent ? 4 : 0, 12]);
  });

  await t.test('a delayed report preserves a newer contact and the one-minute heartbeat throttle', async t => {
    const { personal, pool } = await sharedSeat(t, 'contact ordering', false);
    cleanupRunner(t, pool);
    const [held] = (await fetchFor(runners, personal, [], { state: 'working' })).seats;
    const seen = async () => (await prisma.agentRunner.findUniqueOrThrow({ where: { id: personal.id } })).lastSeenAt;
    const start = (await seen()).getTime();
    let now = start + 2 * 60_000;
    const clock = { ...globals, Date: class extends Date { constructor(value = now) { super(value); } } };
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats }, clock);
    const client = prisma.$extends({ query: { agentRunner: { async findUnique({ args, query }) {
      const row = await query(args);
      now = start + 4 * 60_000;
      await fetchFor(service, personal, [held.tokenId], { state: 'working' });
      return row;
    } } } });
    const delayed = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats, '@/lib/prisma': { prisma: client } }, clock);
    await fetchFor(delayed, personal, [held.tokenId], { state: 'paused' });
    assert.deepEqual(await seen(), new Date(start + 4 * 60_000));
    now += 60_000;
    await fetchFor(service, personal, [held.tokenId], { state: 'working' });
    assert.deepEqual(await seen(), new Date(start + 4 * 60_000));
    now++;
    await fetchFor(service, personal, [held.tokenId]);
    assert.deepEqual(await seen(), new Date(now));
  });

  await t.test('losing a working peer and repeating a company pause take constant reads across seats', async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, 'batch wait', false);
    cleanupRunner(t, pool);
    let reads = 0, now = Date.now() + 1000, held = [];
    class Clock extends Date { constructor(value = now) { super(value); } }
    const issuer = loadTokens(Clock);
    const client = prisma.$extends({ query: { $queryRaw({ args, query }) { reads++; return query(args); } } });
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats, '@/lib/agent-tokens': issuer,
      '@/lib/prisma': { prisma: client } }, { ...globals, Date: Clock });
    const pause = () => fetchFor(service, pool, held, { state: 'paused' });
    const measure = async selected => {
      held = (await pause()).seats.map(row => row.tokenId);
      now += 1000;
      await fetchFor(service, personal, [], { state: 'working' });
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

    const working = await fetchFor(service, personal, [], { state: 'working', rooms: batch.map(room) });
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
    for (const box of [pool, peer]) cleanupRunner(t, box);
    const [own] = (await fetchFor(runners, personal, [], { state: 'paused' })).seats;
    const report = { state: 'working', rooms: [room(seat)] };
    const [working] = (await fetchFor(runners, peer, [], report)).seats;
    const [trial] = (await fetchFor(runners, pool, [], report)).seats;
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
    await fetchFor(service, personal, [own.tokenId], { state: 'paused' });
    assert.deepEqual(await history(seat), [...events, lostRoom(loss)]);
    await checkDeadlines(seat, loss, new Date(now));
  });

  for (const item of ['room', 'ended']) await t.test(`a rejected ${item} on first trial contact preserves the paused owner's wait`, async t => {
    const { seat, personal, pool } = await sharedSeat(t, `rejected first ${item}`, true);
    await fetchFor(runners, personal, [], { state: 'paused', rooms: [{ ...room(seat), room: 0 }] });
    const events = await history(seat), zero = await savedRoom(seat);
    assert.deepEqual(events.map(row => row.action), ['agent_seat.no_room']);
    const report = item === 'room' ? { rooms: [room(next)] } : { ended: [{ run: 'previous', program: 'test' }] };
    const reply = await fetchFor(runners, pool, [], report);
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
    cleanupRunner(t, personal);
    await fetchFor(runners, personal, [], { state: concurrent ? 'working' : 'paused' });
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
        if (concurrent) await fetchFor(service, personal, [], { state: 'paused' });
        now += 750;
        throw interrupted;
      }
      return rows;
    } } });
    const trial = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats, '@/lib/prisma': { prisma: client } }, { ...globals, Date: clock });
    const report = contact === 'rejected room' ? { rooms: [room(next)] }
      : contact === 'rejected run' ? { ended: [{ run: 'previous', program: 'test' }] } : {};
    await assert.rejects(fetchFor(trial, pool, [], report), error => error === interrupted);
    assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId: pool.id }, select: { isRevoked: true } }), [{ isRevoked: true }]);
    const expected = concurrent ? [lostRoom(pauseAt)] : [];
    assert.deepEqual(await history(seat), expected);
    assert.deepEqual(await savedRoom(seat), before);
    await checkDeadlines(seat, concurrent ? pauseAt : null, new Date(now));
    await service.runnerGoodbye(pool.credential);
    assert.deepEqual(await history(seat), expected);
  });

  const completion = { ended: [{ run: 'previous', program: 'test' }] };
  for (const kind of ['company', 'person']) for (const outcome of ['ok', 'lost', 'expiry', 'selection', 'report']) await t.test(
    `final confirmation rechecks every seat, ${kind} ${outcome}`, async t => {
    const { seat, pool, personal } = await sharedSeat(t, 'final check ' + kind + outcome, false);
    cleanupRunner(t, pool);
    const runner = kind === 'company' ? pool : personal;
    const { service, issuer, at, setMinute, Clock } = timedRunners();
    const expiry = !['ok', 'lost'].includes(outcome);
    let held, replacement;
    if (expiry) {
      [held] = (await fetchFor(service, runner)).seats;
      await prisma.appToken.update({ where: { id: held.tokenId }, data: { tokenExpiresAt: at(2) } });
      setMinute(1);
      [replacement] = (await fetchFor(service, runner, [held.tokenId])).seats;
      assert.ok(replacement.token && replacement.tokenId !== held.tokenId);
    }
    const other = await makeSeat('another ' + kind + outcome, 'owner', 'isolated');
    t.after(() => seats.retireSeat({ workspaceId: 'isolated', actorId: 'owner', seatId: other.id }));
    const active = status => prisma.workspaceMember.update({ where: { userId_workspaceId: {
      workspaceId: 'isolated', userId: seat.userId } }, data: { status } });
    let writes = 0, delayed = false, observed = 0;
    const client = prisma.$extends({ query: { async $queryRaw({ args, query }) {
      const result = await query(args);
      if (outcome === 'report' && args.sql.includes('pg_current_xact_id()')) delayed = true;
      return result;
    }, async $executeRaw({ args, query }) {
      const result = await query(args);
      if (args.sql.includes("details - 'pending'")) {
        writes++;
        if (!expiry) await active(false);
      }
      return result;
    } } });
    const transact = client.$transaction;
    client.$transaction = async (...args) => {
      const before = writes, result = await transact.apply(client, args);
      if (outcome === 'selection' && !observed && args[1]?.isolationLevel === 'RepeatableRead') delayed = true;
      if (writes > before) {
        if (outcome === 'lost') throw new Error('lost final confirmation');
        if (outcome === 'expiry') delayed = true;
      }
      return result;
    };
    class Delivery extends Clock {
      constructor(value) {
        if (delayed && value === undefined) {
          observed++;
          delayed = false;
          super(at(2));
          setMinute(2 - 1 / 60000);
        } else super(value);
      }
    }
    const actual = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats,
      '@/lib/agent-tokens': issuer, '@/lib/prisma': { prisma: client } }, { ...globals, Date: Delivery });
    try {
      const reply = await fetchFor(actual, runner, held ? [held.tokenId] : [], completion);
      const target = reply.seats.find(row => row.id === seat.id);
      assert.ok(reply.seats.find(row => row.id === other.id).token);
      assert.equal(writes, 1);
      if (expiry) {
        assert.equal(observed, 1);
        assert.equal(await prisma.appToken.count({ where: { id: { in: [held.tokenId, replacement.tokenId] }, isRevoked: false } }), 2);
      }
      assert.ok(!target?.token && !target?.tokenId);
      if (expiry) assert.equal(target.problem, 'handoff_unavailable');
    } finally { if (!expiry) await active(true); }
  });

  for (const kind of ['company', 'person']) for (const end of ['first use', 'expiry']) await t.test(
    'confirmed overlap across issuer skew on ' + kind + ' at ' + end, async t => {
    const { seat, pool, personal, input } = await sharedSeat(t, 'skew ' + kind + end, false);
    cleanupRunner(t, pool);
    const [runner, peer] = kind === 'company' ? [pool, personal] : [personal, pool];
    const { service, issuer, at, setMinute } = timedRunners();
    const zero = { rooms: [{ ...room(seat), room: 0 }] };
    const [owner] = (await fetchFor(service, peer, [], zero)).seats;
    setMinute(0.5);
    const expires = end === 'expiry';
    const [first] = (await fetchFor(service, runner, [], expires ? undefined : { state: 'working', rooms: [room(seat)] })).seats;
    if (expires) await prisma.appToken.update({ where: { id: first.tokenId }, data: { tokenExpiresAt: at(60.4 / 60) } });
    setMinute(60.5 / 60);
    const [next] = (await fetchFor(runnersAt(() => at(1), issuer), runner, expires ? [first.tokenId] : [], { state: 'working', rooms: [room(seat)] })).seats;
    assert.deepEqual(await history(seat), [lostRoom(at(0)), roomBack(expires ? at(1) : at(0.5))]);
    assert.ok(next.token && first.tokenId !== next.tokenId);
    const created = await prisma.appAuditLog.findFirstOrThrow({ where: { action: 'agent_token.created',
      details: { path: ['tokenId'], equals: next.tokenId } } });
    assert.equal(created.details.renewal.tokenId, first.tokenId);
    assert.equal(created.details.renewal.held, expires);
    assert.equal(created.details.renewal.reported, true);
    // Either the predecessor expires on its own or first use retires it 100 ms before the issuer timestamp.
    if (!expires) await prisma.$transaction([
      prisma.appToken.update({ where: { id: next.tokenId }, data: { updatedAt: at(60.501 / 60) } }),
      prisma.appToken.update({ where: { id: first.tokenId }, data: { isRevoked: true, revokedAt: at(60.4 / 60) } }),
    ]);
    setMinute(3);
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: next.tokenId }), true);
    setMinute(4);
    await fetchFor(service, peer, [owner.tokenId], zero);
    await checkDeadlines(seat, at(3), at(4));
  });

  for (const kind of ['company', 'person']) await t.test('a mixed report cannot reconnect an inactive account on ' + kind, async t => {
    const { seat, pool, personal, input } = await sharedSeat(t, 'inactive overlap ' + kind, false);
    cleanupRunner(t, pool);
    const runner = kind === 'company' ? pool : personal;
    const { service, issuer, at, setMinute } = timedRunners();
    const [first] = (await fetchFor(service, runner, [], { state: 'working', rooms: [room(seat)] })).seats;
    await prisma.appToken.update({ where: { id: first.tokenId }, data: { tokenExpiresAt: at(2) } });
    setMinute(1);
    const [second] = (await fetchFor(service, runner, [first.tokenId], { state: 'paused' })).seats;
    assert.ok(second.token && second.tokenId !== first.tokenId);
    const other = await makeSeat('active peer ' + kind, 'owner', 'isolated');
    t.after(() => seats.retireSeat({ workspaceId: 'isolated', actorId: 'owner', seatId: other.id }));
    setMinute(2);
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: second.tokenId }), true);
    assert.equal(await prisma.workspaceMember.count({ where: { userId: seat.userId, workspaceId: 'isolated', status: true } }), 0);
    setMinute(2 - 1 / 60000);
    const reply = await fetchFor(service, runner, [first.tokenId], { state: 'working', rooms: [{ ...room(seat), room: 0 }, room(other)] });
    assert.ok(reply.seats.find(row => row.id === other.id).token);
    assert.deepEqual(Array.from(reply.refused ?? []), [seat.id]);
    const rows = (await seats.runnerRooms(prisma, [seat.id], at(2 - 1 / 60000))).get(seat.id);
    assert.equal(rows.find(row => row.id === runner.id).usable, 0);
    assert.equal(seats.bestRoom(rows, at(2 - 1 / 60000)).room.kind, 'no_room');
    assert.deepEqual(await history(seat), [lostRoom(at(1))]);
    const holders = service.seatRunnerHolders(new Map([[seat.id, rows]]), at(2 - 1 / 60000));
    assert.equal(holders.get(seat.id).find(row => row.runnerId === runner.id).tokenState, 'held');
  });

  for (const action of ['renew', 'goodbye', 'personal revocation', 'personal renewal', 'personal recovery', 'personal heartbeat', 'company heartbeat']) {
    const recovered = action === 'personal recovery';
    await t.test(recovered ? 'a repeated working report confirms personal recovery across a gap'
      : 'a silent replacement across a gap preserves the original wait on ' + action, async t => {
      const { seat, personal, pool, input } = await sharedSeat(t, 'gap ' + action, false);
      if (action !== 'goodbye') cleanupRunner(t, pool);
      const [holder, peer] = action.startsWith('personal') ? [personal, pool] : [pool, personal];
      const { service, issuer, at, setMinute } = timedRunners();
      const zero = { rooms: [{ ...room(seat), room: 0 }] };
      const [own] = (await fetchFor(service, peer, [], zero)).seats;
      setMinute(1);
      const [first] = (await fetchFor(service, holder, [], { state: 'working', rooms: [room(seat)] })).seats;
      setMinute(1.1);
      assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: first.tokenId }), true);
      setMinute(action.endsWith('heartbeat') ? 2.2 : 1.2);
      const [replacement] = (await fetchFor(service, holder, [], recovered ? { state: 'working' } : completion)).seats;
      assert.ok(replacement.tokenId && replacement.tokenId !== first.tokenId);
      const audit = await prisma.appAuditLog.findFirstOrThrow({ where: { action: 'agent_token.created',
        details: { path: ['tokenId'], equals: replacement.tokenId } } });
      assert.equal(audit.details.renewal?.reported, undefined);
      setMinute(5);
      if (action === 'personal revocation') {
        assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: replacement.tokenId }), true);
        await fetchFor(service, peer, [own.tokenId], zero);
      } else if (action === 'goodbye') await service.runnerGoodbye(pool.credential);
      else await service.renewRunnerTokens({ ...input, runnerId: holder.id });
      const loss = at(recovered ? 5 : 1.1);
      assert.deepEqual(await history(seat), [lostRoom(at(0)), roomBack(at(1)), lostRoom(loss)]);
      await checkDeadlines(seat, loss, at(5));
    });

    if (action.endsWith('heartbeat') || action.startsWith('personal')) continue;
    for (const repeat of [false, true]) await t.test(`an interrupted first poll on ${action} respects a ${repeat ? 'repeated' : 'prior'} pause`, async t => {
      const personal = await otherRunner('person', undefined, 'isolated');
      cleanupRunner(t, personal);
      const { service, at, setMinute } = timedRunners();
      await fetchFor(service, personal, [], { state: 'paused' });
      const seat = await makeSeat(`paused before ${action} ${repeat}`, 'owner', 'isolated');
      t.after(() => seats.retireSeat({ workspaceId: seat.workspaceId, actorId: 'owner', seatId: seat.id }));
      const pool = await otherRunner('company', undefined, seat.workspaceId);
      if (action === 'renew') cleanupRunner(t, pool);
      setMinute(2);
      await interruptDelivery(pool, () => fetchFor(service, pool, [], completion), async () => {
        if (repeat) {
          setMinute(3);
          await fetchFor(service, personal, [], { state: 'paused' });
          assert.deepEqual(await history(seat), []);
        }
        setMinute(4);
        if (action === 'renew') await service.renewRunnerTokens({ workspaceId: seat.workspaceId, actorId: 'owner', runnerId: pool.id });
        else await service.runnerGoodbye(pool.credential);
        assert.deepEqual(await history(seat), repeat ? [lostRoom(at(4))] : []);
      });
      assert.deepEqual(await history(seat), repeat ? [lostRoom(at(4))] : []);
      await checkDeadlines(seat, repeat ? at(4) : null, at(4));
    });
  }

  for (const ready of [false, true]) for (const lookup of [false, true]) for (const committed of [false, true]) await t.test(
    `losing the ordinary ${ready ? 'preparation' : 'confirmation'} ${committed ? 'after' : 'before'} commit${lookup ? ' and lookup' : ''}`, async t => {
    const { seat, pool } = await sharedSeat(t, 'ordinary confirmation ' + committed, false);
    cleanupRunner(t, pool);
    const failure = new Error('confirmation interrupted');
    let attempts = 0, fail = lookup;
    const client = prisma.$extends({ query: { $queryRaw({ args, query }) {
      if (fail && args.sql.includes('AS confirmed')) {
        fail = false;
        throw new Error('lookup');
      }
      return query(args);
    }, async $executeRaw({ args, query }) {
      if (!args.sql.includes(ready ? "{pending,ready}" : "details - 'pending'")) return query(args);
      attempts++;
      if (!committed) throw failure;
      return query(args);
    } } });
    const transact = client.$transaction;
    client.$transaction = async (...args) => {
      const before = attempts, result = await transact.apply(client, args);
      if (attempts > before) throw failure;
      return result;
    };
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats, '@/lib/prisma': { prisma: client } }, globals);
    const poll = () => fetchFor(service, pool, [], completion);
    if (committed) {
      const { seats } = await poll();
      assert.ok(seats.find(row => row.id === seat.id)?.token, seats.map(row => row.problem).join(','));
    } else await assert.rejects(poll, error => error === failure);
    assert.equal(attempts, 1);
    assert.equal(fail, false);
    const token = await prisma.appToken.findFirstOrThrow({ where: { runnerId: pool.id, userId: seat.userId } });
    assert.equal(token.isRevoked, !committed);
    const { details } = await prisma.appAuditLog.findFirstOrThrow({ where: { action: 'agent_token.created',
      details: { path: ['tokenId'], equals: token.id } } });
    assert.equal('pending' in details, false);
    assert.equal(!!details.withdrawn, !committed);
    assert.deepEqual(await history(seat), []);
  });
  const pendingDelivery = async (t, holder, poll, afterConfirmation, last) => {
    const issued = Promise.withResolvers(), resume = Promise.withResolvers();
    t.after(() => resume.resolve());
    const pause = async commit => {
      issued.resolve();
      const next = await resume.promise;
      if (next) await commit();
      if (typeof next === 'function') await next();
    };
    const reply = interruptDelivery(holder, poll, last ? undefined : pause, afterConfirmation, last && pause, last);
    await Promise.race([issued.promise, reply.then(() => assert.fail('expected delivery'))]);
    return async commit => { resume.resolve(commit); await reply; };
  };

  for (const action of ['renew', 'goodbye', 'first loss', 'early revoke', 'personal revoke']) await t.test(
    'a positive report before issuance belongs to the first connection on ' + action, async t => {
    const { seat, personal: owner, pool: company, input } = await sharedSeat(t, 'early reading ' + action, false);
    const [personal, pool] = action === 'personal revoke' ? [company, owner] : [owner, company];
    if (action !== 'goodbye') cleanupRunner(t, company);
    const { service, issuer, at, setMinute } = timedRunners();
    const zero = { rooms: [{ ...room(seat), room: 0 }] };
    const gap = action !== 'first loss';
    const own = async () => (await fetchFor(service, personal, [], zero)).seats[0].tokenId;
    let id = gap && await own();
    setMinute(60.5 / 60);
    const earlier = runnersAt(() => at(1), issuer);
    const [first] = (await fetchFor(earlier, pool, [], { state: 'working', rooms: [room(seat)] })).seats;
    const issued = await prisma.appToken.findUniqueOrThrow({ where: { id: first.tokenId } });
    assert.deepEqual(issued.createdAt, at(60.5 / 60));
    if (!gap) {
      setMinute(2);
      id = await own();
    }
    const direct = action.endsWith('revoke');
    const loss = direct ? 60.4 / 60 : gap ? 1.1 : 3;
    setMinute(loss);
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: first.tokenId }), true);
    if (gap && !direct) {
      setMinute(1.2);
      await fetchFor(service, pool, [], completion);
      setMinute(5);
      if (action === 'renew') await service.renewRunnerTokens(input);
      else await service.runnerGoodbye(pool.credential);
    } else {
      setMinute(4);
      await fetchFor(service, personal, [id], zero);
    }
    assert.deepEqual(await history(seat), [...(gap ? [lostRoom(at(0)), roomBack(at(1))] : []), lostRoom(at(loss))]);
    await checkDeadlines(seat, at(loss), at(gap && !direct ? 5 : 4));
  });

  for (const kind of ['company', 'person']) for (const clock of ['revoke', 'late', 'back']) for (const state of ['paused', 'disk_full']) {
    const suffix = kind === 'company' && clock === 'revoke' ? '' : `, ${kind} ${clock}`;
    await t.test('a mixed delivery retry retains another seat’s repeated ' + state + suffix, async t => {
      const { service, at, setMinute } = timedRunners();
      const owner = await otherRunner(kind === 'company' ? 'person' : 'company', undefined, 'isolated');
      const pool = await otherRunner(kind, undefined, 'isolated');
      for (const box of [owner, pool]) cleanupRunner(t, box);
      await fetchFor(service, owner, [], { state });
      const add = async name => {
        const seat = await makeSeat([name, state, kind, clock].join(' '), 'owner', 'isolated');
        t.after(() => seats.retireSeat({ workspaceId: 'isolated', actorId: 'owner', seatId: seat.id }));
        return seat;
      };
      const pending = await add('pending ');
      setMinute(2);
      const first = await pendingDelivery(t, pool, () => fetchFor(service, pool, [], completion));
      setMinute(2.5);
      await fetchFor(service, owner, [], { state });
      const reported = await add('reported ');
      let reads = 0;
      const revoke = async (seat, minute) => {
        setMinute(minute);
        const result = await prisma.appToken.updateMany({ where: { runnerId: pool.id, userId: seat.userId, isRevoked: false },
          data: { isRevoked: true, revokedAt: at(minute) } });
        assert.equal(result.count, 1);
      };
      const transact = prisma.$transaction;
      prisma.$transaction = async (work, options) => {
        const result = await transact.call(prisma, work, options);
        if (Array.isArray(result?.tokens) && options?.isolationLevel === 'RepeatableRead') {
          if (++reads === 1) {
            if (clock === 'revoke') await revoke(reported, 3.25);
            else {
              const changed = await prisma.appToken.updateMany({ where: { runnerId: pool.id, userId: reported.userId }, data: { tokenExpiresAt: at(3.25) } });
              assert.equal(changed.count, 1);
              if (clock === 'back') setMinute(3.5);
            }
          } else if (reads === 2) {
            setMinute(clock === 'back' ? 3 : 3.5);
            await first();
            if (clock !== 'back') await revoke(pending, 4);
          }
        }
        return result;
      };
      try {
        setMinute(3);
        const reply = await fetchFor(service, pool, [], { rooms: [room(reported)] });
        assert.ok(reads >= 2);
        if (clock === 'back') {
          const records = await prisma.appAuditLog.findMany({ where: { workspaceId: 'isolated', action: 'agent_token.created',
            details: { path: ['runnerId'], equals: pool.id } }, select: { details: true } });
          assert.equal(records.length, 3);
          assert.ok(records.every(row => !('pending' in row.details)));
          const delivered = reply.seats.find(row => row.id === pending.id);
          assert.ok(delivered?.token && delivered.tokenId);
          assert.ok(!reply.seats.some(row => row.id === reported.id && (row.token || row.tokenId)));
          assert.ok(records.some(({ details }) => details.tokenId === delivered.tokenId && !details.withdrawn));
          assert.equal(await prisma.appToken.count({ where: { id: delivered.tokenId, userId: pending.userId,
            runnerId: pool.id, isRevoked: false, tokenExpiresAt: { gt: at(3.5) } } }), 1);
          const peer = await prisma.agentRunner.findUniqueOrThrow({ where: { id: owner.id } });
          assert.equal(peer.state, state);
          assert.deepEqual(peer.lastSeenAt, at(2.5));
          return;
        }
        assert.ok(!reply.seats.some(row => row.tokenId));
      } finally { prisma.$transaction = transact; }
      assert.deepEqual(await history(pending), [lostRoom(at(4))]);
      await checkDeadlines(pending, at(4), at(4));
    });
  }

  for (const company of [false, true]) await t.test('confirmed overlap after a gap, company ' + company, async t => {
    const seat = await makeSeat('overlap after gap ' + company, 'owner', 'isolated');
    t.after(() => seats.retireSeat({ workspaceId: seat.workspaceId, actorId: 'owner', seatId: seat.id }));
    const personal = await otherRunner('person', undefined, 'isolated');
    const pool = await otherRunner('company', undefined, 'isolated');
    const input = { workspaceId: 'isolated', actorId: 'owner' };
    cleanupRunner(t, company ? personal : pool);
    const [holder, peer] = company ? [pool, personal] : [personal, pool];
    const { service, issuer, at, setMinute } = timedRunners();
    await fetchFor(service, peer, [], { rooms: [{ ...room(seat), room: 0 }] });
    setMinute(1);
    await fetchFor(service, holder, [], { state: 'working', rooms: [room(seat)] });
    setMinute(2);
    await service.renewRunnerTokens({ ...input, runnerId: holder.id });
    setMinute(3);
    const [first] = (await fetchFor(service, holder)).seats;
    setMinute(5);
    await fetchFor(service, holder, [first.tokenId]);
    setMinute(5.25);
    const [second] = (await fetchFor(service, holder)).seats;
    assert.notEqual(first.tokenId, second.tokenId);
    setMinute(6);
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: first.tokenId }), true);
    setMinute(9);
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: second.tokenId }), true);
    setMinute(9.5);
    await service.runnerGoodbye(holder.credential);
    await checkDeadlines(seat, at(9), at(9.5));
  });

  for (const order of ['12', '21', '123', '132', '213', '231', '312', '321']) for (const company of [true, false]) await t.test(
    `${order.length} overlapping interrupted replies, company ${company}${order === '12' || order === '123' ? '' : ', order ' + order}`, async t => {
    const count = order.length;
    const { seat, personal, pool, input } = await sharedSeat(t, `withdraw ${order} ${company}`, false);
    cleanupRunner(t, pool);
    const [holder, peer] = company ? [pool, personal] : [personal, pool];
    const { service, issuer, at, setMinute } = timedRunners();
    await fetchFor(service, peer, [], { rooms: [{ ...room(seat), room: 0 }] });
    setMinute(1);
    const [first] = (await fetchFor(service, holder, [], { state: 'working', rooms: [room(seat)] })).seats;
    const poll = () => fetchFor(service, holder, [], completion);
    const pending = [];
    for (const second of [70, 90, 95].slice(0, count)) {
      setMinute(second / 60);
      pending.push(await pendingDelivery(t, holder, poll));
      if (second === 70) {
        setMinute(80 / 60);
        assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: first.tokenId }), true);
      }
    }
    for (const [i, position] of [...order].entries()) {
      setMinute((100 + i * 10) / 60);
      await pending[Number(position) - 1]();
    }
    if (count === 3) assert.equal(await prisma.appToken.count({ where: { runnerId: holder.id, revokedAt: at(95 / 60) } }), 1);
    await checkDeadlines(seat, at(80 / 60), at(count === 2 ? 110 / 60 : 2));
    const records = await prisma.appAuditLog.findMany({ where: { workspaceId: seat.workspaceId, action: 'agent_token.created',
      details: { path: ['runnerId'], equals: holder.id } }, select: { details: true } });
    assert.equal(records.length, count + 1);
    assert.deepEqual(records.filter(row => !row.details.withdrawn).map(row => row.details.tokenId), [first.tokenId]);
    assert.ok(records.every(row => 'renewal' in row.details && !('pending' in row.details)));
    setMinute(3);
    await fetchFor(service, peer, [], { rooms: [{ ...room(seat), room: 0 }] });
    await checkDeadlines(seat, at(80 / 60), at(3));
  });

  for (const [retry, end] of [[3.5, 'withdraw'], [4.25, 'withdraw'], [3.5, 'renew'], [3.5, 'goodbye'], [4.25, 'lost acknowledgement']]) await t.test(
    `a peer covering the original loss keeps both waits at the last withdrawal (retry at ${retry}, ${end})`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `covered loss ${retry} ${end}`, false);
    if (end !== 'goodbye') cleanupRunner(t, pool);
    const { service, issuer, at, setMinute } = timedRunners();
    const [own] = (await fetchFor(service, personal, [], { rooms: [{ ...room(seat), room: 0 }] })).seats;
    setMinute(1);
    const [first] = (await fetchFor(service, pool, [], { state: 'working', rooms: [room(seat)] })).seats;
    const pending = minute => {
      setMinute(minute);
      return pendingDelivery(t, pool, () => fetchFor(service, pool, [], completion));
    };
    const withdraw = await pending(2);
    setMinute(2.5);
    await fetchFor(service, personal, [own.tokenId], { rooms: [{ ...room(seat), room: 60 }] });
    setMinute(3);
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: first.tokenId }), true);
    const pause = async () => {
      setMinute(4);
      await fetchFor(service, personal, [own.tokenId], { state: 'paused' });
    };
    if (retry > 4) await pause();
    const withdrawRetry = await pending(retry);
    if (retry < 4) await pause();
    setMinute(4.5);
    await withdraw(end === 'lost acknowledgement');
    assert.deepEqual(await history(seat), [lostRoom(at(0)), roomBack(at(1))]);
    setMinute(5);
    if (end === 'renew') await service.renewRunnerTokens(input);
    if (end === 'goodbye') await service.runnerGoodbye(pool.credential);
    await withdrawRetry();
    assert.deepEqual(await history(seat), [lostRoom(at(0)), roomBack(at(1)), lostRoom(at(5))]);
    await checkDeadlines(seat, at(5), at(5));
  });

  for (const trial of [false, true]) for (const committed of [true, false]) await t.test(
    `${trial ? 'trial ' : ''}failed room delivery respects a report that ${committed ? 'committed without acknowledgement' : 'rolled back'}`, async t => {
    const seat = await makeSeat(`committed room ${trial} ${committed}`, 'owner', 'isolated');
    t.after(() => seats.retireSeat({ workspaceId: seat.workspaceId, actorId: 'owner', seatId: seat.id }));
    const peer = await otherRunner('company', undefined, seat.workspaceId);
    const pool = await otherRunner('company', trial ? { seatId: seat.id } : undefined, seat.workspaceId);
    for (const box of [peer, pool]) cleanupRunner(t, box);
    const { service, at, setMinute } = timedRunners();
    await fetchFor(service, peer, [], { state: 'paused' });
    setMinute(1);
    const lost = new Error('report interrupted');
    const transact = prisma.$transaction;
    const where = { seatId_runnerId: { seatId: seat.id, runnerId: pool.id } };
    const interrupt = async db => {
      if (await db.agentSeatRoom.findUnique({ where })) {
        prisma.$transaction = transact;
        setMinute(2);
        throw lost;
      }
    };
    prisma.$transaction = async (work, ...options) => {
      const result = await transact.call(prisma, async tx => {
        const value = await work(tx);
        if (!committed) await interrupt(tx);
        return value;
      }, ...options);
      if (committed) await interrupt(prisma);
      return result;
    };
    try {
      await assert.rejects(fetchFor(service, pool, [], { state: 'working', rooms: [room(seat)] }), error => error === lost);
    } finally { prisma.$transaction = transact; }
    assert.equal((await prisma.agentSeatRoom.findUnique({ where }))?.room, committed ? 80 : undefined);
    const { details } = await prisma.appAuditLog.findFirstOrThrow({ where: { workspaceId: seat.workspaceId, action: 'agent_token.created',
      details: { path: ['runnerId'], equals: pool.id } } });
    assert.equal('pending' in details, false);
    assert.equal(details.withdrawn, committed ? undefined : true);
    assert.deepEqual((await prisma.appToken.findUniqueOrThrow({ where: { id: details.tokenId } })).revokedAt, at(2));
    assert.equal((await savedRoom(seat)).room, null);
    assert.deepEqual(await history(seat), committed ? [lostRoom(at(0)), roomBack(at(1)), lostRoom(at(2))] : [lostRoom(at(0))]);
    await checkDeadlines(seat, at(committed ? 2 : 0), at(2));
  });

  for (const state of ['paused', 'disk_full']) await t.test('unchanged ' + state + ' cannot fill a blank aggregate', async t => {
    const { seat, pool } = await sharedSeat(t, 'no new reading ' + state, false);
    cleanupRunner(t, pool);
    const other = await otherRunner('company', undefined, 'isolated');
    cleanupRunner(t, other);
    const { service, setMinute } = timedRunners();
    await fetchFor(service, pool, [], { state, rooms: [{ ...room(seat), room: 0 }] });
    const before = await savedRoom(seat), events = await history(seat);
    assert.equal(before.room, null);
    setMinute(2);
    await interruptDelivery(other, () => fetchFor(service, other, [], { ended: [{ run: 'previous', program: 'test' }] }));
    assert.deepEqual(await savedRoom(seat), before);
    assert.deepEqual(await history(seat), events);
  });

  for (const state of ['paused', 'disk_full', 'zero']) await t.test('a working peer reports ' + state + ' during withdrawal', async t => {
    const { seat, pool, personal, input } = await sharedSeat(t, 'previously working ' + state, false);
    cleanupRunner(t, pool);
    const { service, issuer, at, setMinute } = timedRunners();
    const [owner] = (await fetchFor(service, personal, [], { state: 'working', rooms: [{ ...room(seat), room: 60 }] })).seats;
    setMinute(1);
    const [first] = (await fetchFor(service, pool, [], { state: 'working', rooms: [room(seat)] })).seats;
    setMinute(2);
    await interruptDelivery(pool, () => fetchFor(service, pool, [], { ended: [{ run: 'previous', program: 'test' }] }), async () => {
      setMinute(3);
      assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: first.tokenId }), true);
      setMinute(4);
      await fetchFor(service, personal, [owner.tokenId], state === 'zero' ? { rooms: [{ ...room(seat), room: 0 }] } : { state });
      assert.deepEqual(await history(seat), []);
      setMinute(5);
    });
    await checkDeadlines(seat, at(5), at(5));
    setMinute(6);
    await service.renewRunnerTokens(input);
    await checkDeadlines(seat, at(5), at(6));
  });

  for (const state of ['paused', 'disk_full']) for (const [order, commit] of [['12'], ['21'], ['12', true], ['early', true], ['confirmed']]) await t.test(
    `overlapping replies retain a repeated ${state} report in order ${order}${commit ? ' after lost acknowledgement' : ''}`, async t => {
    const { service, at, setMinute } = timedRunners();
    const peer = await otherRunner('person', undefined, 'isolated'), pool = await otherRunner('company', undefined, 'isolated');
    for (const box of [peer, pool]) cleanupRunner(t, box);
    await fetchFor(service, peer, [], { state });
    const seat = await makeSeat(`repeat ${state} ${order}${commit ? ' committed' : ''}`, 'owner', 'isolated');
    t.after(() => seats.retireSeat({ workspaceId: seat.workspaceId, actorId: 'owner', seatId: seat.id }));
    const pending = minute => {
      setMinute(minute);
      return pendingDelivery(t, pool, () => fetchFor(service, pool, [], completion), minute === 3 && order === 'confirmed');
    };
    const first = await pending(2);
    setMinute(2.5);
    await fetchFor(service, peer, [], { state });
    const second = await pending(3);
    const withdraw = async () => {
      setMinute(3.5);
      await (order === '21' ? second : first)();
      assert.deepEqual(await history(seat), []);
      setMinute(4);
    };
    if (order === 'early') await second(withdraw);
    else {
      await withdraw();
      await (order === '21' ? first : second)(commit);
    }
    assert.deepEqual(await history(seat), [lostRoom(at(4))]);
    await checkDeadlines(seat, at(4), at(4));
    const records = await prisma.appAuditLog.findMany({ where: { workspaceId: seat.workspaceId, action: 'agent_token.created',
      details: { path: ['runnerId'], equals: pool.id } }, select: { details: true } });
    assert.equal(records.length, 2);
    assert.ok(records.every(({ details }) => details.withdrawn && !('pending' in details)));
  });

  for (const [state, action] of [['paused'], ['disk_full'], ['paused', 'repeat'], ['disk_full', 'repeat'],
    ['paused', 'skew'], ['disk_full', 'reverse'], ['paused', 'same'], ['paused', 'self'],
    ['paused', 'working'], ['disk_full', 'working repeat'], ['paused', 'working first']]) await t.test(
    `a failed completion-only poll respects a prior ${state} report (${action ?? 'unchanged'})`, async t => {
    const { service, at, setMinute } = timedRunners();
    const reverse = action === 'reverse', repeat = ['repeat', 'same', 'working repeat', 'working first'].includes(action);
    const initial = action === 'working first' ? 'working' : state;
    const personal = await otherRunner(reverse ? 'company' : 'person', undefined, 'isolated');
    cleanupRunner(t, personal);
    await fetchFor(service, personal, [], { state: initial });
    assert.equal((await prisma.agentRunner.findUniqueOrThrow({ where: { id: personal.id } })).state, initial);
    const pool = action === 'self' ? personal : await otherRunner(reverse ? 'person' : 'company', undefined, 'isolated');
    if (pool !== personal) cleanupRunner(t, pool);
    const create = async name => {
      const seat = await makeSeat(name, 'owner', 'isolated');
      t.after(() => seats.retireSeat({ workspaceId: 'isolated', actorId: 'owner', seatId: seat.id }));
      return seat;
    };
    const have = [];
    if (action?.startsWith('working')) {
      await create('active ' + action);
      have.push((await fetchFor(service, pool, [], { state: 'working' })).seats[0].tokenId);
    }
    const seat = await create('ended only ' + state + (action ?? ''));
    if (state === 'disk_full') await fetchFor(service, personal);
    if (action === 'skew') await prisma.agentRunner.update({ where: { id: personal.id }, data: { updatedAt: new Date(+at(2) + 1) } });
    const before = await savedRoom(seat);
    assert.deepEqual(await history(seat), []);
    setMinute(2);
    await interruptDelivery(pool, () => fetchFor(service, pool, have, { ended: [{ run: 'unknown', program: 'test' }] }), async () => {
      if (!repeat) return;
      if (action !== 'same') setMinute(2.1);
      await fetchFor(service, personal, [], { state });
      assert.deepEqual(await history(seat), []);
      setMinute(2.2);
    });
    const withdrawn = at(repeat ? 2.2 : 2);
    assert.equal(await prisma.appToken.count({ where: { runnerId: pool.id, revokedAt: withdrawn } }), 1);
    assert.deepEqual(await savedRoom(seat), before);
    assert.deepEqual(await history(seat), repeat ? [lostRoom(withdrawn)] : []);
    await checkDeadlines(seat, repeat ? withdrawn : null, withdrawn);
  });

  for (const [stage, start = 5, reverse = false, recovery = true] of [
    [''], ['pending'], ['overlap', 3.25], ['confirmed'], ['confirmed overlap', 3.25], ['pending confirmed overlap', 3.25],
    ['late', 4.25], ['confirmed late', 4.25], ['reverse', 3.25, true], ['reverse late', 4.25, true],
    ['confirmed reverse', 4.25, true], ['reverse gap', 5, true], ['no', 4.25, false, false],
    ['no reverse', 4.25, true, false], ['no reverse gap', 5, true, false],
  ]) await t.test(
    stage ? 'withdrawal with ' + stage + ' recovery' : 'withdrawal keeps post-confirmation recovery out of a later poll', async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, 'silent polls' + stage);
    cleanupRunner(t, pool);
    const { service, issuer, at, setMinute } = timedRunners();
    const measure = (have, value) => fetchFor(service, personal, have, { rooms: [{ ...room(seat), room: value }] });
    const [peer] = (await measure([], 0)).seats;
    setMinute(1);
    const [first] = (await fetchFor(service, pool, [], { state: 'working', rooms: [room(seat)] })).seats;
    const silent = () => fetchFor(service, pool, [], completion);
    const overlap = start < 4.5, confirmed = stage.includes('confirmed');
    let withdraw, next;
    const begin = async () => {
      setMinute(start);
      withdraw = await pendingDelivery(t, pool, silent, confirmed, confirmed);
    };
    const recover = async () => {
      if (start < 3.5) await begin();
      if (!recovery) return;
      setMinute(3.5);
      await measure([peer.tokenId], 60);
      setMinute(4);
      await measure([peer.tokenId], 0);
    };
    setMinute(2);
    await interruptDelivery(pool, silent, async () => {
      setMinute(3);
      assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: first.tokenId }), true);
      next = await prisma.appToken.findFirstOrThrow({ where: { runnerId: pool.id, isRevoked: false }, select: { id: true } });
      if (stage.startsWith('pending')) await recover();
    }, true, async () => {
      if (!stage.startsWith('pending')) await recover();
      if (start === 4.25) await begin();
      setMinute(4.5);
      assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: next.id }), true);
      if (!overlap) await begin();
      setMinute(6);
      if (reverse) {
        await withdraw();
        setMinute(7);
      }
    }, true);
    const last = (await history(seat)).at(-1);
    const records = await prisma.appAuditLog.findMany({ where: { actorId: seat.userId, action: 'agent_token.created' }, select: { details: true } });
    setMinute(7);
    if (!reverse) await withdraw();
    if (!reverse && recovery) assert.deepEqual(last, overlap ? roomBack(at(1)) : lostRoom(at(4.5)));
    const pending = records.filter(({ details }) => details.pending);
    assert.equal(pending.length, confirmed || reverse ? 0 : 1);
    if (!overlap && pending.length) assert.equal(pending[0].details.pending.loss, undefined);
    const loss = !recovery ? 3 : !overlap ? 4.5 : reverse ? 6 : 7;
    assert.deepEqual((await history(seat)).at(-1), lostRoom(at(loss)));
    await checkDeadlines(seat, at(loss), at(7));
  });

  for (const company of [false, true]) for (const [change, loss, commitLast] of [['renewal', 2], ['overlap', 3], ['repeat', 2], ['zero', 3], ['room', 5],
    ['management', 2], ['revoke then renew', 2], ['repeat zero', 3], ['repeat room', 5], ['repeat pause', 3], ['management room', 5],
    ['failed heartbeat', 2], ['failed heartbeat then renewal', 2], ['lost acknowledgement', 2],
    ['recovered then zero', 5], ['recovered then pause', 5], ['recovered then pause', 5, true], ['recovered then pause', 5, 'before'],
    ['recovered then zero', 5, 'confirmed'], ['recovered then pause', 5, 'confirmed'],
    ['recovered then zero', 5, 'final'], ['recovered then pause', 5, 'final'],
    ['recovered then zero', 5, 'last'], ['recovered then pause', 5, 'last'], ['repeat zero', 3, 'last']]) await t.test(
    `an undelivered connection cannot supply room (${change}, company ${company}${commitLast === 'last' ? ', after clearing pending' : commitLast === 'final' ? ', during final check' : commitLast === 'confirmed' ? ', after confirmation' : commitLast === 'before' ? ', already committed' : commitLast ? ', lost acknowledgement' : ''})`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `undelivered ${change} ${company}${commitLast ? ' ' + commitLast : ''}`, false);
    cleanupRunner(t, pool);
    const { service, issuer, at, setMinute } = timedRunners();
    const [holder, peer] = company ? [pool, personal] : [personal, pool];
    const heartbeat = change.startsWith('failed heartbeat');
    const interrupted = change === 'lost acknowledgement', recovered = change.startsWith('recovered');
    const revoked = change === 'revoke then renew';
    const overlap = !revoked && !heartbeat && !interrupted && !['renewal', 'repeat', 'management'].includes(change);
    const pause = { state: company ? 'paused' : 'disk_full' };
    const toZero = (!recovered && change.endsWith('zero')) || change === 'repeat pause';
    const measured = toZero || change.endsWith('room');
    const zero = { rooms: [{ ...room(seat), room: 0 }] };
    const positive = { rooms: [{ ...room(seat), room: 60 }] };
    const [own] = (await fetchFor(service, peer, [], toZero ? positive : zero)).seats;
    setMinute(1);
    const [first] = (await fetchFor(service, holder, [], { state: 'working', rooms: [room(seat)] })).seats;
    setMinute(2);
    if (!overlap) {
      if (revoked) assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: first.tokenId }), true);
      else await service.renewRunnerTokens({ ...input, runnerId: holder.id });
      setMinute(heartbeat ? 2.5 : 3);
    }
    const final = async () => {
      setMinute(3.5);
      if (recovered) await fetchFor(service, peer, [own.tokenId], positive);
      setMinute(4);
      await fetchFor(service, peer, [own.tokenId], change === 'recovered then pause' ? pause : zero);
      setMinute(5);
    };
    await interruptDelivery(holder, () => fetchFor(service, holder, [], completion), async commit => {
      if (interrupted) await commit();
      if (change === 'renewal') return;
      if (heartbeat) {
        setMinute(3.75);
        const failed = new Error('seat selection failed');
        const transact = prisma.$transaction;
        prisma.$transaction = async () => { throw failed; };
        try { await assert.rejects(fetchFor(service, holder), error => error === failed); }
        finally { prisma.$transaction = transact; }
        assert.deepEqual((await prisma.agentRunner.findUniqueOrThrow({ where: { id: holder.id } })).lastSeenAt, at(3.75));
      }
      if (measured) {
        setMinute(2.5);
        await fetchFor(service, peer, [own.tokenId], change === 'repeat pause' ? pause : toZero ? zero : positive);
      }
      if (overlap) {
        setMinute(3);
        assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: first.tokenId }), true);
      }
      if (commitLast === 'final' || commitLast === 'last') return;
      if (commitLast === 'before') await commit();
      if (recovered) {
        setMinute(3.5);
        await fetchFor(service, peer, [own.tokenId], positive);
      }
      setMinute(4);
      if (change === 'overlap' || interrupted) return;
      if (revoked || change === 'management' || change === 'failed heartbeat then renewal') await service.renewRunnerTokens({ ...input, runnerId: holder.id });
      else await fetchFor(service, peer, [own.tokenId], ['zero', 'room', 'repeat pause', 'management room', 'recovered then pause'].includes(change) ? pause : zero);
      if (heartbeat) assert.deepEqual(await history(seat), [lostRoom(at(0)), roomBack(at(1)), lostRoom(at(2))]);
      setMinute(5);
      if (change === 'management room') await service.renewRunnerTokens({ ...input, runnerId: holder.id });
      if (commitLast === true) await commit();
    }, ['confirmed', 'final', 'last'].includes(commitLast) && (company ? 'lost' : true),
    ['final', 'last'].includes(commitLast) ? final : undefined, commitLast === 'last');
    const lost = at(loss), end = change === 'renewal' || change === 'overlap' || interrupted ? 4 : 5;
    const events = toZero ? [lostRoom(lost)] : [lostRoom(at(0)), roomBack(at(1)), lostRoom(lost)];
    assert.deepEqual(await history(seat), events);
    await checkDeadlines(seat, lost, at(end));
    setMinute(end + 1);
    await fetchFor(service, peer, [own.tokenId], zero);
    assert.deepEqual(await history(seat), events);
    await checkDeadlines(seat, lost, at(end + 1));
  });

  for (const [disconnect, loss, contact] of [[2.5, 3], [3.5, 5], [2.5, 5, 'working'], [2.5, 3, 'quiet'],
    [2.5, 5, 'held'], [2.5, 5, 'personal'], [2.5, 5, 'figure'], [2.5, 5, 'first figure']]) await t.test(
    contact === 'first figure' ? 'a peer’s first positive figure without a state covers the loss until minute 5'
      : contact ? `a ${contact} reconnection with a fresh saved figure dates the loss at minute ${loss}`
      : `a peer reconnecting to pause only covered the loss if connected at minute three (disconnected at ${disconnect})`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `peer disconnected at ${disconnect}${contact ? ' ' + contact : ''}`, false);
    const peer = contact === 'personal' ? personal : await otherRunner('company', undefined, seat.workspaceId);
    if (peer !== personal) cleanupRunner(t, peer);
    cleanupRunner(t, pool);
    const { service, issuer, at, setMinute } = timedRunners();
    await fetchFor(service, peer, [], { state: contact && 'working',
      rooms: contact === 'first figure' ? [] : [{ ...room(seat), room: contact === 'figure' ? 0 : 60 }] });
    setMinute(1);
    const [first] = (await fetchFor(service, pool, [], { state: 'working', rooms: [room(seat)] })).seats;
    setMinute(2);
    await interruptDelivery(pool, () => fetchFor(service, pool, [], completion), async () => {
      const renew = async () => {
        setMinute(disconnect);
        assert.equal((await service.renewRunnerTokens({ ...input, runnerId: peer.id })).revokedTokens, 1);
      };
      if (disconnect < 3) await renew();
      setMinute(3);
      assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: first.tokenId }), true);
      if (disconnect > 3) await renew();
      const have = [];
      if (contact) {
        setMinute(3.5);
        const working = { state: 'working' };
        const figure = contact === 'figure' || contact === 'first figure';
        if (figure) setMinute(3.5 + 0.5 / 60);
        const [token] = (await fetchFor(figure ? runnersAt(() => at(3.5), issuer) : service, peer, [],
          figure ? { rooms: [{ ...room(seat), room: 60 }] } : ['quiet', 'held'].includes(contact) ? {} : working)).seats;
        assert.ok(token.token);
        have.push(token.tokenId);
        if (contact === 'held') {
          setMinute(3.75);
          await fetchFor(service, peer, have, working);
        }
      }
      setMinute(4);
      await fetchFor(service, peer, have, { state: 'paused' });
      setMinute(5);
    });
    assert.deepEqual(await history(seat), contact === 'figure'
      ? [lostRoom(at(0)), roomBack(at(1)), lostRoom(at(loss))] : [lostRoom(at(loss))]);
    await checkDeadlines(seat, at(loss), at(5));
  });

  await t.test('a working personal recovery survives a company peer arriving later', async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, 'personal contact', false);
    cleanupRunner(t, pool);
    const { service, at, setMinute } = timedRunners();
    const renew = () => service.renewRunnerTokens({ ...input, runnerId: personal.id });
    setMinute(1);
    await fetchFor(service, personal, [], { state: 'working', rooms: [room(seat)] });
    setMinute(70 / 60);
    await renew();
    setMinute(1.5);
    await fetchFor(service, personal, [], { state: 'working' });
    setMinute(95 / 60);
    await fetchFor(service, pool, [], { rooms: [{ ...room(seat), room: 0 }] });
    setMinute(100 / 60);
    await renew();
    await checkDeadlines(seat, at(100 / 60), at(100 / 60));
  });

  for (const offset of [90.4, 90.6]) for (const action of ['withdrawal', 'renewal', 'goodbye']) await t.test(
    'a confirmed replacement withdrawn ' + (offset < 90.5 ? 'before' : 'after') + ' its issuer timestamp loses room at ' + action, async t => {
    const seat = await makeSeat('issuer ahead at ' + action + offset, 'owner', 'skew');
    const personal = await otherRunner('person', undefined, seat.workspaceId);
    const pool = await otherRunner('company', undefined, seat.workspaceId);
    const input = { workspaceId: seat.workspaceId, actorId: 'owner', runnerId: personal.id };
    if (action !== 'goodbye') cleanupRunner(t, personal);
    t.after(() => seats.retireSeat({ workspaceId: seat.workspaceId, actorId: 'owner', seatId: seat.id }));
    cleanupRunner(t, pool);
    const { service, issuer, at, setMinute } = timedRunners();
    await fetchFor(service, pool, [], { rooms: [{ ...room(seat), room: 0 }] });
    setMinute(1);
    const [first] = (await fetchFor(service, personal, [], { state: 'working', rooms: [room(seat)] })).seats;
    setMinute(70 / 60);
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: first.tokenId }), true);
    setMinute(90.5 / 60);
    let now = at(90 / 60);
    const client = runnersAt(() => now, issuer);
    const loss = at(offset / 60);
    const poll = () => fetchFor(client, personal, [], { state: 'working' });
    if (action === 'withdrawal') await interruptDelivery(personal, poll, () => { now = loss; });
    else {
      await poll();
      now = loss;
      if (action === 'renewal') await client.renewRunnerTokens(input);
      else await client.runnerGoodbye(personal.credential);
    }
    const replacement = await prisma.appToken.findFirstOrThrow({ where: { runnerId: personal.id, id: { not: first.tokenId } } });
    assert.deepEqual(replacement.createdAt, at(90.5 / 60));
    assert.deepEqual(replacement.revokedAt, loss);
    assert.deepEqual(await history(seat), [lostRoom(at(0)), roomBack(at(1)), lostRoom(loss)]);
    await checkDeadlines(seat, loss, loss);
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
    await interruptDelivery(pool, () => fetchFor(service, pool, [], quiet ? {} : { state: 'working' }), async () => {
      await fetchFor(runners, personal, [], { state: 'paused' });
      assert.deepEqual(await history(seat), []);
      failed = true;
    });
    assert.ok(persistent ? failures > 1 : failures === 1);
    const { isRevoked, revokedAt } = await prisma.appToken.findFirstOrThrow({ where: { runnerId: pool.id, userId: seat.userId } });
    assert.equal(isRevoked, !persistent);
    assert.equal(await prisma.agentSeatRoom.count({ where: { seatId: seat.id } }), 0);
    assert.deepEqual(await history(seat), persistent ? [] : [lostRoom(revokedAt)]);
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
    if (!recovered) cleanupRunner(t, pool);
    const [source, peer] = outcome === 'personal' ? [personal, pool] : [pool, personal];
    await fetchFor(runners, peer, [], { state: 'working', rooms: [{ ...room(seat), room: 0 }] });
    const zero = await savedRoom(seat);
    const [held] = (await fetchFor(runners, source)).seats;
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
            const later = await fetchFor(runners, source, [held.tokenId], { rooms: [{ ...room(seat), room: 90, program: 'later' }] });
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
    const issuer = outcome !== 'trial fallback' ? tokens : { ...tokens, async createAgentToken(input) {
      const result = await tokens.createAgentToken(input);
      assert.equal(result.error, 'paused');
      const { userId, workspaceId } = seat;
      await prisma.workspaceMember.update({ where: { userId_workspaceId: { userId, workspaceId } }, data: { status: true } });
      return result;
    } };
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-tokens': issuer, '@/lib/agent-seats': seats, '@/lib/prisma': { prisma: client } }, {
      ...globals, Date: class extends Date { constructor(value = now) { super(value); } },
    });
    let reply;
    try { reply = await fetchFor(service, source, [held.tokenId], { state: 'working', rooms: [room(seat)] }); }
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
        lostRoom(early ? zero.roomAt : loss), roomBack(new Date(gap ? now : now + 1)),
      ]);
      await checkDeadlines(seat, null, new Date(now));
    } else if (direct) {
      assert.ok(reply.seats[0].token && reply.seats[0].tokenId !== held.tokenId);
      const replacement = await prisma.appToken.findUniqueOrThrow({ where: { id: reply.seats[0].tokenId } });
      assert.equal(replacement.createdAt.getTime() - loss.getTime(), gap);
      assert.deepEqual(await savedRoom(seat), { room: 80, roomAt: new Date(reportedAt), roomProgram: 'test' });
      const events = [
        lostRoom(zero.roomAt),
        roomBack(new Date(reportedAt)),
      ];
      if (tracksLoss && gap > 0) events.push(roomBack(new Date(now)));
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
      assert.deepEqual(await history(seat), [...events, lostRoom(new Date(now))]);
      await checkDeadlines(seat, new Date(now), new Date(now));
    }
  });

  const delayDelivery = async (t, seat, box, report) => {
    const { seats: held } = await fetchFor(runners, box);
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
    const reply = fetchFor(service, box, held.map(row => row.tokenId), report);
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
    cleanupRunner(t, other);
    t.after(() => seats.retireSeat({ workspaceId, actorId: 'owner', seatId: seat.id }));
    const input = { workspaceId, actorId: 'owner', runnerId: working.id };
    const empty = { state: 'working', rooms: [{ ...room(seat), room: 0 }] };
    const zero = await runners.fetchSeats(reconnect ? other.credential : working.credential, [], empty);
    const own = reconnect ? zero : await fetchFor(runners, other, [], { state: 'paused' });
    if (reconnect) {
      await fetchFor(runners, working, [], { state: 'working', rooms: [room(seat)] });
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
    const peer = reconnect ? await fetchFor(service, working) : zero;
    for (const minutes of reconnect ? [8] : [8, 16]) {
      now = start + minutes * 60_000;
      await fetchFor(service, other, own.seats.map(row => row.tokenId));
      await fetchFor(service, working, peer.seats.map(row => row.tokenId));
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
      await fetchFor(service, quiet);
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
      cleanupRunner(t, replacement);
    } else if (action === 'remove') await service.removeRunner(input);
    else if (action === 'renew') {
      await service.renewRunnerTokens(input);
      cleanupRunner(t, working);
    } else await service.runnerGoodbye(working.credential);
    if (silent === 'last') {
      assert.deepEqual(await history(seat), [...events, lostRoom(loss)]);
      if (!reconnect) {
        now += 250;
        await fetchFor(service, other, own.seats.map(row => row.tokenId), { state: 'paused' });
      }
      now += 500;
      await service.runnerGoodbye(quiet.credential);
    }
    if (reconnect) assert.deepEqual(await savedRoom(seat), cached);
    assert.deepEqual(await history(seat), [...events, lostRoom(loss)]);
    await checkDeadlines(seat, loss, new Date(now));
  });

  for (const [kind, change] of [['personal', 'archive'], ['company', 'archive'], ['company', 'inactive owner']]) await t.test(
    `a ${kind} runner keeps its last state after a fully refused report (${change})`, async t => {
      const member = change === 'inactive owner' && await prisma.workspaceMember.create({ data: { workspaceId: 'isolated', userId: 'member' } });
      const { seat, personal, pool } = await sharedSeat(t, 'refused after change', false, member ? 'member' : 'owner');
      if (member) t.after(() => prisma.workspaceMember.delete({ where: { id: member.id } }));
      cleanupRunner(t, pool);
      const runner = kind === 'personal' ? personal : pool;
      const { service, at, setMinute } = timedRunners();
      const [issued] = (await fetchFor(service, runner, [], { state: 'working', rooms: [room(seat)] })).seats;
      const changeSeat = unavailable => change === 'archive'
        ? prisma.project.update({ where: { id: seat.projectId }, data: { isArchived: unavailable } })
        : prisma.workspaceMember.update({ where: { id: member.id }, data: { status: !unavailable } });
      await changeSeat(true);
      try {
        setMinute(2);
        const reply = await fetchFor(service, runner, [issued.tokenId], { state: 'paused', rooms: [{ ...room(seat), room: 0 }] });
        assert.equal(reply.seats.length, 0);
        assert.deepEqual(Array.from(reply.refused), [seat.id]);
        const row = await prisma.agentRunner.findUniqueOrThrow({ where: { id: runner.id } });
        assert.equal(row.state, 'working');
        assert.deepEqual(row.lastSeenAt, at(2));
      } finally { await changeSeat(false); }
    });

  for (const [previous, state] of [['paused'], ['paused', 'paused'], ['disk_full', 'disk_full'],
    ['paused', 'disk_full'], ['disk_full', 'paused'], ['working', 'paused'], ['working', 'disk_full']]) await t.test(
    `an accepted figure preserves a refused sibling’s zero and waits${!state ? '' : state === previous ? ' while repeating ' + state : ' from ' + previous + ' to ' + state}`, async t => {
    const { seat, personal, pool } = await sharedSeat(t, `mixed report ${state}`, false);
    const peer = await makeSeat('other report', 'owner', seat.workspaceId);
    t.after(() => seats.retireSeat({ workspaceId: seat.workspaceId, actorId: 'owner', seatId: peer.id }));
    const { service, at, setMinute, Clock } = timedRunners();
    const { seats: issued } = await fetchFor(service, personal, [], { state: previous, rooms: [{ ...room(seat), room: 0 }] });
    const zero = await savedRoom(seat), events = await history(seat);
    const lost = issued.find(row => row.id === seat.id), kept = issued.find(row => row.id === peer.id);
    await prisma.appToken.update({ where: { id: lost.tokenId }, data: { tokenExpiresAt: at(1440) } });
    setMinute(1);
    const reply = await fetchFor(service, personal, [lost.tokenId, kept.tokenId]);
    assert.ok(reply.seats.find(row => row.id === seat.id).token);
    setMinute(7);
    await fetchFor(service, pool);
    setMinute(8);
    const rooms = [room(seat), room(peer)];
    const mixed = await fetchFor(service, personal, [kept.tokenId], state ? { state, rooms } : { rooms });
    assert.deepEqual(Array.from(mixed.refused), [seat.id]);
    assert.deepEqual(await savedRoom(seat), zero);
    assert.deepEqual(await history(seat), events);
    setMinute(9);
    await service.runnerGoodbye(pool.credential);
    await checkDeadlines(seat, at(0), new Clock());
  });

  await t.test('a mixed pause starts both waits for a personal seat after its last token is revoked', async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, 'revoked personal reading', false);
    cleanupRunner(t, pool);
    const other = await makeSeat('connected sibling', 'owner', seat.workspaceId);
    t.after(() => seats.retireSeat({ ...input, seatId: other.id }));
    const { service, issuer, at, setMinute } = timedRunners();
    const { seats: issued } = await fetchFor(service, personal, [], { state: 'working', rooms: [room(seat)] });
    const held = [issued.find(row => row.id === other.id).tokenId];
    const reading = await savedRoom(seat);
    setMinute(1);
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: issued.find(row => row.id === seat.id).tokenId }), true);
    for (const [minute, state] of [[2, 'paused'], [4, 'disk_full']]) {
      setMinute(minute);
      const reply = await fetchFor(service, personal, held, { state, rooms: [{ ...room(seat), room: 0 }, room(other)] });
      assert.deepEqual(Array.from(reply.refused), [seat.id]);
      assert.deepEqual(await savedRoom(seat), reading);
      await checkDeadlines(seat, at(minute), at(minute));
      setMinute(minute + 1);
      await fetchFor(service, personal, held, { state: 'working' });
      assert.equal((await history(seat)).at(-1).action, 'agent_seat.room_back');
    }
  });

  for (const [previous, state] of [['working'], ['paused', 'working'], [undefined], ['paused'], ['disk_full'],
    ['paused', 'paused'], ['disk_full', 'disk_full']]) await t.test(
    `a company report restores contact after a gap (previous state ${previous})${previous && previous === state ? ' repeated' : previous && previous !== 'working' && !state ? ' without resuming' : ''}`, async t => {
      const { seat, pool, input } = await sharedSeat(t, 'figure after gap', false);
      cleanupRunner(t, pool);
      const { service, at, setMinute } = timedRunners();
      const rooms = [room(seat)];
      await fetchFor(service, pool, [], { state: previous, rooms });
      setMinute(0.25);
      await service.renewRunnerTokens(input);
      setMinute(0.5);
      await fetchFor(service, pool, [], state ? { state, rooms } : { rooms });
      assert.equal((await prisma.agentRunner.findUniqueOrThrow({ where: { id: pool.id } })).state, state ?? previous ?? null);
      await checkDeadlines(seat, at(0.5), at(11));
      setMinute(0.75);
      const [overlap] = (await fetchFor(service, pool, [], { rooms })).seats;
      assert.ok(overlap.token);
      await checkDeadlines(seat, at(0.5), at(11));
    });

  await t.test('the last measured runner to leave sets the waits when both figures went stale', async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, 'two stale peers', false);
    const first = await otherRunner('company', undefined, seat.workspaceId);
    const { service, issuer, at, setMinute, Clock } = timedRunners();
    const poll = async (box, token) => fetchFor(service, box, [token.tokenId]);
    const [owner] = (await fetchFor(service, personal, [], { state: 'paused' })).seats;
    setMinute(1);
    const [earlier] = (await fetchFor(service, first, [], { rooms: [room(seat)] })).seats;
    setMinute(2);
    const [later] = (await fetchFor(service, pool, [], { rooms: [{ ...room(seat), room: 60 }] })).seats;
    const events = await history(seat);
    for (const minute of [8, 16, 24]) {
      setMinute(minute);
      await poll(personal, owner);
      await poll(pool, later);
      if (minute < 24) await poll(first, earlier);
      if (minute === 16) {
        setMinute(18);
        await service.runnerGoodbye(first.credential);
        assert.deepEqual(await history(seat), events);
      }
    }
    setMinute(25);
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: later.tokenId }), true);
    setMinute(28);
    assert.deepEqual(await history(seat), events);
    await service.runnerGoodbye(pool.credential);
    await checkDeadlines(seat, at(25), new Clock());
  });

  for (const action of ['goodbye', 'remove', 'renew', 'revocation', 'expiry', 'expiry during a report']) for (const repeat of [false, true]) for (const silent of [false, true]) await t.test(
    `a stale figure starts both waits at ${action} when it covered an earlier departure (repeated ${repeat}, silent peer ${silent})`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `stale peer ${action} ${repeat} ${silent}`, false);
    const first = await otherRunner('company', undefined, seat.workspaceId);
    const { service, issuer, at, setMinute, Clock } = timedRunners();
    const [owner] = (await fetchFor(service, personal, [], { state: 'paused' })).seats;
    setMinute(1);
    await fetchFor(service, first, [], { state: 'working', rooms: [room(seat)] });
    setMinute(2);
    const report = { rooms: [{ ...room(seat), room: 60 }] };
    const [held] = (await fetchFor(service, pool, [], report)).seats;
    setMinute(3);
    await service.runnerGoodbye(first.credential);
    assert.equal((await savedRoom(seat)).room, 60);
    const events = await history(seat);
    assert.equal(events.at(-1).action, 'agent_seat.room_back');
    if (repeat) {
      setMinute(4);
      await fetchFor(service, pool, [held.tokenId], report);
    }
    for (const minute of [8, 16]) {
      setMinute(minute);
      await fetchFor(service, personal, [owner.tokenId]);
      await fetchFor(service, pool, [held.tokenId]);
    }
    const minute = repeat ? 20 : 18;
    if (silent) {
      const quiet = await otherRunner('company', undefined, seat.workspaceId);
      cleanupRunner(t, quiet);
      setMinute(minute - 1);
      await fetchFor(service, quiet);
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
      await fetchFor(peer, personal, [owner.tokenId], { state: 'paused' });
      cleanupRunner(t, pool);
    } else if (action === 'revocation' || action === 'expiry') {
      if (action === 'revocation') assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: held.tokenId }), true);
      setMinute(minute + 2);
      await service.runnerGoodbye(pool.credential);
    } else if (action === 'goodbye') await service.runnerGoodbye(pool.credential);
    else if (action === 'remove') await service.removeRunner(input);
    else {
      await service.renewRunnerTokens(input);
      cleanupRunner(t, pool);
    }
    assert.deepEqual(await history(seat), [...events, lostRoom(at(minute))]);
    if (silent) {
      await checkDeadlines(seat, null, new Clock());
      setMinute(minute + 4);
      await fetchFor(service, personal, [owner.tokenId]);
      setMinute(minute + 10);
    }
    await checkDeadlines(seat, at(minute), new Clock());
  });

  await require('./runner-renewal-cases.cjs').repeatedReports(t, {
    sharedSeat, runners, room, history, loadTokens, prisma, load, deps, seats, globals, savedRoom, checkDeadlines,
    makeSeat, otherRunner, delayDelivery, tokens, timedRunners,
    cleanupRunner, fetchFor, runnersAt, lostRoom, next, status,
  });

  for (const reason of ['renewal', 'revocation', 'revocation before heartbeat', 'revocation then reconnect', 'renewal then reconnect', 'renewal then deactivation']) await t.test(
    `withdrawing an undelivered token on an ended-only poll keeps both waits at ${reason}`, async t => {
    const seat = await makeSeat(`undelivered after ${reason}`, 'member');
    t.after(() => seats.retireSeat({ workspaceId: 'w', actorId: 'owner', seatId: seat.id }));
    const personal = await runners.startPairing('member');
    await runners.admitRunner({ workspaceId: 'w', actorId: 'member', code: personal.code });
    cleanupRunner(t, personal);
    const pool = await otherRunner('company', undefined, 'w');
    const { service, issuer, at, setMinute, Clock } = timedRunners();
    const input = { workspaceId: 'w', actorId: 'owner', runnerId: pool.id };
    await fetchFor(service, personal, [], { rooms: [{ ...room(seat), room: 0 }] });
    const zero = await savedRoom(seat);
    setMinute(1);
    const held = (await fetchFor(service, pool, [], { state: 'working', rooms: [room(seat)] })).seats.find(row => row.id === seat.id);
    const reconnect = reason.endsWith('reconnect'), renewal = reason.startsWith('renewal');
    const firstLoss = reconnect ? 2 : 1.25;
    setMinute(firstLoss);
    if (renewal) await service.renewRunnerTokens(input);
    else assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: held.tokenId }), true);
    const events = await history(seat);
    if (renewal) assert.deepEqual(events, [lostRoom(at(0)), roomBack(at(1)), lostRoom(at(firstLoss))]);
    else assert.deepEqual(events, [lostRoom(at(0)), roomBack(at(1))]);
    if (reconnect) {
      setMinute(3);
      const { seats: connected } = await fetchFor(service, pool);
      const { tokenId } = connected.find(row => row.id === seat.id);
      setMinute(4.5);
      await fetchFor(service, pool, connected.map(row => row.tokenId));
      const readings = await seats.runnerRooms(prisma, [seat.id], at(4.5));
      assert.equal(seats.bestRoom(readings.get(seat.id), at(4.5)).room.room, 80);
      await checkDeadlines(seat, null, at(4.5));
      setMinute(5);
      assert.equal(await issuer.revokeAgentToken({ ...input, tokenId }), true);
    }
    const deactivate = reason.endsWith('deactivation');
    const active = deactivate ? status => prisma.workspaceMember.updateMany({ where: { userId: seat.userId }, data: { status } }) : status;
    const client = prisma.$extends({ query: { agentRun: { async count({ args, query }) {
      const count = await query(args);
      await active(false);
      return count;
    } } } });
    const racing = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats, '@/lib/agent-tokens': issuer,
      '@/lib/prisma': { prisma: client } }, { ...globals, Date: Clock });
    const minute = reconnect ? 5.25 : reason === 'revocation before heartbeat' ? 2.5 : 1.5;
    setMinute(minute);
    try {
      const reply = await fetchFor(racing, pool, [], completion);
      assert.deepEqual(Array.from(reply.refusedRuns), ['previous']);
      const row = reply.seats.find(row => row.id === seat.id);
      if (deactivate) assert.deepEqual([row.problem, row.tokenId, row.token], ['handoff_unavailable', null, undefined]);
      else assert.equal(row, undefined);
    } finally { await active(true); }
    assert.equal(await prisma.appToken.count({ where: { runnerId: pool.id, userId: seat.userId, revokedAt: at(minute) } }), 1);
    assert.deepEqual(await savedRoom(seat), zero);
    const loss = at(reconnect ? 5 : firstLoss);
    if (!renewal || reconnect) events.push(lostRoom(loss));
    assert.deepEqual(await history(seat), events);
    await checkDeadlines(seat, loss, at(minute));
    setMinute(minute + 0.5);
    await service.runnerGoodbye(pool.credential);
    await checkDeadlines(seat, loss, at(minute + 0.5));
  });

  for (const back of [false, true]) await t.test(
    `the original loss survives an owner leaving after company seat selection${back ? ' and returning before reporting' : ''}`, async t => {
    const seat = await makeSeat('inactive at issuance', 'member');
    t.after(() => seats.retireSeat({ workspaceId: 'w', actorId: 'owner', seatId: seat.id }));
    const personal = await runners.startPairing('member');
    await runners.admitRunner({ workspaceId: 'w', actorId: 'member', code: personal.code });
    cleanupRunner(t, personal);
    const pool = await otherRunner('company', undefined, 'w');
    const { service, issuer, at, setMinute, Clock } = timedRunners();
    const own = await fetchFor(service, personal, [], { rooms: [{ ...room(seat), room: 0 }] });
    setMinute(1);
    const held = (await fetchFor(service, pool, [], { state: 'working', rooms: [room(seat)] })).seats;
    const have = held.map(row => row.tokenId);
    const cached = await savedRoom(seat);
    setMinute(8);
    await fetchFor(service, personal, own.seats.map(row => row.tokenId));
    await fetchFor(service, pool, have);
    setMinute(12);
    assert.equal(await issuer.revokeAgentToken({ workspaceId: 'w', actorId: 'owner', tokenId: held.find(row => row.id === seat.id).tokenId }), true);
    const issue = await prisma.issue.create({ data: { workspaceId: 'w', projectId: 'w', title: 'Completed runs' } });
    t.after(() => prisma.issue.delete({ where: { id: issue.id } }));
    const runs = await Promise.all([seat, next].map(row => prisma.agentRun.create({ data: {
      workspaceId: 'w', issueId: issue.id, seatId: row.id, userId: row.userId, runnerId: pool.id,
      runner: 'test', generation: 'g', state: 'finished', endedAt: at(12),
    } })));
    const ended = runs.map(row => ({ run: row.id, program: 'first' }));
    setMinute(13);
    const racing = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats, '@/lib/agent-tokens': {
      ...issuer, async createAgentToken(input) {
        if (input.name !== seat.name) return issuer.createAgentToken(input);
        await status(false);
        try { return await issuer.createAgentToken(input); } finally { if (back) await status(true); }
      },
    } }, { ...globals, Date: Clock });
    try {
      const reply = await fetchFor(racing, pool, have, { state: 'working', rooms: [room(seat), room(next)], ended });
      assert.deepEqual(Array.from(reply.refused), [seat.id]);
      assert.deepEqual(Array.from(reply.refusedRuns ?? []), [runs[0].id]);
      assert.ok(reply.seats.find(row => row.id === next.id)?.tokenId);
      assert.ok(!reply.seats.some(row => row.id === seat.id));
      assert.deepEqual(await savedRoom(seat), cached);
      assert.deepEqual((await history(seat)).at(-1), lostRoom(at(12)));
      const retry = await fetchFor(racing, pool, have, { ended: ended.map(({ run }) => ({ run, program: 'retry' })) });
      assert.deepEqual(Array.from(retry.refusedRuns ?? []), [runs[0].id]);
      const programs = await Promise.all(runs.map(({ id }) => prisma.agentRun.findUniqueOrThrow({ where: { id } })));
      assert.deepEqual(programs.map(row => row.program), [null, 'first']);
    } finally { await status(true); }
    setMinute(14);
    await service.runnerGoodbye(pool.credential);
    await checkDeadlines(seat, at(12), at(14));
  });

  await t.test('a denied poll cannot count an idle runner as working at revocation', async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, 'idle before revocation', false);
    const { service, issuer, at, setMinute } = timedRunners();
    const [owner] = (await fetchFor(service, personal, [], { state: 'paused', rooms: [{ ...room(seat), room: 0 }] })).seats;
    const [worker] = (await fetchFor(service, pool, [], { state: 'working' })).seats;
    setMinute(11);
    await fetchFor(service, personal, [owner.tokenId], { state: 'paused' });
    const events = await history(seat);
    assert.deepEqual(events.at(-1), lostRoom(at(11)));
    setMinute(12);
    for (const { tokenId } of [owner, worker]) assert.equal(await issuer.revokeAgentToken({ ...input, tokenId }), true);
    setMinute(13);
    assert.equal((await fetchFor(service, pool, [worker.tokenId])).seats[0].problem, 'paused');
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
    const own = await fetchFor(runners, personal, [], paused);
    const initial = await savedRoom(seat);
    assert.equal(initial.room, 0);
    const reply = await fetchFor(runners, pool, [], implicit ? undefined : { state: 'working' });
    const holder = reply.seats.find(row => row.id === seat.id);
    assert.ok(holder.tokenId);
    if (implicit) {
      assert.equal((await savedRoom(seat)).room, 0);
      await fetchFor(runners, personal, own.seats.map(row => row.tokenId), paused);
    }
    const reading = await prisma.agentSeatRoom.findUniqueOrThrow({ where: { seatId_runnerId: { seatId: seat.id, runnerId: personal.id } } });
    const zero = { room: 0, roomAt: reading.at, roomProgram: 'test' };
    assert.equal((await savedRoom(seat)).room, null);
    const event = (await history(seat)).at(-1);
    if (implicit) assert.deepEqual(event, lostRoom(initial.roomAt));
    else assert.equal(event.action, 'agent_seat.room_back');
    if (renewing) {
      assert.equal((await runners.renewRunnerTokens({ ...input, runnerId: personal.id })).revokedTokens, 1);
      assert.equal((await savedRoom(seat)).room, null);
      assert.deepEqual((await history(seat)).at(-1), event);
    }
    const tracksLoss = trial && await hasTrialHistory(seat, pool.id);
    const revokedAt = async () => (await prisma.appToken.findUniqueOrThrow({ where: { id: holder.tokenId } })).revokedAt;
    let now = event.createdAt.getTime() + (poll ? 5 * 60_000 : 0);
    class Clock extends Date { constructor(value = now) { super(value); } }
    const issuer = poll ? loadTokens(Clock) : tokens;
    if (revoked) assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: holder.tokenId }), true);
    const prior = await revokedAt();
    assert.equal(!!prior, revoked);
    now = Math.max(now, prior?.getTime() ?? 0);
    if (revoked) await checkDeadlines(seat, implicit ? initial.roomAt : tracksLoss ? prior : null, new Date(now));
    if (poll) {
      assert.deepEqual(prior, new Date(event.createdAt.getTime() + 5 * 60_000));
      now += 60_000;
      const quiet = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-tokens': issuer, '@/lib/agent-seats': seats }, { ...globals, Date: Clock });
      const [denied] = (await fetchFor(quiet, pool, [holder.tokenId])).seats;
      assert.deepEqual([denied.tokenId, denied.problem], [null, 'paused']);
      assert.deepEqual((await prisma.agentRunner.findUniqueOrThrow({ where: { id: pool.id } })).lastSeenAt, new Date(now));
      assert.deepEqual((await history(seat)).at(-1), event);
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
    const since = implicit ? initial.roomAt : prior ?? change;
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
    cleanupRunner(t, survivor);
    t.after(() => seats.retireSeat({ workspaceId, actorId: 'owner', seatId: seat.id }));
    const pause = () => fetchFor(runners, survivor, [], { state: 'paused', rooms: zero ? [{ ...room(seat), room: 0 }] : [] });
    let overlap;
    if (pausedFirst) {
      await pause();
      overlap = await otherRunner('company', undefined, workspaceId);
      await fetchFor(runners, overlap, [], { state: 'working' });
    }
    const reply = await fetchFor(runners, departing, [], { state: 'working' });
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
    const service = runnersAt(() => change);
    const input = { workspaceId, actorId: 'owner', runnerId: departing.id };
    if (!pausedFirst) {
      assert.equal((await service.renewRunnerTokens(input)).revokedTokens, 0);
      cleanupRunner(t, departing);
    } else if (ownerLeaves) {
      const replacement = await service.startPairing('replacement');
      await service.admitRunner({ workspaceId, actorId: 'owner', code: replacement.code });
      cleanupRunner(t, replacement);
    } else if (zero) await service.runnerGoodbye(departing.credential);
    else await service.removeRunner(input);
    const reading = await prisma.agentSeatRoom.findUnique({ where: { seatId_runnerId: { seatId: seat.id, runnerId: survivor.id } } });
    assert.equal(reading?.room, zero ? 0 : undefined);
    assert.deepEqual(await savedRoom(seat), { room: zero ? 0 : null, roomProgram: zero ? 'test' : null, roomAt: reading?.at ?? null });
    assert.deepEqual(await history(seat), [...events, lostRoom(revokedAt)]);
    await checkDeadlines(seat, revokedAt, change);
  });

  for (const renewing of [false, true]) await t.test(
    `withdrawal clears a separately revoked winner when the owner has no figure (renewing ${renewing})`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `withdrawn winner ${renewing}`, false);
    cleanupRunner(t, pool);
    await fetchFor(runners, personal, [], { state: 'working' });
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
    const service = runnersAt(() => now);
    const report = () => fetchFor(service, pool, [], { state: 'working', rooms: [room(seat)] });
    const renewOwner = async () => {
      now += 8 * 60_000;
      await fetchFor(service, personal, [], { state: 'working' });
      assert.equal((await service.renewRunnerTokens({ ...input, runnerId: personal.id })).revokedTokens, 1);
      assert.deepEqual(await savedRoom(seat), { room: 80, roomAt: new Date(start), roomProgram: 'test' });
      now += 3 * 60_000;
      assert.deepEqual(await seats.noRoomDue(prisma, seat, new Date(now)), new Date(start + 10 * 60_000));
      assert.deepEqual(await history(seat), []);
    };
    const expectedHistory = [];
    if (action === 'failed delivery') {
      await interruptDelivery(pool, report, renewOwner);
      cleanupRunner(t, pool);
    } else {
      await report();
      await renewOwner();
      if (action === 'remove' && await hasTrialHistory(seat, pool.id)) expectedHistory.push(roomBack(new Date(now)));
      if (action === 'goodbye') await service.runnerGoodbye(pool.credential);
      else if (action === 'remove') await service.removeRunner(input);
      else {
        await service.renewRunnerTokens(input);
        cleanupRunner(t, pool);
      }
    }
    assert.deepEqual(await savedRoom(seat), { room: null, roomAt: null, roomProgram: null });
    assert.deepEqual(await history(seat), expectedHistory);
    await checkDeadlines(seat, null, new Date(now));
  });

  for (const renewing of [false, true]) for (const first of ['owner', 'peer']) await t.test(
    `a fresh zero keeps both waits when ${first} reports first${renewing ? ' during owner renewal' : ''}`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `fresh zero ${first} ${renewing}`, false);
    const { service, at, setMinute } = timedRunners();
    const report = { state: 'working', rooms: [{ ...room(seat), room: 0 }] };
    const [own] = (await fetchFor(service, personal, [], report)).seats;
    if (renewing) {
      setMinute(1);
      assert.equal((await service.renewRunnerTokens({ ...input, runnerId: personal.id })).revokedTokens, 1);
    }
    setMinute(renewing ? 2 : 11);
    const [peer] = (await fetchFor(service, pool)).seats;
    const order = [[personal, own], [pool, peer]];
    const minute = renewing ? 3 : 12;
    setMinute(minute);
    for (const [runner, held] of first === 'owner' ? order : order.reverse()) {
      await fetchFor(service, runner, [held.tokenId], report);
      assert.deepEqual(await history(seat), [lostRoom(at(0))]);
      await checkDeadlines(seat, at(0), at(minute));
    }
  });

  for (const state of ['paused', 'disk_full']) for (const interrupted of [false, true]) await t.test(
    `repeating ${state} beside a silent peer preserves both waits through ${interrupted ? 'failed delivery' : 'goodbye'}`, async t => {
    const { seat, personal, pool } = await sharedSeat(t, `silent beside ${state} ${interrupted}`, false);
    const { service, at, setMinute } = timedRunners();
    const rooms = [{ ...room(seat), room: 0 }];
    const [own] = (await fetchFor(service, personal, [], { state, rooms })).seats;
    const repeat = async () => {
      setMinute(2);
      await fetchFor(service, personal, [own.tokenId], interrupted ? { state, rooms } : { state });
      assert.deepEqual(await history(seat), [lostRoom(at(0))]);
      await checkDeadlines(seat, null, at(2));
      setMinute(3);
    };
    setMinute(1);
    if (interrupted) {
      cleanupRunner(t, pool);
      await interruptDelivery(pool, () => fetchFor(service, pool), repeat);
    } else {
      await fetchFor(service, pool);
      await repeat();
      await service.runnerGoodbye(pool.credential);
    }
    assert.deepEqual(await savedRoom(seat), { room: 0, roomAt: at(interrupted ? 2 : 0), roomProgram: 'test' });
    await checkDeadlines(seat, at(0), at(3));
  });

  for (const reverse of [false, true]) await t.test(
    `two quiet company fetches preserve the paused owner's zero and both waits when the ${reverse ? 'second' : 'first'} leaves first`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `two quiet peers ${reverse}`, false);
    await fetchFor(runners, personal, [], { state: 'paused', rooms: [{ ...room(seat), room: 0 }] });
    const zero = await savedRoom(seat), events = await history(seat);
    const since = events.at(-1).createdAt, now = new Date(since.getTime() + 8 * 60_000);
    const service = runnersAt(() => now);
    const peer = await otherRunner('company', undefined, seat.workspaceId);
    for (const box of [pool, peer]) {
      const reply = await fetchFor(service, box, [], box === pool ? undefined : { rooms: [], ended: [] });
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
    cleanupRunner(t, pool);
    const own = { ...input, runnerId: personal.id };
    await fetchFor(runners, personal, [], { state: 'working', rooms: [room(seat)] });
    const reply = await fetchFor(runners, pool, [], { state: 'working' });
    assert.equal((await runners.renewRunnerTokens(own)).revokedTokens, 1);
    const now = new Date(Date.now() + 750);
    const service = runnersAt(() => now);
    await fetchFor(service, pool, reply.seats.map(row => row.tokenId), { state: 'paused', rooms: [{ ...room(seat), room: 0 }] });
    const current = await savedRoom(seat), events = await history(seat);
    assert.equal(events.at(-1).action, 'agent_seat.no_room');
    assert.equal((await service.renewRunnerTokens(own)).revokedTokens, 0);
    assert.deepEqual(await savedRoom(seat), current);
    assert.deepEqual(await history(seat), events);
    await checkDeadlines(seat, events.at(-1).createdAt, now);
  });

  await t.test("a company runner without state can mask the paused owner's first zero before any wait", async t => {
    const { seat, personal, pool } = await sharedSeat(t, 'first zero', false);
    const reply = await fetchFor(runners, pool);
    const holder = reply.seats.find(row => row.id === seat.id);
    await fetchFor(runners, personal, [], { state: 'paused', rooms: [{ ...room(seat), room: 0 }] });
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
    const [owner] = (await fetchFor(service, personal, [], zero)).seats;
    setMinute(1);
    const [worker] = (await fetchFor(service, pool, [], { state: 'working', rooms: [room(seat)] })).seats;
    setMinute(2);
    if (revoked) {
      assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: worker.tokenId }), true);
      cleanupRunner(t, pool);
    } else await service.runnerGoodbye(pool.credential);
    const events = await history(seat);
    await checkDeadlines(seat, revoked ? null : at(2), at(2));
    if (stale) {
      for (const minute of [8, 16]) {
        setMinute(minute);
        await fetchFor(service, personal, [owner.tokenId]);
      }
      assert.deepEqual(await history(seat), events);
      await checkDeadlines(seat, null, at(16));
    }
    const since = at(stale ? 17 : 2);
    if (stale || revoked) events.push(lostRoom(since));
    for (const minute of stale ? [17, 18] : [4, 5]) {
      setMinute(minute);
      await fetchFor(service, personal, [owner.tokenId], signal === 'zero' ? zero : { state: signal });
      assert.deepEqual(await history(seat), events);
      await checkDeadlines(seat, since, at(minute));
    }
  });

  for (const stale of [false, true, 'saved']) for (const state of ['paused', 'disk_full']) await t.test(
    `resuming from ${state} with zero keeps both waits while a silent peer remains${stale === 'saved' ? ' using the saved zero' : stale ? ' after expiry' : ''}`, async t => {
    const { seat, personal, pool } = await sharedSeat(t, 'masked zero ' + state + stale, false);
    const peer = await otherRunner('company', undefined, seat.workspaceId);
    const { service, at, setMinute } = timedRunners();
    const rooms = [{ ...room(seat), room: 0 }];
    const [owner] = (await fetchFor(service, personal, [], { state, rooms })).seats;
    setMinute(1);
    await fetchFor(service, pool, [], { state: 'working', rooms: [room(seat)] });
    if (stale) for (const minute of [8, 16]) {
      setMinute(minute);
      await fetchFor(service, personal, [owner.tokenId], stale === 'saved' && minute === 16 ? { rooms } : {});
      await fetchFor(service, pool);
    }
    setMinute(stale ? 17 : 2);
    await fetchFor(service, peer);
    const loss = stale ? 18 : 5;
    setMinute(loss);
    await service.runnerGoodbye(pool.credential);
    const events = await history(seat);
    assert.deepEqual(events.at(-1), lostRoom(at(loss)));
    await checkDeadlines(seat, null, at(loss));
    setMinute(loss + 1);
    await fetchFor(service, personal, [owner.tokenId], { state: 'working', rooms: stale === 'saved' ? [] : rooms });
    assert.deepEqual(await history(seat), events);
    await checkDeadlines(seat, at(loss), at(loss + 1));
    setMinute(loss + 2);
    await fetchFor(service, personal, [owner.tokenId], { state });
    assert.deepEqual(await history(seat), events);
    setMinute(loss + 3);
    await fetchFor(service, personal, [owner.tokenId], { state });
    assert.deepEqual(await history(seat), events);
    setMinute(loss + 4);
    await service.runnerGoodbye(peer.credential);
    await checkDeadlines(seat, at(loss), at(loss + 4));
  });

  for (const repeat of ['none', 'before', 'during']) for (const action of ['zero', 'zero without state', 'goodbye']) await t.test(
    `a silent company peer's ${action} after trial withdrawal (owner repeats pause ${repeat})`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `silent after trial ${repeat} ${action}`, true);
    const peer = await otherRunner('company', undefined, seat.workspaceId);
    cleanupRunner(t, pool);
    const start = Date.now() + 1000, at = minute => new Date(start + minute * 60_000);
    let now = start;
    class Clock extends Date { constructor(value = now) { super(value); } }
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats, '@/lib/agent-tokens': loadTokens(Clock) }, { ...globals, Date: Clock });
    const [owner] = (await fetchFor(service, personal, [], { state: 'paused' })).seats;
    const pause = () => fetchFor(service, personal, [owner.tokenId], { state: 'paused' });
    now = +at(1);
    await fetchFor(service, pool, [], { state: 'working' });
    now = +at(2);
    await service.renewRunnerTokens(input);
    await checkDeadlines(seat, at(2), at(2));
    const events = await history(seat);
    now = +at(3);
    if (repeat === 'before') await pause();
    now = +at(8);
    const [held] = (await fetchFor(service, peer)).seats;
    now = +at(8.1);
    if (repeat === 'during') await pause();
    await checkDeadlines(seat, null, at(8.2));
    now = +at(8.3);
    if (action === 'goodbye') await service.runnerGoodbye(peer.credential);
    else {
      cleanupRunner(t, peer);
      const rooms = [{ ...room(seat), room: 0 }];
      await fetchFor(service, peer, [held.tokenId], action === 'zero' ? { state: 'working', rooms } : { rooms });
    }
    const since = at(2);
    await checkDeadlines(seat, since, at(8.3));
    now = +at(9);
    await pause();
    assert.deepEqual(await history(seat), events);
    await checkDeadlines(seat, since, at(9));
  });

  for (const trial of [false, true]) for (const figure of [false, true]) await t.test(
    `renewing a tokenless ${trial ? 'trial' : 'company runner'} ${figure ? 'with' : 'without'} a prior figure preserves the wait across a quiet peer poll`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `quiet peer ${trial} ${figure}`, trial);
    await fetchFor(runners, personal, [], { state: 'paused' });
    await fetchFor(runners, pool, [], { state: 'working', rooms: figure ? [room(seat)] : [] });
    await runners.renewRunnerTokens(input);
    const events = await history(seat);
    assert.deepEqual(events.map(row => row.action), ['agent_seat.no_room', 'agent_seat.room_back', 'agent_seat.no_room']);
    const since = events.at(-1).createdAt;
    const now = new Date(since.getTime() + 8 * 60_000);
    await checkDeadlines(seat, since, now);
    const service = runnersAt(() => now);
    const peer = await otherRunner('company', undefined, seat.workspaceId);
    const quiet = await fetchFor(service, peer);
    assert.ok(quiet.seats.find(row => row.id === seat.id)?.tokenId);
    assert.equal((await service.renewRunnerTokens(input)).revokedTokens, 0);
    assert.deepEqual(await history(seat), events);
    await service.runnerGoodbye(peer.credential);
    assert.deepEqual(await history(seat), events);
    await checkDeadlines(seat, since, now);
    const current = await otherRunner('company', undefined, seat.workspaceId);
    cleanupRunner(t, current);
    await fetchFor(service, current, [], { rooms: [room(seat)] });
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
    await fetchFor(service, personal, [], { state: 'working', rooms: [{ ...room(seat), room: 0 }] });
    const zero = await savedRoom(seat);
    assert.equal(zero.room, 0);
    setMinute(1);
    const { seats: [holder] } = await fetchFor(service, pool, [], { state: 'working', rooms: [room(seat)] });
    assert.equal((await savedRoom(seat)).room, 80);
    assert.equal((await history(seat)).at(-1).action, 'agent_seat.room_back');
    setMinute(5);
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: holder.tokenId }), true);
    setMinute(7);
    assert.equal((await service.runnerGoodbye(pool.credential)).revokedTokens, 0);
    assert.deepEqual(await savedRoom(seat), zero);
    assert.deepEqual((await history(seat)).at(-1), lostRoom(at(5)));
    await checkDeadlines(seat, at(5), at(7));
  });

  for (const renew of [true, false]) await t.test(`a trial recovered after a post-report ${renew ? 'renewal' : 'revocation'} loses room at the next revocation`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, 'post-report recovery ' + renew, true);
    await fetchFor(runners, personal, [], { rooms: [{ ...room(seat), room: 0 }] });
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

  await t.test('a trial keeps room when its predecessor retires before the renewal timestamp', async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, 'trial clock skew', true);
    cleanupRunner(t, pool);
    const { service, issuer, at, setMinute } = timedRunners();
    const zero = { rooms: [{ ...room(seat), room: 0 }] }, report = { rooms: [room(seat)] };
    const [owner] = (await fetchFor(service, personal, [], zero)).seats;
    setMinute(0.5);
    const [first] = (await fetchFor(service, pool, [], report)).seats;
    setMinute(1);
    await fetchFor(service, pool, [first.tokenId], report);
    setMinute(60.5 / 60);
    const [renewal] = (await fetchFor(service, pool)).seats;
    setMinute(60.4 / 60);
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: first.tokenId }), true);
    setMinute(3);
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: renewal.tokenId }), true);
    setMinute(4);
    await fetchFor(service, personal, [owner.tokenId], zero);
    await checkDeadlines(seat, at(3), at(4));
  });

  for (const [trial, gap, report] of [
    [true, false], [true, true], [true, true, 'refused'], [false, false], [false, true], [false, false, 'held'],
  ]) await t.test(
    `a ${trial ? 'trial' : 'company runner'} counts successive renewals only while connected (gap ${gap})${report ? ` after a ${report} report` : ''}`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, t.name, trial);
    const { service, issuer, at, setMinute } = timedRunners();
    const { seats: [owner] } = await fetchFor(service, personal, [], { rooms: [{ ...room(seat), room: 0 }] });
    setMinute(1);
    let [held] = (await fetchFor(service, pool, [], { rooms: [room(seat)] })).seats;
    if (gap) {
      setMinute(1.1);
      assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: held.tokenId }), true);
    }
    for (const minute of [1.2, 1.6]) {
      setMinute(minute);
      const [next] = (await fetchFor(service, pool)).seats;
      assert.ok(next.token && next.tokenId !== held.tokenId);
      setMinute(minute + 0.1);
      if (report === 'held') await fetchFor(service, pool, [next.tokenId], { rooms: [room(seat)] });
      if (!gap || minute === 1.6) assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: held.tokenId }), true);
      held = next;
    }
    setMinute(5);
    assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: held.tokenId }), true);
    if (report === 'refused') {
      setMinute(5.5);
      assert.equal(await issuer.revokeAgentToken({ ...input, tokenId: owner.tokenId }), true);
      setMinute(6);
      const reply = await fetchFor(service, pool, [], { state: 'paused' });
      assert.equal(reply.seats[0].problem, 'paused');
    }
    setMinute(7);
    if (report === 'held') {
      cleanupRunner(t, pool);
      await interruptDelivery(pool, () => fetchFor(service, pool));
    } else await service.runnerGoodbye(pool.credential);
    await checkDeadlines(seat, at(gap ? 1.1 : 5), at(7));
  });

  for (const [trial, action] of [[true, 'renewal'], [false, 'renewal'], [false, 'revocation']]) await t.test(
    `a ${trial ? 'trial' : 'company runner'} reporting working after ${action} loses capacity at revocation, even with a later mint`, async t => {
    const { seat, personal, pool, input } = await sharedSeat(t, `renewed contact ${trial} ${action}`, trial);
    const { service, issuer, at, setMinute, Clock } = timedRunners();
    await fetchFor(service, personal, [], { state: 'paused', rooms: [{ ...room(seat), room: 0 }] });
    setMinute(1);
    const { seats: [original] } = await fetchFor(service, pool, [], { state: 'working', rooms: [room(seat)] });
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
    const { seats: [active] } = await fetchFor(later, pool, [], { state: 'working' });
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
    cleanupRunner(t, pool);
    cleanupRunner(t, personal);
    const { service: peer, issuer, Clock, at, setMinute } = timedRunners();
    const own = await fetchFor(peer, personal, [], { state: 'working' });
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
        pause = fetchFor(peer, personal, [own.seats[0].tokenId], { state: 'paused' });
        if (unlocked.length) await pause;
        return query(args);
      } },
    } });
    const service = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats, '@/lib/agent-tokens': issuer,
      '@/lib/prisma': { prisma: client } }, { ...globals, Date: Clock });
    setMinute(1);
    await assert.rejects(fetchFor(service, pool), error => error === interrupted);
    await pause;
    assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId: pool.id }, select: { isRevoked: true, revokedAt: true } }),
      [{ isRevoked: true, revokedAt: at(1) }]);
    assert.deepEqual(await history(), [...events, lostRoom(at(2))]);
    await checkDeadlines(away, at(2), at(3));
  });

  await t.test('without figures a quiet renewal keeps the wait and a revoked working trial reopens it on goodbye', async t => {
    const seat = await makeSeat('state only', 'owner', 'other');
    const personal = await otherRunner('person'), pool = await otherRunner('company', { seatId: seat.id });
    cleanupRunner(t, personal);
    await fetchFor(runners, personal, [], { state: 'paused' });
    const due = await seats.noRoomDue(prisma, seat);
    assert.ok(due);
    await fetchFor(runners, pool);
    await runners.renewRunnerTokens({ workspaceId: 'other', actorId: 'owner', runnerId: pool.id });
    assert.deepEqual(await seats.noRoomDue(prisma, seat), due);
    const { seats: [holder] } = await fetchFor(runners, pool, [], { state: 'working' });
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
    const peer = runnersAt(() => now);
    const rooms = room => selected.map(seat => ({ seat: seat.id, room, program: 'test' }));
    const cached = () => prisma.agentSeat.findMany({ where: { id: { in: selected.map(seat => seat.id) } }, orderBy: { id: 'asc' },
      select: { id: true, room: true, roomProgram: true, roomAt: true, rooms: { where: { runnerId: id }, select: { room: true, at: true } } } });
    const events = action => prisma.appAuditLog.count({ where: { actorId: { in: selected.map(seat => seat.userId) }, action } });
    const first = await fetchFor(peer, company, [], { state: 'working', rooms: rooms(0) });
    const held = first.seats.map(seat => seat.tokenId);
    const zero = await cached();
    assert.deepEqual(zero.map(row => row.room), [0, 0, 0]);
    assert.equal(await events('agent_seat.no_room'), 3);
    for (const report of [undefined, { rooms: [], ended: [] }]) {
      now += 8 * 60_000;
      const result = await fetchFor(peer, company, held, report);
      assert.equal(result.seats.length, held.length);
      assert.ok(result.seats.every(row => held.includes(row.tokenId) && row.token === undefined));
      assert.equal((await prisma.agentRunner.findUniqueOrThrow({ where: { id } })).lastSeenAt.getTime(), now);
      assert.deepEqual(await cached(), zero);
      assert.equal(await events('agent_seat.no_room'), 3);
      assert.equal(await events('agent_seat.room_back'), 0);
    }
    await fetchFor(peer, company, held, { rooms: rooms(70) });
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
      await assert.rejects(fetchFor(runners, old, have), { code: 'runner_refused', status: 401 });
    }
    await assert.rejects(fetchFor(runners, old, [], { rooms: [room(replacement)] }), { code: 'runner_refused' });
    assert.equal(await prisma.appToken.count({ where: { runnerId: old.id, isRevoked: false } }), 0);
    assert.equal(await prisma.agentSeatRoom.count({ where: { runnerId: old.id } }), 0);
    assert.ok(!(await runners.listRunners('w', 'owner')).company.some(row => row.id === old.id));
    const fresh = await fetchTrial(replacement);
    const held = await fetchFor(runners, fresh, [fresh.tokenId]);
    assert.deepEqual(Array.from(held.seats, seat => [seat.id, seat.ownerId]), [[replacement.id, 'owner']]);
  });

  await t.test('retiring or deleting the selected seat cannot expose other seats', async () => {
    const other = await runners.startPairing('retire');
    await connect({ ...body, code: other.code });
    await prisma.agentSeat.update({ where: { id: chosen.id }, data: { retiredAt: new Date() } });
    assert.equal((await fetchFor(runners, other)).seats.length, 0);
    await prisma.agentSeat.delete({ where: { id: chosen.id } });
    assert.equal((await fetchFor(runners, other)).seats.length, 0);
  });
});

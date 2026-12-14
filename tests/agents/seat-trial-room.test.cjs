const { test } = require('node:test');
const assert = require('node:assert/strict');
const { renderToStaticMarkup } = require('react-dom/server');
const { load } = require('../security/helpers.cjs');
const { seatsDatabase } = require('./seats-db.cjs');

test('a company trial contributes only the capacity it can use', async t => {
  const db = await seatsDatabase(async prisma => {
    await prisma.user.createMany({ data: ['owner', 'a', 'b'].map(id => ({ id, name: id })) });
    await prisma.workspace.create({ data: { id: 'w', name: 'w', slug: 'w', ownerId: 'owner' } });
  });
  t.after(db.stop);
  const { prisma } = db;
  const scopes = ['issues:read', 'issues:write', 'user:read'];
  await prisma.app.create({ data: { id: 'agent', name: 'agent', slug: 'collab-agent', publisherId: 'system', status: 'PUBLISHED',
    visibility: 'PRIVATE', isSystemApp: true, scopes: { create: scopes.map(scope => ({ scope })) } } });
  const database = { prisma }, crypto = require('node:crypto');
  const handoffs = load('src/lib/agent-handoffs.ts', { 'node:crypto': crypto, 'node:buffer': require('node:buffer'), zod: require('zod'),
    '@/lib/prisma': database, '@/lib/issue-finder': load('src/lib/issue-finder.ts', { '@/lib/prisma': database }),
    '@/lib/oauth-scopes': load('src/lib/oauth-scopes.ts') }, { Date });
  const tokens = load('src/lib/agent-tokens.ts', { crypto, '@/lib/prisma': database,
    '@/lib/apps/crypto': { encryptToken: async value => Buffer.from(value) } }, { Date, Buffer });
  const deps = { '@/lib/prisma': database, '@/lib/agent-handoffs': handoffs, '@/lib/agent-tokens': tokens,
    '@/lib/issue-assignee': load('src/lib/issue-assignee.ts', { './agent-handoffs': handoffs }) };
  const seats = load('src/lib/agent-seats.ts', deps, { Date });
  const runnerModule = (clock = Date) => load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats }, { Date: clock });
  const runners = runnerModule();
  const runnersAt = at => runnerModule(class extends Date {
    constructor(...args) { super(...(args.length ? args : [at.getTime()])); }
  });
  const now = new Date(Date.now() - 2 * 60_000);
  const createdAt = new Date(now.getTime() - 86_400_000);
  await prisma.agentSeat.createMany({ data: ['a', 'b'].map(id => ({
    id, name: id, workspaceId: 'w', userId: id, ownerId: 'owner', role: 'developer', byRunner: true, createdAt,
  })) });
  const admit = (id, extra = {}) => prisma.agentRunner.create({ data: {
    id, name: id, workspaceId: 'w', credentialHash: crypto.createHash('sha256').update(id).digest('hex'), state: 'working', lastSeenAt: now, createdAt, admittedAt: createdAt, kind: 'company', ...extra,
  } });
  const token = (runnerId, userId, accessToken) => prisma.appToken.create({ data: {
    runnerId, workspaceId: 'w', userId, accessToken, scopes: [], createdAt: now, tokenExpiresAt: new Date(now.getTime() + 3_600_000),
  } });
  const report = async (runnerId, seatId, room) => {
    await token(runnerId, seatId, 'example-' + runnerId + seatId);
    await prisma.agentSeatRoom.create({ data: { runnerId, seatId, room, at: now, program: 'test' } });
  };
  const capacity = async (seatId, asOf = new Date()) => seats.bestRoom((await seats.runnerRooms(prisma, [seatId], asOf)).get(seatId), asOf);
  const due = async (id, wait) => seats.noRoomDue(prisma, await prisma.agentSeat.findUniqueOrThrow({ where: { id } }), new Date(), wait);
  const holders = async id => Array.from((await runners.seatRunners(prisma, [id])).get(id),
    row => [row.runnerId, row.tokenState, row.room.kind]);
  const unavailableTrial = { kind: 'no_room', reason: 'the trial cannot start work on this seat' };
  await admit('trial', { trialSeatId: 'a' });
  await report('trial', 'a', 80);

  await t.test('a trial only supplies room for its selected seat', async () => {
    assert.equal((await capacity('a')).figure.room, 80);
    assert.deepEqual(await holders('a'), [['trial', 'held', 'room']]);
    assert.equal(await due('a'), null);
    assert.equal((await capacity('b')).room.reason, 'no runner is connected');
    // Even a leftover reading with an unexpired token cannot qualify a different seat.
    await report('trial', 'b', 95);
    assert.deepEqual({ ...(await capacity('b')).room }, unavailableTrial);
    assert.deepEqual(await holders('b'), [['trial', 'held', 'no_room']]);
  });

  await t.test('first use takes trial room out of the seat calculation', async () => {
    await prisma.agentRunner.update({ where: { id: 'trial' }, data: { trialUsedAt: now } });
    assert.deepEqual({ ...(await capacity('a')).room }, unavailableTrial);
    assert.deepEqual(await holders('a'), [['trial', 'held', 'no_room']]);
    assert.equal(await prisma.appToken.count({ where: { runnerId: 'trial', isRevoked: false } }), 2);
  });

  await t.test('checkout bounds the selected seat while unrelated removal deadlines stay unchanged', async () => {
    assert.deepEqual(await due('a'), new Date(now.getTime() + 10 * 60_000));
    assert.deepEqual(await due('a', seats.STARTED_MOVE_MS), new Date(now.getTime() + 30 * 60_000));
    await admit('removed', { trialSeatId: 'a', removedAt: now });
    await prisma.agentSeatRoom.create({ data: { runnerId: 'removed', seatId: 'b', room: 90, at: createdAt } });
    assert.deepEqual(await due('b'), new Date(now.getTime() + 10 * 60_000));
    // Only A's deadline moved to checkout. A stale report for B retains its old removal deadline.
    const removedAt = new Date(now.getTime() + 60_000);
    await admit('removed-other-spent', { trialSeatId: 'a', trialUsedAt: now, removedAt });
    await prisma.agentSeatRoom.create({ data: { runnerId: 'removed-other-spent', seatId: 'b', room: 90, at: createdAt } });
    assert.deepEqual(await due('b'), new Date(removedAt.getTime() + 10 * 60_000));
    assert.deepEqual(await due('b', seats.STARTED_MOVE_MS), new Date(removedAt.getTime() + 30 * 60_000));
    await admit('never-polled-b', { trialSeatId: 'b', lastSeenAt: null, admittedAt: new Date() });
    assert.deepEqual(await due('b'), new Date(removedAt.getTime() + 10 * 60_000));
    assert.deepEqual(await due('b', seats.STARTED_MOVE_MS), new Date(removedAt.getTime() + 30 * 60_000));
    assert.deepEqual(await due('a'), new Date(now.getTime() + 10 * 60_000));
  });

  const checkWaits = async (seat, since, asOf = new Date()) => {
    for (const minutes of [10, 30]) {
      const deadline = await seats.noRoomDue(prisma, seat, asOf, minutes * 60_000);
      assert.deepEqual(deadline, since && new Date(since.getTime() + minutes * 60_000));
    }
  };
  const timingSeat = async id => {
    await prisma.workspace.create({ data: { id, name: id, slug: id, ownerId: 'owner' } });
    return (await seats.createSeat({ workspaceId: id, projectId: null, actorId: 'owner', ownerId: 'owner',
      name: id, role: 'developer', byRunner: true, expiresInDays: 30 })).seat;
  };
  await t.test('losing the last trial starts a fresh no-room interval', async () => {
    for (const state of ['paused', 'disk_full']) {
      const seat = await timingSeat('last-trial-' + state), { workspaceId } = seat;
      const trial = workspaceId + '-trial', peer = workspaceId + '-peer';
      await admit(trial, { workspaceId, trialSeatId: seat.id });
      await admit(peer, { workspaceId });
      const start = Date.now() + 60_000, at = minute => new Date(start + minute * 60_000);
      const reading = room => ({ state: 'working', rooms: [{ seat: seat.id, room, program: 'test' }] });
      await runnersAt(at(0)).fetchSeats(trial, [], reading(80));
      const { seats: [held] } = await runnersAt(at(1)).fetchSeats(peer, [], { state });
      assert.equal((await capacity(seat.id, at(1))).figure.room, 80);
      await checkWaits(seat, null, at(1));

      await prisma.agentRunner.update({ where: { id: trial }, data: { trialUsedAt: at(2) } });
      assert.equal((await capacity(seat.id, at(2))).room.kind, 'no_room');
      await checkWaits(seat, at(2), at(2));
      await runnersAt(at(3)).fetchSeats(peer, [held.tokenId], { state });
      await checkWaits(seat, at(2), at(3));
      await runnersAt(at(4)).fetchSeats(peer, [held.tokenId], reading(70));
      assert.equal((await capacity(seat.id, at(4))).figure.room, 70);
      await checkWaits(seat, null, at(4));
    }
  });

  const switchSeat = async (seat, runner, state, since, at = new Date()) => {
    const { workspaceId } = seat;
    const other = (await seats.createSeat({ workspaceId, projectId: null, actorId: 'owner', ownerId: 'owner',
      name: runner + '-other', role: 'developer', byRunner: true, expiresInDays: 30 })).seat;
    const project = await prisma.project.create({ data: { name: 'old', slug: 'old', workspaceId, issuePrefix: 'OLD', isArchived: true } });
    await prisma.agentSeat.update({ where: { id: seat.id }, data: { projectId: project.id } });
    const polled = await runnersAt(at).fetchSeats(runner, [], { state, rooms: [{ seat: other.id, room: 0, program: 'test' }] });
    assert.deepEqual(Array.from(polled.seats, row => row.id), [other.id]);
    assert.equal((await capacity(seat.id, at)).room.kind, 'no_room');
    await checkWaits(seat, since, at);
    const later = new Date(at.getTime() + 2 * 60_000);
    const next = await runnersAt(later).fetchSeats(runner, [polled.seats[0].tokenId], { state });
    assert.deepEqual(Array.from(next.seats, row => row.id), [other.id]);
    assert.deepEqual((await prisma.agentRunner.findUniqueOrThrow({ where: { id: runner } })).lastSeenAt, later);
    await checkWaits(seat, since, later);
  };

  for (const own of [0, 35]) {
    await t.test(`the batched reading keeps the owner's ${own}% after both holders leave`, async () => {
      const seat = await timingSeat('no-holders-' + own), { workspaceId } = seat;
      const person = workspaceId + '-person', trial = workspaceId + '-trial';
      await admit(person, { workspaceId, kind: 'person', ownerId: 'owner' });
      await admit(trial, { workspaceId, trialSeatId: seat.id });
      const send = async (runner, room) => (await runners.fetchSeats(runner, [], {
        state: 'working', rooms: [{ seat: seat.id, room, program: runner }],
      })).seats[0].tokenId;
      const ownerToken = await send(person, own), trialToken = await send(trial, 80);
      assert.equal((await capacity(seat.id)).figure.id, trial);
      const checkout = new Date();
      await prisma.agentRunner.update({ where: { id: trial }, data: { trialUsedAt: checkout } });
      for (const tokenId of [ownerToken, trialToken]) {
        assert.equal(await tokens.revokeAgentToken({ workspaceId, actorId: 'owner', tokenId }), true);
      }
      assert.deepEqual(await holders(seat.id), []);
      const stored = await prisma.agentSeat.findUniqueOrThrow({ where: { id: seat.id } });
      assert.equal(stored.room, 80);
      const at = new Date(), rows = (await seats.runnerRooms(prisma, [seat.id, 'b'], at)).get(seat.id);
      const reading = seats.seatRoom(stored, rows, at);
      const { figure } = seats.bestRoom(rows, at);
      assert.deepEqual([figure.id, figure.room, figure.roomProgram], [person, own, person]);
      if (own === 0) assert.equal(reading.kind, 'no_room');
      else assert.deepEqual([reading.kind, reading.room, reading.runner.id], ['room', own, person]);
      await checkWaits(seat, own === 0 ? checkout : null);
    });
  }

  for (const recovered of [false, true]) {
    await t.test(`an unfetched trial preserves disconnection after ${recovered ? 'recovery' : 'pause'}`, async () => {
      const seat = await timingSeat('pending-' + recovered), { workspaceId } = seat;
      const person = workspaceId + '-person';
      await admit(person, { workspaceId, kind: 'person', ownerId: 'owner' });
      const first = await runners.fetchSeats(person, [], { state: 'paused' });
      if (recovered) await runners.fetchSeats(person, [first.seats[0].tokenId], { state: 'working' });
      const disconnected = new Date(Date.now() + 5 * 60_000);
      await runnersAt(disconnected).runnerGoodbye(person);
      await checkWaits(seat, disconnected, disconnected);
      const admittedAt = new Date(disconnected.getTime() + 60_000);
      await admit(workspaceId + '-trial', { workspaceId, trialSeatId: seat.id, admittedAt, lastSeenAt: null });
      await checkWaits(seat, disconnected, admittedAt);
    });
  }

  await t.test('an ended trial holding without a checkout or a figure dates both waits', async () => {
    const seat = await timingSeat('held-only'), { workspaceId } = seat;
    const runner = 'held-only-trial';
    await admit(runner, { workspaceId, trialSeatId: seat.id, lastSeenAt: null });
    const { seats: [held] } = await runners.fetchSeats(runner, [], { state: 'working' });
    assert.ok(held.tokenId);
    await checkWaits(seat, null);
    await runners.runnerGoodbye(runner);
    const { removedAt } = await prisma.agentRunner.findUniqueOrThrow({ where: { id: runner } });
    await checkWaits(seat, removedAt);
  });

  for (const peer of ['none', 'paused', 'disk_full', 'offline']) {
    await t.test(`goodbye from a working trial without a figure starts both waits with peer ${peer}`, async () => {
      const seat = await timingSeat('no-figure-' + peer);
      const { workspaceId } = seat;
      const trial = { workspaceId, trialSeatId: seat.id };
      const spent = 'spent-' + peer, unused = 'unused-' + peer, never = 'never-' + peer;
      if (peer !== 'none') {
        const personal = 'peer-' + peer;
        await admit(personal, { workspaceId, kind: 'person', ownerId: 'owner',
          lastSeenAt: peer === 'offline' ? createdAt : now });
        if (peer !== 'offline') await runners.fetchSeats(personal, [], { state: peer });
      }
      await admit(spent, trial);
      await runners.fetchSeats(spent, [], { rooms: [{ seat: seat.id, room: 80, program: 'test' }] });
      const spentAt = new Date();
      await prisma.agentRunner.update({ where: { id: spent }, data: { trialUsedAt: spentAt } });
      await runners.runnerGoodbye(spent);
      await checkWaits(seat, spentAt);
      await admit(unused, trial);
      const fetched = await runners.fetchSeats(unused, [], { state: 'working' });
      assert.ok(fetched.seats[0].tokenId);
      assert.equal((await capacity(seat.id)).room.live, true);
      await checkWaits(seat, null);
      assert.equal(await prisma.agentSeatRoom.count({ where: { seatId: seat.id, runnerId: unused } }), 0);
      await runners.runnerGoodbye(unused);
      const { removedAt } = await prisma.agentRunner.findUniqueOrThrow({ where: { id: unused } });
      await checkWaits(seat, removedAt);
      await admit(never, trial);
      await runners.runnerGoodbye(never);
      await checkWaits(seat, removedAt);
    });
  }

  await t.test('a working peer polling through checkout dates silence from its last contact', async () => {
    const workspaceId = 'polls', id = 'poll-seat';
    await prisma.workspace.create({ data: { id: workspaceId, name: workspaceId, slug: workspaceId, ownerId: 'owner' } });
    await prisma.user.create({ data: { id, name: id } });
    const seat = await prisma.agentSeat.create({ data: { id, userId: id, name: id, workspaceId, byRunner: true, role: 'developer', ownerId: 'owner', createdAt } });
    const reported = new Date(now.getTime() - 3 * 60_000), checkout = new Date(now.getTime() - 2 * 60_000);
    for (const [runnerId, extra, room] of [
      ['poll-trial', { trialSeatId: id }, 80], ['poll-worker', {}, 50], ['poll-paused', { state: 'paused' }, null],
    ]) {
      await admit(runnerId, { workspaceId, lastSeenAt: reported, ...extra });
      await prisma.appToken.create({ data: { id: runnerId, accessToken: runnerId, userId: id, workspaceId, runnerId,
        scopes: [], createdAt: reported, tokenExpiresAt: new Date(now.getTime() + 30 * 86_400_000) } });
      if (room !== null) await prisma.agentSeatRoom.create({ data: { runnerId, seatId: id, room, at: reported } });
    }
    await prisma.agentRunner.update({ where: { id: 'poll-trial' }, data: { trialUsedAt: checkout } });
    assert.equal((await capacity(id)).figure.room, 50);
    await checkWaits(seat, null);
    await runners.fetchSeats('poll-worker', ['poll-worker']);
    const { lastSeenAt } = await prisma.agentRunner.findUniqueOrThrow({ where: { id: 'poll-worker' } });
    assert.ok(lastSeenAt > checkout);
    await runners.fetchSeats('poll-paused', ['poll-paused']);
    const paused = await prisma.agentRunner.findUniqueOrThrow({ where: { id: 'poll-paused' } });
    assert.ok(paused.lastSeenAt > lastSeenAt);
    const offline = new Date(lastSeenAt.getTime() + seats.IDLE_MS);
    await checkWaits(seat, null, new Date(offline.getTime() - 1));
    await checkWaits(seat, lastSeenAt, offline);
    const revokedAt = new Date(offline.getTime() + 5 * 60_000);
    await prisma.appToken.update({ where: { id: 'poll-worker' }, data: { isRevoked: true, revokedAt } });
    await checkWaits(seat, lastSeenAt, revokedAt);
  });

  for (const loss of ['revocation', 'revocation without a figure', 'expiry', 'pause']) {
    await t.test(`after recovery both waits start at the first loss through ${loss}`, async () => {
      const seat = await timingSeat(loss);
      const trial = loss + '-trial', worker = loss + '-worker';
      const { workspaceId } = seat;
      await admit(trial, { workspaceId, trialSeatId: seat.id });
      await runners.fetchSeats(trial, [], { rooms: [{ seat: seat.id, room: 80, program: 'test' }] });
      const checkout = new Date();
      await prisma.agentRunner.update({ where: { id: trial }, data: { trialUsedAt: checkout } });
      await checkWaits(seat, checkout);
      await admit(worker, { workspaceId });
      const stateOnly = loss === 'revocation without a figure';
      const first = await runners.fetchSeats(worker, [], stateOnly ? { state: 'working' } : { rooms: [{ seat: seat.id, room: 50, program: 'test' }] });
      if (stateOnly) assert.equal((await capacity(seat.id)).room.live, true);
      const second = await runners.fetchSeats(worker, []);
      if (loss !== 'expiry') await runners.runnerGoodbye(trial);
      const revoke = tokenId => tokens.revokeAgentToken({ workspaceId, actorId: 'owner', tokenId });
      assert.equal(await revoke(first.seats[0].tokenId), true);
      await checkWaits(seat, null);
      const id = second.seats[0].tokenId;
      let paused;
      if (loss === 'pause') {
        await runners.fetchSeats(worker, [id], { state: 'paused' });
        paused = await prisma.appAuditLog.findFirstOrThrow({ where: { actorId: seat.userId, action: 'agent_seat.no_room' },
          orderBy: { createdAt: 'desc' } });
        await checkWaits(seat, paused.createdAt);
      }
      if (loss !== 'expiry') assert.equal(await revoke(id), true);
      else await prisma.appToken.update({ where: { id }, data: { tokenExpiresAt: new Date() } });
      const held = await prisma.appToken.findUniqueOrThrow({ where: { id } });
      const since = paused?.createdAt ?? held.revokedAt ?? held.tokenExpiresAt;
      assert.ok(since > checkout);
      await checkWaits(seat, since);
      if (loss === 'expiry') {
        assert.equal(await revoke(id), true);
        await runners.runnerGoodbye(trial);
      } else {
        await switchSeat(seat, worker, loss === 'pause' ? 'working' : 'paused', since);
      }
      await checkWaits(seat, since);
    });
  }

  for (const state of ['paused', 'disk_full']) {
    for (const after of ['checkout', 'recovery']) {
      await t.test(`after ${after} a live peer going ${state} starts both waits despite an offline figure`, async () => {
        const seat = await timingSeat(after + '-' + state), { workspaceId } = seat;
        const trial = workspaceId + '-trial', worker = workspaceId + '-worker', offline = workspaceId + '-offline';
        await admit(offline, { workspaceId });
        await runners.fetchSeats(offline, [], { rooms: [{ seat: seat.id, room: 65, program: 'test' }] });
        await prisma.agentRunner.update({ where: { id: offline }, data: { lastSeenAt: createdAt } });
        await admit(trial, { workspaceId, trialSeatId: seat.id });
        await runners.fetchSeats(trial, [], { rooms: [{ seat: seat.id, room: 80, program: 'test' }] });
        await admit(worker, { workspaceId });
        const connect = async () => (await runners.fetchSeats(worker, [], { state: 'working' })).seats[0].tokenId;
        let held;
        if (after === 'checkout') held = await connect();
        const checkout = new Date();
        await prisma.agentRunner.update({ where: { id: trial }, data: { trialUsedAt: checkout } });
        if (after === 'recovery') {
          await checkWaits(seat, checkout);
          held = await connect();
        }
        assert.equal((await capacity(seat.id)).room.live, true);
        await checkWaits(seat, null);
        const stopped = new Date(checkout.getTime() + 5 * 60_000);
        await runnersAt(stopped).fetchSeats(worker, [held], { state });
        assert.equal((await capacity(seat.id, stopped)).room.kind, 'no_room');
        await checkWaits(seat, stopped, stopped);
        const repeat = new Date(stopped.getTime() + 60_000);
        await runnersAt(repeat).fetchSeats(worker, [held], { state, rooms: [{ seat: seat.id, room: 25, program: 'test' }] });
        await checkWaits(seat, stopped, repeat);
      });
    }

    await t.test(`checkout and removal preserve both waits with a ${state} runner`, async () => {
      const seat = await timingSeat(state);
      const trial = state + '-trial', personal = state + '-personal';
      await admit(trial, { workspaceId: seat.workspaceId, trialSeatId: seat.id });
      await runners.fetchSeats(trial, [], { state: 'working', rooms: [{ seat: seat.id, room: 80, program: 'test' }] });
      await admit(personal, { workspaceId: seat.workspaceId, kind: 'person', ownerId: 'owner' });
      const held = (await runners.fetchSeats(personal, [], { state })).seats.map(row => row.tokenId);
      assert.equal((await capacity(seat.id)).figure.room, 80);
      const spentAt = new Date();
      await prisma.agentRunner.update({ where: { id: trial }, data: { trialUsedAt: spentAt } });
      await checkWaits(seat, spentAt);
      if (state === 'paused') await runners.fetchSeats(personal, held, { state });
      await runners.runnerGoodbye(trial);
      await checkWaits(seat, spentAt);
      await runners.fetchSeats(personal, held, { state });
      await checkWaits(seat, spentAt);
    });
  }

  await t.test('silence after a recovery poll starts a new wait from that poll', async () => {
    const seat = await timingSeat('recovery');
    const { workspaceId } = seat;
    await admit('recover-trial', { workspaceId, trialSeatId: seat.id });
    await runners.fetchSeats('recover-trial', [], { rooms: [{ seat: seat.id, room: 80, program: 'test' }] });
    await admit('still-paused', { workspaceId, kind: 'person', ownerId: 'owner' });
    await runners.fetchSeats('still-paused', [], { state: 'paused' });
    const spentAt = new Date();
    await prisma.agentRunner.update({ where: { id: 'recover-trial' }, data: { trialUsedAt: spentAt } });
    await checkWaits(seat, spentAt);
    assert.equal(await prisma.appAuditLog.count({ where: { actorId: seat.userId, action: 'agent_seat.no_room' } }), 0);
    await admit('working-again', { workspaceId });
    await runners.fetchSeats('working-again', [], { state: 'working', rooms: [{ seat: seat.id, room: 50, program: 'test' }] });
    await checkWaits(seat, null);
    const { lastSeenAt } = await prisma.agentRunner.findUniqueOrThrow({ where: { id: 'working-again' } });
    const offline = new Date(lastSeenAt.getTime() + seats.IDLE_MS);
    await checkWaits(seat, null, new Date(offline.getTime() - 1));
    assert.equal((await capacity(seat.id, offline)).room.kind, 'no_room');
    await checkWaits(seat, lastSeenAt, offline);
    const recovered = new Date(offline.getTime() + 1);
    await runnersAt(recovered).fetchSeats('working-again', [], { rooms: [{ seat: seat.id, room: 45, program: 'test' }] });
    assert.equal((await capacity(seat.id, recovered)).figure.room, 45);
    await checkWaits(seat, null, recovered);
  });

  for (const first of ['checkout', 'revocation']) for (const paused of [false, true]) {
    await t.test(`after ${first} an unrelated poll preserves the ${paused ? 'paused' : 'working'} peer's deadline`, async () => {
      const key = 'shared-' + first + '-' + paused, seat = await timingSeat(key);
      const { workspaceId } = seat;
      const trial = key + '-trial', peer = key + '-peer';
      const connect = async (runner, room, extra = {}) => {
        await admit(runner, { workspaceId, ...extra });
        const answer = await runners.fetchSeats(runner, [], { rooms: [{ seat: seat.id, room, program: 'test' }] });
        return answer.seats[0].tokenId;
      };
      const revoke = async tokenId => {
        assert.equal(await tokens.revokeAgentToken({ workspaceId, actorId: 'owner', tokenId }), true);
        return (await prisma.appToken.findUniqueOrThrow({ where: { id: tokenId } })).revokedAt;
      };
      const spend = async () => {
        const trialUsedAt = new Date();
        await prisma.agentRunner.update({ where: { id: trial }, data: { trialUsedAt } });
        return trialUsedAt;
      };
      await connect(trial, 80, { trialSeatId: seat.id });
      let high;
      if (first === 'revocation') {
        await spend();
        await runners.runnerGoodbye(trial);
        high = await connect(key + '-high', 75);
      }
      const low = await connect(peer, 45);
      if (paused) await runners.fetchSeats(peer, [low], { state: 'paused' });
      const lost = high ? await revoke(high) : await spend();
      await checkWaits(seat, paused ? lost : null);
      if (!high) await runners.runnerGoodbye(trial);
      const last = await revoke(low);
      assert.ok(last > lost);
      const since = paused ? lost : last;
      await checkWaits(seat, since);
      await switchSeat(seat, peer, paused ? 'working' : 'paused', since);
    });
  }

  const quietContact = async (seat, runner, tokenId, tick, payload, noRoom) => {
    const report = payload === 'state' ? { state: 'working' } : payload === 'empty' ? { rooms: [] } : undefined;
    const next = await runnersAt(tick).fetchSeats(runner, [tokenId], report);
    assert.equal(next.seats[0].tokenId, tokenId);
    if (payload !== 'state') {
      assert.deepEqual((await prisma.agentRunner.findUniqueOrThrow({ where: { id: runner } })).lastSeenAt, tick);
      await prisma.$transaction(tx => seats.markNoRoom(tx, seat.workspaceId,
        [{ id: seat.id, userId: seat.userId, before: noRoom, after: noRoom }], tick));
    }
  };
  const replacementToken = (seat, runnerId, at) => prisma.appToken.create({ data: {
    workspaceId: seat.workspaceId, userId: seat.userId, runnerId, accessToken: runnerId + '-replacement', scopes: [],
    createdAt: at, tokenExpiresAt: new Date(at.getTime() + 30 * 86_400_000),
  } });

  const afterCheckout = async (runner, kind = 'company') => {
    const seat = await timingSeat(runner), { workspaceId } = seat;
    await admit(runner + '-trial', { workspaceId, trialSeatId: seat.id, trialUsedAt: new Date() });
    await admit(runner, { workspaceId, kind, ownerId: kind === 'person' ? 'owner' : null });
    const start = Date.now() + 60_000;
    return { seat, at: minute => new Date(start + minute * 60_000) };
  };

  for (const kind of ['person', 'company']) {
    for (const refreshed of [false, true]) {
      await t.test(`a ${kind} positive figure outranks a live zero only until its own expiry (refreshed ${refreshed})`, async () => {
        const runner = 'positive-' + kind + '-' + refreshed, other = runner + '-zero';
        const { seat, at } = await afterCheckout(runner, kind);
        await admit(other, { workspaceId: seat.workspaceId });
        const figure = room => ({ state: 'working', rooms: [{ seat: seat.id, room, program: 'test' }] });
        const { seats: [first] } = await runnersAt(at(0)).fetchSeats(runner, [], figure(60));
        await quietContact(seat, runner, first.tokenId, at(8), 'state', false);
        if (refreshed) await runnersAt(at(9)).fetchSeats(runner, [first.tokenId], figure(60));
        await runnersAt(at(9)).fetchSeats(other, [], figure(0));
        await checkWaits(seat, null, new Date(at(15).getTime() - 1));
        assert.equal((await capacity(seat.id, at(15))).room.kind, refreshed ? 'room' : 'no_room');
        await checkWaits(seat, refreshed ? null : at(15), at(15));
        await runnersAt(at(16)).fetchSeats(runner, [first.tokenId], figure(0));
        await checkWaits(seat, at(refreshed ? 16 : 15), at(16));
      });
    }

    for (const end of ['revocation', 'expiry']) {
      await t.test(`a ${kind} zero after ${end} restarts both waits when an unknown peer recovered in the gap`, async () => {
        const runner = 'gap-' + kind + '-' + end, other = runner + '-unknown';
        const { seat, at } = await afterCheckout(runner, kind);
        await admit(other, { workspaceId: seat.workspaceId });
        await runnersAt(at(0)).fetchSeats(other, [], { state: 'working' });
        const zero = { rooms: [{ seat: seat.id, room: 0, program: 'test' }] };
        const { seats: [first] } = await runnersAt(at(1)).fetchSeats(runner, [], zero);
        await checkWaits(seat, at(1), at(1));
        const data = end === 'expiry' ? { tokenExpiresAt: at(3) } : { isRevoked: true, revokedAt: at(3) };
        await prisma.appToken.update({ where: { id: first.tokenId }, data });
        await checkWaits(seat, null, at(3));
        const next = await replacementToken(seat, runner, at(5));
        for (const minute of [5, 7]) {
          await runnersAt(at(minute)).fetchSeats(runner, [next.id], zero);
          await checkWaits(seat, at(5), at(minute));
        }
      });
    }
  }

  for (const prior of [60, null, 'paused']) for (const returned of ['paused', 'disk_full', 0]) {
    await t.test(`a worker starting with ${prior ?? 'no figure'} and returning ${returned} keeps both waits from its last live contact`, async () => {
      const runner = 'idle-return-' + prior + '-' + returned;
      const { seat, at } = await afterCheckout(runner);
      const report = value => typeof value === 'number' ? { state: 'working', rooms: [{ seat: seat.id, room: value, program: 'test' }] }
        : { state: value ?? 'working' };
      const { seats: [first] } = await runnersAt(at(0)).fetchSeats(runner, [], report(prior));
      await quietContact(seat, runner, first.tokenId, at(2), 'state', false);
      await checkWaits(seat, null, new Date(at(12).getTime() - 1));
      await checkWaits(seat, at(2), at(12));
      for (const minute of [14, 16]) {
        await runnersAt(at(minute)).fetchSeats(runner, [first.tokenId], report(returned));
        await checkWaits(seat, at(2), at(minute));
      }
    });
  }

  await t.test('a quiet company zero stays continuous through renewal before the figure goes stale', async () => {
    const runner = 'quiet-renewal', { seat, at } = await afterCheckout(runner);
    const zero = { rooms: [{ seat: seat.id, room: 0, program: 'test' }] };
    const { seats: [first] } = await runnersAt(at(0)).fetchSeats(runner, [], zero);
    await quietContact(seat, runner, first.tokenId, at(8), 'omitted', true);
    await runnersAt(at(12)).renewRunnerTokens({ workspaceId: seat.workspaceId, actorId: 'owner', runnerId: runner });
    await checkWaits(seat, at(0), at(15));
    const next = await replacementToken(seat, runner, at(16));
    await runnersAt(at(16)).fetchSeats(runner, [next.id], zero);
    await checkWaits(seat, at(0), at(16));
  });

  await t.test('a paused peer repeating after checkout cannot backdate silence past checkout', async () => {
    const seat = await timingSeat('checkout-floor'), { workspaceId } = seat;
    const trial = 'floor-trial', worker = 'floor-worker', paused = 'floor-paused';
    await admit(trial, { workspaceId, trialSeatId: seat.id });
    await admit(worker, { workspaceId });
    await admit(paused, { workspaceId });
    const start = Date.now() + 60_000, at = minute => new Date(start + minute * 60_000);
    await runnersAt(at(0)).fetchSeats(trial, [], { rooms: [{ seat: seat.id, room: 80, program: 'test' }] });
    const { seats: [held] } = await runnersAt(at(0)).fetchSeats(worker, [], { state: 'working' });
    const { seats: [other] } = await runnersAt(at(0)).fetchSeats(paused, [], { state: 'paused' });
    await prisma.agentRunner.update({ where: { id: trial }, data: { trialUsedAt: at(5) } });
    await runnersAt(at(6)).fetchSeats(paused, [other.tokenId], { state: 'paused' });
    await checkWaits(seat, null, new Date(at(10).getTime() - 1));
    await checkWaits(seat, at(5), at(10));
    await runnersAt(at(14)).fetchSeats(worker, [held.tokenId], { state: 'paused' });
    await checkWaits(seat, at(5), at(14));
  });

  for (const payload of ['state', 'omitted', 'empty']) for (const idle of [false, true]) {
    await t.test(`a later poll remembers a ${idle ? 'silent' : 'live'} peer after ${payload} reports reach markNoRoom`, async () => {
      const name = 'contact-' + payload + '-' + idle, seat = await timingSeat(name);
      const { workspaceId } = seat;
      const spent = new Date(), at = minutes => new Date(spent.getTime() + minutes * 60_000);
      await admit(name + '-trial', { workspaceId, trialSeatId: seat.id, trialUsedAt: spent });
      await admit(name, { workspaceId });
      const initial = await runners.fetchSeats(name, [], { state: 'working' });
      const tokenId = initial.seats[0].tokenId;
      for (const minutes of [4, 8, 12, 16]) {
        const tick = at(minutes);
        await quietContact(seat, name, tokenId, tick, payload, false);
        await checkWaits(seat, null, tick);
      }
      const revokedAt = at(idle ? 28 : 17), since = idle ? at(16) : revokedAt;
      await prisma.appToken.update({ where: { id: tokenId }, data: { isRevoked: true, revokedAt } });
      await checkWaits(seat, since, revokedAt);
      await switchSeat(seat, name, 'paused', since, revokedAt);
    });
  }

  for (const contact of ['held token', 'repeated figure', 'replacement token']) {
    await t.test(`a ${contact} within one minute preserves both idle deadlines after a seat switch`, async () => {
      const runner = 'throttled-' + contact, seat = await timingSeat(runner), { workspaceId } = seat;
      await admit(runner + '-trial', { workspaceId, trialSeatId: seat.id, trialUsedAt: new Date() });
      await admit(runner, { workspaceId });
      const start = new Date(Date.now() + 60_000), at = minutes => new Date(start.getTime() + minutes * 60_000);
      const figure = { state: 'working', rooms: [{ seat: seat.id, room: 55, program: 'test' }] };
      const { seats: [first] } = await runnersAt(start).fetchSeats(runner, [], figure);
      const tokenId = contact === 'replacement token' ? (await replacementToken(seat, runner, at(1))).id : first.tokenId;
      await runnersAt(at(1)).fetchSeats(runner, [tokenId], contact === 'repeated figure' ? figure : undefined);
      assert.deepEqual((await prisma.agentRunner.findUniqueOrThrow({ where: { id: runner } })).lastSeenAt, start);
      const revokedAt = at(10.5);
      await prisma.appToken.updateMany({ where: { runnerId: runner }, data: { isRevoked: true, revokedAt } });
      await checkWaits(seat, start, revokedAt);
      await switchSeat(seat, runner, 'paused', start, at(12));
    });
  }

  for (const kind of ['person', 'company']) {
    for (const { payload = 'state', minute, renew, refresh, since } of [
      { minute: 8, since: 8 }, { minute: 8, payload: 'omitted', since: 8 }, { minute: 8, payload: 'empty', since: 8 },
      { minute: 9, since: 9 }, { minute: 5, since: 0 }, { minute: 8, refresh: 9, since: 0 },
      { minute: 5, renew: 19, since: 0 }, { minute: 8, renew: 19, since: 8 },
      { minute: 8, renew: 12, since: kind === 'person' ? 8 : 0 },
      { minute: 8, renew: 16, since: kind === 'person' ? 8 : 16 },
    ]) {
      const extra = refresh ? ' with a refreshed zero' : renew ? ' through renewal at +' + renew : '';
      await t.test(`a ${kind} zero after ${payload} contact at +${minute} keeps both waits${extra}`, async () => {
        const runner = ['stale', kind, payload, minute, renew, refresh].join('-'), seat = await timingSeat(runner), { workspaceId } = seat;
        await admit(runner + '-trial', { workspaceId, trialSeatId: seat.id, trialUsedAt: new Date() });
        await admit(runner, { workspaceId, kind, ownerId: kind === 'person' ? 'owner' : null });
        const start = new Date(Date.now() + 60_000), at = minutes => new Date(start.getTime() + minutes * 60_000);
        const zero = { state: 'working', rooms: [{ seat: seat.id, room: 0, program: 'test' }] };
        const { seats: [first] } = await runnersAt(start).fetchSeats(runner, [], zero);
        await quietContact(seat, runner, first.tokenId, at(minute), payload, true);
        if (refresh) {
          await runnersAt(at(refresh)).fetchSeats(runner, [first.tokenId], zero);
          assert.deepEqual((await prisma.agentRunner.findUniqueOrThrow({ where: { id: runner } })).lastSeenAt, at(minute));
        }
        const renewTokens = () => runnersAt(at(renew)).renewRunnerTokens({ workspaceId, actorId: 'owner', runnerId: runner });
        if (renew === 12) await renewTokens();
        await checkWaits(seat, start, new Date(at(15).getTime() - 1));
        assert.equal((await capacity(seat.id, at(15))).room.kind, since ? 'unknown' : 'no_room');
        if (since) await checkWaits(seat, null, new Date(at(renew === 16 ? 16 : minute + 10).getTime() - 1));
        if (renew === 16) await renewTokens();
        await checkWaits(seat, at(since), at(minute + 10));
        if (renew === 19) await renewTokens();
        await checkWaits(seat, at(since), at(19));
        const tokenId = renew ? (await replacementToken(seat, runner, at(20))).id : first.tokenId;
        for (const tick of [20, 22]) {
          await runnersAt(at(tick)).fetchSeats(runner, [tokenId], zero);
          await checkWaits(seat, at(since), at(tick));
        }
        await runnersAt(at(24)).fetchSeats(runner, [tokenId], { rooms: [{ seat: seat.id, room: 55, program: 'test' }] });
        await checkWaits(seat, null, at(24));
        await runnersAt(at(26)).fetchSeats(runner, [tokenId], zero);
        await checkWaits(seat, at(26), at(26));
      });
    }

    await t.test(`a repeated ${kind} zero keeps both waits through an unknown peer's revocation`, async () => {
      const seat = await timingSeat('held-zero-' + kind), { workspaceId } = seat;
      const worker = workspaceId + '-worker', other = workspaceId + '-other';
      const spent = new Date(), at = minutes => new Date(spent.getTime() + minutes * 60_000);
      await admit(workspaceId + '-trial', { workspaceId, trialSeatId: seat.id, trialUsedAt: spent });
      await admit(other, { workspaceId });
      const { seats: [peer] } = await runners.fetchSeats(other, [], { state: 'working' });
      await admit(worker, { workspaceId, kind, ownerId: kind === 'person' ? 'owner' : null });
      const zero = { rooms: [{ seat: seat.id, room: 0, program: 'test' }] };
      const { seats: [first] } = await runnersAt(at(1)).fetchSeats(worker, [], zero);
      await checkWaits(seat, at(1), at(1));
      await prisma.appToken.update({ where: { id: peer.tokenId }, data: { isRevoked: true, revokedAt: at(3) } });
      await checkWaits(seat, at(1), at(3));
      await runnersAt(at(5)).fetchSeats(worker, [first.tokenId], zero);
      await checkWaits(seat, at(1), at(5));
    });

    for (const recovers of [false, true]) {
      await t.test(`a returning ${kind} zero ${recovers ? 'restarts' : 'preserves'} both waits after going idle`, async () => {
        const seat = await timingSeat('idle-zero-' + kind + '-' + recovers), { workspaceId } = seat;
        const worker = workspaceId + '-worker', other = workspaceId + '-other';
        await admit(workspaceId + '-trial', { workspaceId, trialSeatId: seat.id, trialUsedAt: new Date() });
        await admit(other, { workspaceId });
        const { seats: [peer] } = await runners.fetchSeats(other, [], { state: 'working' });
        await admit(worker, { workspaceId, kind, ownerId: kind === 'person' ? 'owner' : null });
        const start = new Date(Date.now() + 60_000), at = minutes => new Date(start.getTime() + minutes * 60_000);
        const zero = { rooms: [{ seat: seat.id, room: 0, program: 'test' }] };
        const { seats: [first] } = await runnersAt(start).fetchSeats(worker, [], zero);
        if (recovers) await runnersAt(at(8)).fetchSeats(other, [peer.tokenId], { state: 'working' });
        await checkWaits(seat, start, at(9));
        assert.equal((await capacity(seat.id, at(10))).room.kind, recovers ? 'unknown' : 'no_room');
        await checkWaits(seat, recovers ? null : start, at(10));
        await runnersAt(at(11)).fetchSeats(worker, [first.tokenId], zero);
        await checkWaits(seat, recovers ? at(11) : start, at(11));
        await runnersAt(at(12)).fetchSeats(worker, [first.tokenId], zero);
        await checkWaits(seat, recovers ? at(11) : start, at(12));
      });
    }
  }

  await t.test('a repeated zero keeps its wait after a long overlap with an unknown peer', async () => {
    const seat = await timingSeat('long-zero'), { workspaceId } = seat;
    const spent = new Date(), at = minutes => new Date(spent.getTime() + minutes * 60_000);
    await admit('loss-long-zero-trial', { workspaceId, trialSeatId: seat.id, trialUsedAt: spent });
    await admit('loss-long-zero-worker', { workspaceId });
    await admit('loss-long-unknown-worker', { workspaceId });
    const other = await runners.fetchSeats('loss-long-unknown-worker', [], { state: 'working' });
    const tokenId = other.seats[0].tokenId;
    const zero = { rooms: [{ seat: seat.id, room: 0, program: 'test' }] };
    const first = await runnersAt(at(1)).fetchSeats('loss-long-zero-worker', [], zero);
    const held = [first.seats[0].tokenId];
    for (const minutes of [5, 9, 13, 17]) {
      const tick = runnersAt(at(minutes));
      await tick.fetchSeats('loss-long-zero-worker', held, zero);
      await tick.fetchSeats('loss-long-unknown-worker', [tokenId], { state: 'working' });
      await checkWaits(seat, at(1), at(minutes));
    }
    await prisma.appToken.update({ where: { id: tokenId }, data: { isRevoked: true, revokedAt: at(18) } });
    await checkWaits(seat, at(1), at(18));
    await runnersAt(at(20)).fetchSeats('loss-long-zero-worker', held, zero);
    await checkWaits(seat, at(1), at(20));
  });

  const measureWaits = async (seat, lost, asOf) => {
    let bytes = 0, reads = 0;
    const db = { $queryRaw: async (...args) => {
      const rows = await prisma.$queryRaw(...args);
      bytes += Buffer.byteLength(JSON.stringify(rows));
      reads++;
      return rows;
    } };
    for (const minutes of [10, 30]) {
      const due = await seats.noRoomDue(db, seat, asOf, minutes * 60_000);
      assert.deepEqual(due, new Date(lost.getTime() + minutes * 60_000));
    }
    assert.ok(reads > 0 && reads <= 8 && bytes > 0);
    return { reads, bytes };
  };

  await t.test('a day of earlier heartbeats does not increase the history returned for the same loss', async () => {
    const seat = await timingSeat('history-size'), { workspaceId } = seat;
    const runnerId = 'daily-peer', start = new Date();
    const at = minute => new Date(start.getTime() + minute * 61_000);
    await admit('daily-trial', { workspaceId, trialSeatId: seat.id, trialUsedAt: start });
    await admit(runnerId, { workspaceId });
    const { seats: [entry] } = await runners.fetchSeats(runnerId, [], { state: 'working' });
    const heartbeat = minute => ({
      workspaceId, actorId: seat.userId, action: 'agent_seat.trial_runner_state', createdAt: at(minute),
      details: { runnerId, seatId: seat.id, working: true, seen: at(minute).getTime(), room: null, roomAt: null },
    });
    await prisma.appAuditLog.create({ data: heartbeat(1441) });
    const lost = at(1442);
    await prisma.appToken.update({ where: { id: entry.tokenId }, data: { isRevoked: true, revokedAt: lost } });
    await prisma.agentRunner.update({ where: { id: runnerId }, data: { lastSeenAt: at(1443), state: 'paused' } });

    const measure = () => measureWaits(seat, lost, at(1444));
    const sparse = await measure();
    await prisma.appAuditLog.createMany({ data: Array.from({ length: 1440 }, (_, i) => heartbeat(i + 1)) });
    assert.deepEqual(await measure(), sparse);
  });

  for (const kind of ['company', 'person']) for (const cutoff of ['checkout', 'recovery']) {
    await t.test(`disjoint ${kind} holdings before ${cutoff} add no history while a crossing holding counts`, async () => {
      const seat = await timingSeat('ranges-' + kind + '-' + cutoff), { workspaceId } = seat;
      const runnerId = workspaceId + '-peer', start = new Date();
      const at = minute => new Date(start.getTime() + minute * 60_000);
      await admit(workspaceId + '-trial', { workspaceId, trialSeatId: seat.id, trialUsedAt: at(cutoff === 'checkout' ? 200 : 0) });
      await admit(runnerId, { workspaceId, kind, ownerId: kind === 'person' ? 'owner' : null, state: 'paused', lastSeenAt: at(204) });
      const held = minute => ({
        workspaceId, userId: seat.userId, runnerId, accessToken: runnerId + minute, scopes: [],
        createdAt: at(minute), tokenExpiresAt: at(300), isRevoked: true, revokedAt: at(minute + 4),
      });
      const seen = minute => ({
        workspaceId, actorId: seat.userId, action: 'agent_seat.trial_runner_state', createdAt: at(minute),
        details: { runnerId, seatId: seat.id, working: true, seen: at(minute).getTime(), room: null, roomAt: null },
      });
      if (cutoff === 'recovery') await prisma.appAuditLog.create({ data: {
        workspaceId, actorId: seat.userId, action: 'agent_seat.room_back', createdAt: at(200), details: { seatId: seat.id },
      } });
      await prisma.appToken.create({ data: held(198) });
      await prisma.appAuditLog.create({ data: seen(199) });
      const measure = () => measureWaits(seat, at(202), at(205));
      const sparse = await measure();
      const earlier = Array.from({ length: 39 }, (_, i) => 1 + i * 5);
      await prisma.appToken.createMany({ data: earlier.map(held) });
      await prisma.appAuditLog.createMany({ data: earlier.map(minute => seen(minute + 1)) });
      assert.deepEqual(await measure(), sparse);
    });
  }

  await t.test('a repeated report on the same heartbeat adds no observation', async () => {
    const seat = await timingSeat('status-change'), runner = 'status-peer';
    const { workspaceId } = seat;
    const changes = () => prisma.appAuditLog.count({ where: { workspaceId, actorId: seat.userId,
      action: 'agent_seat.trial_runner_state', details: { path: ['runnerId'], equals: runner } } });
    await admit(runner, { workspaceId });
    const first = await runners.fetchSeats(runner, [], { state: 'working' });
    const poll = state => runners.fetchSeats(runner, [first.seats[0].tokenId], { state });
    await poll('paused');
    assert.equal(await changes(), 0);
    await admit('status-trial', { workspaceId, trialSeatId: seat.id });
    await poll('working');
    assert.equal(await changes(), 0);
    await prisma.agentRunner.update({ where: { id: 'status-trial' }, data: { trialUsedAt: new Date() } });
    await poll('working');
    await poll('working');
    assert.equal(await changes(), 1);
    await poll('paused');
    await poll('paused');
    assert.equal(await changes(), 2);
    await poll('working');
    assert.equal(await changes(), 3);
    const figure = room => runners.fetchSeats(runner, [first.seats[0].tokenId], { rooms: [{ seat: seat.id, room, program: 'test' }] });
    await figure(40);
    await figure(60);
    assert.equal(await changes(), 4);
    await figure(0);
    const zero = await prisma.agentSeatRoom.findFirstOrThrow({ where: { seatId: seat.id, runnerId: runner } });
    await figure(0);
    assert.equal(await changes(), 5);
    await checkWaits(seat, zero.at);
    assert.equal(await tokens.revokeAgentToken({ workspaceId, actorId: 'owner', tokenId: first.seats[0].tokenId }), true);
    const refused = await poll('paused');
    assert.equal(refused.seats[0].tokenId, null);
    assert.equal(await changes(), 5);
    await checkWaits(seat, zero.at);
  });

  await t.test('a lone personal runner supplies room through token renewal until silence or goodbye', async () => {
    const seat = await timingSeat('renewal'), { workspaceId } = seat;
    await admit('renew-trial', { workspaceId, trialSeatId: seat.id, trialUsedAt: new Date() });
    await admit('renew-person', { workspaceId, kind: 'person', ownerId: 'owner' });
    await runners.fetchSeats('renew-person', [], { rooms: [{ seat: seat.id, room: 57, program: 'test' }] });
    await runners.renewRunnerTokens({ workspaceId, actorId: 'owner', runnerId: 'renew-person' });
    assert.equal((await capacity(seat.id)).figure.room, 57);
    await checkWaits(seat, null);
    const { lastSeenAt } = await prisma.agentRunner.findUniqueOrThrow({ where: { id: 'renew-person' } });
    await checkWaits(seat, lastSeenAt, new Date(lastSeenAt.getTime() + seats.IDLE_MS));
    await runners.runnerGoodbye('renew-person');
    const { removedAt } = await prisma.agentRunner.findUniqueOrThrow({ where: { id: 'renew-person' } });
    await checkWaits(seat, removedAt);
  });

  await t.test('a fresh zero outranks an unknown peer throughout the no-room interval', async () => {
    const seat = await timingSeat('zero'), { workspaceId } = seat;
    await admit('zero-trial', { workspaceId, trialSeatId: seat.id });
    await runners.fetchSeats('zero-trial', [], { rooms: [{ seat: seat.id, room: 80, program: 'test' }] });
    await admit('zero-peer', { workspaceId });
    await runners.fetchSeats('zero-peer', [], { rooms: [{ seat: seat.id, room: 0, program: 'test' }] });
    const checkout = new Date();
    await prisma.agentRunner.update({ where: { id: 'zero-trial' }, data: { trialUsedAt: checkout } });
    await admit('unknown-peer', { workspaceId });
    await runners.fetchSeats('unknown-peer', [], { state: 'working' });
    assert.equal((await capacity(seat.id)).room.kind, 'no_room');
    await checkWaits(seat, checkout);
    const unknown = await prisma.agentRunner.findUniqueOrThrow({ where: { id: 'unknown-peer' } });
    const offline = new Date(unknown.lastSeenAt.getTime() + seats.IDLE_MS);
    await prisma.agentRunner.update({ where: { id: 'zero-peer' }, data: { lastSeenAt: now } });
    await runners.fetchSeats('zero-peer', []);
    await checkWaits(seat, checkout, offline);
    await runners.runnerGoodbye('unknown-peer');
    await checkWaits(seat, checkout);
    await runners.fetchSeats('zero-peer', [], { rooms: [{ seat: seat.id, room: 0, program: 'test' }] });
    await checkWaits(seat, checkout);
    await runners.fetchSeats('zero-peer', [], { rooms: [{ seat: seat.id, room: 50, program: 'test' }] });
    assert.equal((await capacity(seat.id)).figure.room, 50);
    await checkWaits(seat, null);
    await admit('later-unknown', { workspaceId });
    await runners.fetchSeats('later-unknown', [], { state: 'working' });
    const reportZero = () => runners.fetchSeats('zero-peer', [], { rooms: [{ seat: seat.id, room: 0, program: 'test' }] });
    await reportZero();
    const zero = await prisma.agentSeatRoom.findFirstOrThrow({ where: { seatId: seat.id, runnerId: 'zero-peer' } });
    await checkWaits(seat, zero.at);
    await runners.runnerGoodbye('later-unknown');
    await reportZero();
    await checkWaits(seat, zero.at);
  });

  await t.test('the Seats page shows the holder instead of attributing cached trial room to the owner', async () => {
    await prisma.agentSeat.update({ where: { id: 'a' }, data: { room: 80, roomProgram: 'test', roomAt: now } });
    await token('trial', 'a', 'example-renewal');
    await prisma.appToken.updateMany({ where: { runnerId: 'trial', userId: 'b' }, data: { tokenExpiresAt: createdAt } });
    assert.deepEqual({ ...(await capacity('a')).room }, unavailableTrial);
    assert.equal((await capacity('b')).room.reason, 'no runner is connected');
    await admit('personal', { kind: 'person', ownerId: 'owner' });
    const { readSeats } = load('src/lib/agents-page.ts', {
      ...deps, '@/lib/agent-seats': seats, '@/lib/agent-runners': runners, '@/lib/agent-runs': { inboxOf: async () => ({ items: [] }) },
      '@/lib/permissions': load('src/lib/permissions.ts', { './prisma': { prisma } }),
    }, { Date });
    const { AgentSeatsView } = load('src/components/agents/AgentSeatsView.tsx', {
      'react/jsx-runtime': require('react/jsx-runtime'), 'next/link': { default: 'a' },
      '@/components/ui/button': { Button: ({ children }) => children }, '@/components/agents/AgentsTabs': { AgentsTabs: () => null },
      '@/components/agents/AgentOwnSeats': { AgentOwnSeats: () => null },
    });
    const view = await readSeats('owner', 'w');
    const html = renderToStaticMarkup(AgentSeatsView({ ...view, tab: 'seats' }));
    assert.match(html, /trial: renewing/);
    assert.match(html, /trial: expired/);
    assert.match(html, /no room/);
    assert.doesNotMatch(html, /80% room|95% room|No runner yet/);
  });

  await t.test('other runners keep their own figures', async () => {
    await admit('company');
    await report('company', 'a', 40);
    const company = await capacity('a');
    assert.deepEqual([company.figure.room, company.room.room], [40, 40]);
    await report('personal', 'a', 65);
    assert.equal((await capacity('a')).figure.room, 65);
    assert.equal(await due('a'), null);
    await prisma.appToken.updateMany({ where: { runnerId: { in: ['company', 'personal'] } }, data: { isRevoked: true } });
    assert.equal((await capacity('a')).figure.room, 65);
  });

  await t.test('a spent trial bounds older offline and no-room deadlines even after token revocation', async () => {
    await prisma.appToken.updateMany({ where: { runnerId: 'trial' }, data: { isRevoked: true } });
    await prisma.agentRunner.update({ where: { id: 'personal' }, data: { lastSeenAt: createdAt } });
    assert.deepEqual(await due('a'), new Date(now.getTime() + 10 * 60_000));
    await prisma.agentRunner.update({ where: { id: 'personal' }, data: { lastSeenAt: now, state: 'paused' } });
    const spell = await prisma.appAuditLog.create({ data: { workspaceId: 'w', actorId: 'a', action: 'agent_seat.no_room', createdAt } });
    assert.deepEqual(await due('a', seats.STARTED_MOVE_MS), new Date(now.getTime() + 30 * 60_000));
    await prisma.appAuditLog.update({ where: { id: spell.id }, data: { createdAt: new Date(now.getTime() + 60_000) } });
    assert.deepEqual(await due('a'), new Date(now.getTime() + 11 * 60_000));
  });

  await t.test('workspace seat reuse batches removals and rolls back all of them if replacement fails', async () => {
    const seat = await timingSeat('batch-reuse'), { workspaceId } = seat;
    const create = async name => (await seats.createSeat({ workspaceId, projectId: null, actorId: 'owner', ownerId: 'owner',
      name, role: 'developer', byRunner: true, expiresInDays: 30 })).seat;
    const other = await create('batch-other');
    const ids = Array.from({ length: 24 }, (_, i) => 'batch-trial-' + i);
    await prisma.agentRunner.createMany({ data: ids.map(id => ({
      id, name: id, workspaceId, kind: 'company', trialSeatId: seat.id, admittedAt: new Date(),
      credentialHash: crypto.createHash('sha256').update(id).digest('hex'),
    })) });
    await admit('batch-ordinary', { workspaceId });
    const issued = (runnerId, suffix, isRevoked = false) => ({
      workspaceId, userId: other.userId, runnerId, id: runnerId + suffix, accessToken: runnerId + suffix,
      scopes: [], tokenExpiresAt: new Date(Date.now() + 3_600_000), isRevoked, revokedAt: isRevoked ? now : null,
    });
    const active = ids.slice(1).flatMap(id => [issued(id, '-one'), issued(id, '-two')]);
    await prisma.appToken.createMany({ data: [...active, issued(ids[1], '-old', true), issued('batch-ordinary', '-keep')] });
    await seats.retireSeat({ workspaceId, actorId: 'owner', seatId: seat.id });
    const audit = () => prisma.appAuditLog.findMany({ where: { workspaceId, action: 'agent_runner.removed' } });
    const revoked = () => prisma.appToken.count({ where: { workspaceId, runnerId: { in: ids }, isRevoked: true } });
    const ended = () => prisma.agentRunner.count({ where: { workspaceId, removedAt: { not: null } } });
    let fail = true, updates = 0, inserts = 0;
    database.prisma = prisma.$extends({ query: { $allOperations({ model, operation, args, query }) {
      if (model === 'AppToken' && operation.startsWith('update')) updates++;
      if (model === 'AppAuditLog' && operation.startsWith('create')) inserts++;
      if (fail && model === 'AgentSeat' && operation === 'upsert') throw new Error('replacement failed');
      return query(args);
    } } });
    try {
      await assert.rejects(create(seat.name), /replacement failed/);
      assert.ok(updates && inserts);
      assert.deepEqual([await ended(), await revoked(), (await audit()).length], [0, 1, 0]);
      fail = false;
      updates = inserts = 0;
      assert.equal((await create(seat.name)).id, seat.id);
      assert.deepEqual([updates, inserts], [1, 2], 'one token update, one removal batch and the seat creation audit');
    } finally {
      database.prisma = prisma;
    }
    const rows = await audit();
    assert.deepEqual([await ended(), await revoked(), rows.length], [ids.length, active.length + 1, ids.length]);
    for (const id of ids) {
      const { actorId, details } = rows.find(row => row.details.runnerId === id);
      assert.deepEqual([actorId, details.name, details.kind, details.reason], ['owner', id, 'company', 'replaced']);
      assert.deepEqual(details.revokedTokens.sort(), active.filter(token => token.runnerId === id).map(token => token.id).sort());
    }
    assert.equal((await prisma.appToken.findUniqueOrThrow({ where: { id: 'batch-ordinary-keep' } })).isRevoked, false);
    assert.deepEqual((await prisma.appToken.findUniqueOrThrow({ where: { id: ids[1] + '-old' } })).revokedAt, now);
  });

  for (const scope of ['workspace', 'project']) for (const offline of [false, true]) {
    await t.test(`the first unfetched trial on a reused ${scope} seat preserves both ${offline ? 'offline' : 'disconnected'} deadlines`, async () => {
      const workspaceId = 'ordinary-' + scope + '-' + offline;
      await prisma.workspace.create({ data: { id: workspaceId, name: workspaceId, slug: workspaceId, ownerId: 'owner' } });
      const projectId = scope === 'workspace' ? null : (await prisma.project.create({ data: {
        workspaceId, name: 'original', slug: 'original', issuePrefix: 'ORG',
      } })).id;
      const create = async () => (await seats.createSeat({ workspaceId, projectId, actorId: 'owner', ownerId: 'owner',
        name: 'ordinary', role: 'developer', byRunner: true, expiresInDays: 30 })).seat;
      const original = await create();
      await prisma.agentSeat.update({ where: { id: original.id }, data: { createdAt } });
      const lastSeenAt = new Date(createdAt.getTime() + 60_000);
      if (offline) await admit(workspaceId + '-person', { workspaceId, kind: 'person', ownerId: 'owner', lastSeenAt });
      await seats.retireSeat({ workspaceId, actorId: 'owner', seatId: original.id });
      const seat = await create();
      assert.equal(seat.id, original.id);
      await checkWaits(seat, offline ? lastSeenAt : createdAt);
      await admit(workspaceId + '-pending', { workspaceId, trialSeatId: seat.id, admittedAt: new Date(), lastSeenAt: null });
      await checkWaits(seat, offline ? lastSeenAt : createdAt);
    });
  }

  await t.test('retiring the seat ends its trial even if its name is reused', async () => {
    for (const id of ['old', 'new']) {
      await prisma.project.create({ data: { id, name: id, slug: id, workspaceId: 'w', issuePrefix: id.toUpperCase() } });
    }
    const create = async projectId => (await seats.createSeat({ workspaceId: 'w', projectId, actorId: 'owner', ownerId: 'owner',
      name: 'same name', role: 'developer', byRunner: true, expiresInDays: 30 })).seat;
    const original = await create('old');
    const spentAt = new Date();
    await admit('pending', { trialSeatId: original.id });
    await admit('consumed', { trialSeatId: original.id, trialUsedAt: spentAt });
    await admit('independent', { trialSeatId: 'b' });
    const pendingToken = await token('pending', 'b', 'pending-other');
    const consumedToken = await token('consumed', 'b', 'consumed-other');
    const manualToken = await token(null, 'b', 'manual');
    const independentToken = await token('independent', 'b', 'independent-other');
    await prisma.agentRunner.update({ where: { id: 'personal' }, data: { state: 'paused', lastSeenAt: spentAt } });
    const read = id => prisma.agentRunner.findUniqueOrThrow({ where: { id } });
    assert.equal((await create('old')).id, original.id);
    assert.equal((await read('pending')).removedAt, null);
    assert.deepEqual(await due(original.id), new Date(spentAt.getTime() + 10 * 60_000));
    const personalFetch = await runners.fetchSeats('personal', [], { state: 'working', rooms: [{ seat: original.id, room: 50, program: 'test' }] });
    await runners.fetchSeats('personal', personalFetch.seats.map(row => row.tokenId).filter(Boolean), { state: 'paused' });
    const oldSpell = await prisma.appAuditLog.findFirstOrThrow({ where: { actorId: original.userId, action: 'agent_seat.no_room' } });
    await checkWaits(original, oldSpell.createdAt);
    await seats.retireSeat({ workspaceId: 'w', actorId: 'owner', seatId: original.id });
    const other = await create('new');
    assert.equal(other.id, original.id);
    assert.equal(other.projectId, 'new');
    assert.equal(await due(other.id), null);
    assert.equal(await due(other.id, seats.STARTED_MOVE_MS), null);
    assert.equal(await prisma.appAuditLog.count({ where: { id: oldSpell.id } }), 1);
    for (const [id, held] of [['pending', pendingToken], ['consumed', consumedToken]]) {
      const saved = await read(id);
      assert.ok(saved.removedAt);
      const ended = await prisma.appToken.findUniqueOrThrow({ where: { id: held.id } });
      assert.equal(ended.isRevoked, true);
      assert.deepEqual(ended.revokedAt, saved.removedAt);
      const audit = await prisma.appAuditLog.findFirstOrThrow({ where: { workspaceId: 'w', actorId: 'owner',
        action: 'agent_runner.removed', details: { path: ['runnerId'], equals: id } } });
      assert.deepEqual(audit.details.revokedTokens, [held.id]);
      assert.equal(saved.trialSeatId, original.id);
      assert.deepEqual(saved.trialUsedAt, id === 'pending' ? null : spentAt);
    }
    for (const id of ['independent', 'personal', 'company']) assert.equal((await read(id)).removedAt, null);
    for (const held of [manualToken, independentToken]) {
      assert.equal((await prisma.appToken.findUniqueOrThrow({ where: { id: held.id } })).isRevoked, false);
    }
    const replacement = await prisma.appAuditLog.findFirstOrThrow({ where: { workspaceId: 'w', action: 'agent_seat.created',
      details: { path: ['seatId'], equals: other.id } }, orderBy: { createdAt: 'desc' } });
    await prisma.agentRunner.update({ where: { id: 'personal' }, data: { lastSeenAt: createdAt } });
    await checkWaits(other, replacement.createdAt);
    await prisma.agentRunner.update({ where: { id: 'personal' }, data: { lastSeenAt: null, admittedAt: createdAt } });
    await checkWaits(other, replacement.createdAt);
    await runners.runnerGoodbye('personal');
    await seats.retireSeat({ workspaceId: 'w', actorId: 'owner', seatId: other.id });
    const workspaceSeat = await create(null);
    assert.equal(workspaceSeat.id, other.id);
    const recreated = await prisma.appAuditLog.findFirstOrThrow({ where: { workspaceId: 'w', action: 'agent_seat.created',
      details: { path: ['seatId'], equals: workspaceSeat.id } }, orderBy: { createdAt: 'desc' } });
    await checkWaits(workspaceSeat, recreated.createdAt);
    await create(null);
    await checkWaits(workspaceSeat, recreated.createdAt);
    await admit('replacement-personal', { kind: 'person', ownerId: 'owner', state: 'paused' });
    const newCheckout = new Date();
    await admit('replacement-trial', { trialSeatId: other.id, admittedAt: newCheckout, trialUsedAt: newCheckout });
    assert.deepEqual(await due(other.id), new Date(newCheckout.getTime() + 10 * 60_000));
    assert.deepEqual(await due(other.id, seats.STARTED_MOVE_MS), new Date(newCheckout.getTime() + 30 * 60_000));
  });
});

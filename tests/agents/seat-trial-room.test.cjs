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
  const runners = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': seats }, { Date });
  const now = new Date();
  const createdAt = new Date(now.getTime() - 86_400_000);
  const readAt = new Date(now.getTime() + 2 * 60_000);
  await prisma.agentSeat.createMany({ data: ['a', 'b'].map(id => ({
    id, name: id, workspaceId: 'w', userId: id, ownerId: 'owner', role: 'developer', byRunner: true, createdAt,
  })) });
  const admit = (id, extra = {}) => prisma.agentRunner.create({ data: {
    id, name: id, workspaceId: 'w', credentialHash: crypto.createHash('sha256').update(id).digest('hex'), state: 'working', lastSeenAt: now, admittedAt: createdAt, kind: 'company', ...extra,
  } });
  const token = (runnerId, userId, accessToken) => prisma.appToken.create({ data: {
    runnerId, workspaceId: 'w', userId, accessToken, scopes: [], tokenExpiresAt: new Date(now.getTime() + 3_600_000),
  } });
  const report = async (runnerId, seatId, room) => {
    await token(runnerId, seatId, 'example-' + runnerId + seatId);
    await prisma.agentSeatRoom.create({ data: { runnerId, seatId, room, at: now, program: 'test' } });
  };
  const capacity = async seatId => seats.bestRoom((await seats.runnerRooms(prisma, [seatId], now)).get(seatId), now);
  const due = async (id, wait) => seats.noRoomDue(prisma, await prisma.agentSeat.findUniqueOrThrow({ where: { id } }), readAt, wait);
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
    assert.deepEqual(await due('a'), new Date(now.getTime() + 10 * 60_000));
  });

  const checkWaits = async (seat, since) => {
    for (const minutes of [10, 30]) {
      const deadline = await seats.noRoomDue(prisma, seat, new Date(), minutes * 60_000);
      assert.deepEqual(deadline, since && new Date(since.getTime() + minutes * 60_000));
    }
  };
  const timingSeat = async id => {
    await prisma.workspace.create({ data: { id, name: id, slug: id, ownerId: 'owner' } });
    return (await seats.createSeat({ workspaceId: id, projectId: null, actorId: 'owner', ownerId: 'owner',
      name: id, role: 'developer', byRunner: true, expiresInDays: 30 })).seat;
  };

  await t.test('removing the unused trial that fetched a token counts without a room figure', async () => {
    const seat = await timingSeat('token-only');
    await admit('spent-alone', { workspaceId: seat.workspaceId, trialSeatId: seat.id });
    await runners.fetchSeats('spent-alone', [], { rooms: [{ seat: seat.id, room: 80, program: 'test' }] });
    const spentAt = new Date();
    await prisma.agentRunner.update({ where: { id: 'spent-alone' }, data: { trialUsedAt: spentAt } });
    await runners.runnerGoodbye('spent-alone');
    await checkWaits(seat, spentAt);
    await admit('no-figure', { workspaceId: seat.workspaceId, trialSeatId: seat.id });
    const fetched = await runners.fetchSeats('no-figure', [], { state: 'working' });
    assert.ok(fetched.seats[0].tokenId);
    assert.equal((await capacity(seat.id)).room.live, true);
    assert.equal(await prisma.agentSeatRoom.count({ where: { seatId: seat.id, runnerId: 'no-figure' } }), 0);
    await runners.runnerGoodbye('no-figure');
    const { removedAt } = await prisma.agentRunner.findUniqueOrThrow({ where: { id: 'no-figure' } });
    await checkWaits(seat, removedAt);
    await admit('never-served', { workspaceId: seat.workspaceId, trialSeatId: seat.id });
    await runners.runnerGoodbye('never-served');
    await checkWaits(seat, removedAt);
  });

  for (const state of ['paused', 'disk_full']) {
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

  await t.test('a working report closes the checkout interval before a no-room report', async () => {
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
    await prisma.agentRunner.update({ where: { id: 'working-again' }, data: { lastSeenAt: createdAt } });
    assert.equal((await capacity(seat.id)).room.kind, 'no_room');
    await checkWaits(seat, null);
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

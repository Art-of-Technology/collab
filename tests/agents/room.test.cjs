const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('../security/helpers.cjs');
const { seatsDatabase } = require('./seats-db.cjs');

// Token-facing routes accept only cuid-shaped ids.
const owner = 'cowner00001', person = 'cperson0001', other = 'cother00001';
const A = 'cprojecta001', B = 'cprojectb001';
const scopes = ['issues:read', 'issues:write', 'user:read'];
const MINUTE = 60_000;

let db;
after(() => db?.stop());

test('room: a runner reports room for its seats, and a read gives a number, no room or unknown', async t => {
  db = await seatsDatabase(async prisma => {
    await prisma.user.createMany({ data: [owner, person, other].map(id => ({ id, name: id, email: `${id}@example.test` })) });
    await prisma.workspace.create({ data: { id: 'w', name: 'w', slug: 'w', ownerId: owner } });
    await prisma.workspace.create({ data: { id: 'w2', name: 'w2', slug: 'w2', ownerId: owner } });
    await prisma.workspaceMember.createMany({ data: [{ workspaceId: 'w', userId: person }, { workspaceId: 'w', userId: other }, { workspaceId: 'w2', userId: person }] });
    await prisma.project.create({ data: { id: A, workspaceId: 'w', name: A, slug: A, issuePrefix: 'AA' } });
    await prisma.project.create({ data: { id: B, workspaceId: 'w2', name: B, slug: B, issuePrefix: 'BB' } });
    await prisma.app.create({ data: { id: 'agent-app', name: 'collab-agent', slug: 'collab-agent', publisherId: 'system', status: 'PUBLISHED', visibility: 'PRIVATE', isSystemApp: true,
      scopes: { create: scopes.map(scope => ({ scope })) } } });
  });
  const { prisma } = db;

  // Tokens are stored readable here: room is under test, not encryption.
  const crypto = { encryptToken: async value => Buffer.from(value), decryptToken: async data => Buffer.from(data).toString(), getEncryptionKey: () => {} };
  const zod = require('zod');
  const response = { NextResponse: Response };
  const globals = { console, URL, Date, Buffer, process: { env: { NEXTAUTH_URL: 'https://collab.test' } } };
  const handoffs = load('src/lib/agent-handoffs.ts', { 'node:crypto': require('node:crypto'), 'node:buffer': require('node:buffer'), zod,
    '@/lib/prisma': { prisma }, '@/lib/issue-finder': load('src/lib/issue-finder.ts', { '@/lib/prisma': { prisma } }), '@/lib/oauth-scopes': load('src/lib/oauth-scopes.ts') }, { Date });
  const tokens = load('src/lib/agent-tokens.ts', { crypto: require('node:crypto'), '@/lib/prisma': { prisma }, '@/lib/apps/crypto': crypto }, { Buffer, Date });
  const assignee = load('src/lib/issue-assignee.ts', { './agent-handoffs': handoffs });
  const seats = load('src/lib/agent-seats.ts', { '@/lib/prisma': { prisma }, '@/lib/agent-handoffs': handoffs, '@/lib/agent-tokens': tokens, '@/lib/issue-assignee': assignee }, { Date });
  const runners = load('src/lib/agent-runners.ts', { crypto: require('node:crypto'), '@/lib/prisma': { prisma }, '@/lib/agent-handoffs': handoffs, '@/lib/agent-tokens': tokens,
    '@/lib/agent-seats': seats }, { Date });
  const http = load('src/lib/agent-handoff-http.ts', { zod, 'next/server': response, './agent-handoffs': handoffs }, globals);
  const deps = { zod, 'next/server': response, '@/lib/agent-handoff-http': http, '@/lib/agent-runners': runners };
  const pairRoute = load('src/app/api/runner/pair/route.ts', deps, globals), fetchRoute = load('src/app/api/runner/seats/route.ts', deps, globals);

  const post = async (handler, bearer, sent) => {
    const reply = await handler(new Request('https://collab.test/api', { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(bearer && { Authorization: `Bearer ${bearer}` }) }, body: JSON.stringify(sent) }));
    return [reply.status, await reply.json()];
  };
  /** What a runner's regular call is answered with: [status, body]. */
  const ask = (credential, sent = {}) => post(fetchRoute.POST, credential, sent);
  const seat = async (name, role, ownerId, extra = {}) => (await seats.createSeat({ workspaceId: 'w', actorId: owner, projectId: A, role, ownerId, name, expiresInDays: 30, ...extra })).seat;
  /** A runner admitted for `ownerId` in `workspaceId`; its credential. */
  const runner = async (name, ownerId, workspaceId = 'w') => {
    const [, started] = await post(pairRoute.POST, null, { name });
    await runners.admitRunner({ workspaceId, actorId: ownerId, code: started.code });
    return started.credential;
  };
  const row = id => prisma.agentSeat.findUniqueOrThrow({ where: { id }, select: { room: true, roomProgram: true, roomAt: true } });
  const runnerOf = ownerId => prisma.agentRunner.findFirst({ where: { workspaceId: 'w', ownerId, removedAt: null } });
  /** What a reader gets: the seat's row and the runner of its person, through the one function every reader uses. */
  const read = async (id, now) => {
    const found = await prisma.agentSeat.findUniqueOrThrow({ where: { id } });
    const result = seats.seatRoom(found, found.ownerId ? await runnerOf(found.ownerId) : null, now);
    return [result.kind, result.kind === 'room' ? result.room : result.reason];
  };

  const dev = await seat('dev', 'developer', person, { byRunner: true });
  const sec = await seat('sec', 'security', person, { byRunner: true });
  const rev = await seat('rev', 'reviewer', other, { byRunner: true });
  const hand = await seat('hand', 'developer', person);
  const lone = await seat('lone', 'developer', owner, { byRunner: true });
  const gone = await seat('gone', 'reviewer', person, { byRunner: true });
  await seats.retireSeat({ workspaceId: 'w', actorId: owner, seatId: gone.id });
  // The same person's seat in another workspace, which a runner admitted in `w` does not run.
  const elsewhere = (await seats.createSeat({ workspaceId: 'w2', actorId: owner, projectId: B, role: 'developer', ownerId: person, name: 'far', expiresInDays: 30, byRunner: true })).seat;
  const mac = await runner('mac', person), theirs = await runner('their-mac', other);
  let have;

  await t.test('a runner that sends none of the new fields is answered as before and changes nothing', async () => {
    const [status, answer] = await ask(mac, { have: [] });
    assert.equal(status, 200, JSON.stringify(answer));
    assert.deepEqual(Object.keys(answer), ['runner', 'seats']);
    assert.deepEqual(answer.seats.map(found => found.name), ['dev', 'sec']);
    assert.deepEqual(Object.keys(answer.seats[0]).sort(), ['expiresAt', 'id', 'name', 'project', 'role', 'token', 'tokenId']);
    have = answer.seats.map(found => found.tokenId);
    assert.deepEqual(await row(dev.id), { room: null, roomProgram: null, roomAt: null });
    assert.equal((await runnerOf(person)).state, null);
    // The runner is seen and reports nothing: its seats are unknown, which is today's behaviour.
    assert.deepEqual(await read(dev.id), ['unknown', 'no figure was reported']);
    const found = await prisma.agentSeat.findUniqueOrThrow({ where: { id: dev.id } });
    const seen = await runnerOf(person);
    for (const figure of [{ room: null, roomAt: null }, { room: 50, roomAt: new Date(Date.now() - 16 * MINUTE) }]) {
      for (const state of [null, 'working']) {
        const result = seats.seatRoom({ ...found, ...figure }, { ...seen, state });
        assert.equal(result.kind, 'unknown');
        assert.equal(result.live, state === 'working' ? true : undefined);
      }
    }
  });

  await t.test('a figure is stored with the time it arrived, and reads as a number', async () => {
    const before = Date.now();
    const [status, answer] = await ask(mac, { have, state: 'working', rooms: [{ seat: dev.id, room: 60, program: '  Claude Code ' }] });
    assert.equal(status, 200, JSON.stringify(answer));
    assert.deepEqual(Object.keys(answer), ['runner', 'seats'], 'nothing was refused, so the answer is as before');
    const stored = await row(dev.id);
    assert.deepEqual([stored.room, stored.roomProgram], [60, 'Claude Code']);
    assert.ok(stored.roomAt.getTime() >= before && stored.roomAt.getTime() <= Date.now(), 'the server\'s time, not one the runner sent');
    assert.equal((await runnerOf(person)).state, 'working');
    const found = await prisma.agentSeat.findUniqueOrThrow({ where: { id: dev.id } });
    const result = seats.seatRoom(found, await runnerOf(person));
    assert.deepEqual({ ...result }, { kind: 'room', room: 60, program: 'Claude Code', at: stored.roomAt });
    // The other seat of the same runner got no figure.
    assert.deepEqual(await read(sec.id), ['unknown', 'no figure was reported']);
    // The lowest and the highest figure are taken.
    assert.equal((await ask(mac, { have, rooms: [{ seat: sec.id, room: 100, program: 'Codex' }] }))[0], 200);
    assert.deepEqual(await read(sec.id), ['room', 100]);
  });

  await t.test('a call without the new fields keeps the figure, its time and the runner\'s state', async () => {
    const stored = await row(dev.id);
    assert.equal((await ask(mac, { have }))[0], 200);
    assert.deepEqual(await row(dev.id), stored);
    assert.equal((await runnerOf(person)).state, 'working');
  });

  await t.test('a figure older than 15 minutes is unknown', async () => {
    const { roomAt } = await row(dev.id);
    assert.equal(seats.ROOM_FRESH_MS, 15 * MINUTE);
    // The clock is the reader's: the runner stays seen, the figure ages.
    const at = async age => {
      const found = await prisma.agentSeat.findUniqueOrThrow({ where: { id: dev.id } });
      const result = seats.seatRoom(found, { state: 'working', lastSeenAt: new Date(roomAt.getTime() + age) }, new Date(roomAt.getTime() + age));
      return [result.kind, result.kind === 'room' ? result.room : result.reason];
    };
    assert.deepEqual(await at(15 * MINUTE - 1), ['room', 60]);
    assert.deepEqual(await at(15 * MINUTE), ['unknown', 'the figure is older than 15 minutes']);
    // And with the time as it is stored.
    await prisma.agentSeat.update({ where: { id: dev.id }, data: { roomAt: new Date(Date.now() - 14 * MINUTE) } });
    assert.deepEqual(await read(dev.id), ['room', 60]);
    await prisma.agentSeat.update({ where: { id: dev.id }, data: { roomAt: new Date(Date.now() - 15 * MINUTE) } });
    assert.deepEqual(await read(dev.id), ['unknown', 'the figure is older than 15 minutes']);
    // The next report makes it a number again.
    await ask(mac, { have, rooms: [{ seat: dev.id, room: 45, program: 'Claude Code' }] });
    assert.deepEqual(await read(dev.id), ['room', 45]);
  });

  await t.test('no room, with the reason: its runner reports no room, the runner is paused, its disk is full, it is offline, or none is connected', async () => {
    await ask(mac, { have, rooms: [{ seat: dev.id, room: 0, program: 'Claude Code' }] });
    assert.deepEqual(await read(dev.id), ['no_room', 'its runner reports no room']);
    await ask(mac, { have, state: 'paused', rooms: [{ seat: dev.id, room: 45, program: 'Claude Code' }] });
    assert.deepEqual(await read(dev.id), ['no_room', 'the runner is paused']);
    // The state is the runner's, so it counts for each of its seats, and for one whose figure is old or missing too.
    assert.deepEqual(await read(sec.id), ['no_room', 'the runner is paused']);
    await prisma.agentSeat.update({ where: { id: sec.id }, data: { roomAt: new Date(Date.now() - 20 * MINUTE) } });
    assert.deepEqual(await read(sec.id), ['no_room', 'the runner is paused']);
    await ask(mac, { have, state: 'disk_full' });
    assert.deepEqual(await read(dev.id), ['no_room', 'the runner\'s disk is full']);
    await ask(mac, { have, state: 'working' });
    assert.deepEqual(await read(dev.id), ['room', 45]);
    assert.deepEqual(await read(sec.id), ['unknown', 'the figure is older than 15 minutes']);

    // Not seen for as long as a seat counts as idle: the one threshold, not a second one.
    assert.equal(seats.IDLE_MS, 10 * MINUTE);
    const { id, lastSeenAt } = await runnerOf(person);
    await prisma.agentRunner.update({ where: { id }, data: { lastSeenAt: new Date(Date.now() - 10 * MINUTE) } });
    assert.deepEqual(await read(dev.id), ['no_room', 'the runner is offline']);
    await prisma.agentRunner.update({ where: { id }, data: { lastSeenAt: new Date(Date.now() - 9 * MINUTE) } });
    assert.deepEqual(await read(dev.id), ['room', 45]);
    // Admitted and never asked.
    await prisma.agentRunner.update({ where: { id }, data: { lastSeenAt: null } });
    assert.deepEqual(await read(dev.id), ['no_room', 'the runner is offline']);
    await prisma.agentRunner.update({ where: { id }, data: { lastSeenAt } });

    // A seat for a runner whose person has connected none.
    assert.deepEqual(await read(lone.id), ['no_room', 'no runner is connected']);
    // A seat run by hand has no runner to report for it: unknown, as before.
    assert.deepEqual(await read(hand.id), ['unknown', 'the seat is run by hand']);
  });

  await t.test('a runner sets figures only for the seats it runs: any other is refused by id and not stored', async () => {
    const mine = await row(dev.id);
    const others = [rev.id, hand.id, gone.id, elsewhere.id, 'cnosuchseat1'];
    const [status, answer] = await ask(mac, { have, rooms: [...others, dev.id].map(id => ({ seat: id, room: 77, program: 'Claude Code' })) });
    assert.equal(status, 200, JSON.stringify(answer));
    assert.deepEqual(answer.refused, others, 'another person\'s seat, a seat run by hand, a retired seat, a seat in another workspace and no seat at all read the same');
    assert.deepEqual(answer.seats.map(found => found.name), ['dev', 'sec'], 'the rest of the answer is as before');
    for (const id of others.slice(0, 4)) assert.deepEqual(await row(id), { room: null, roomProgram: null, roomAt: null });
    // Its own seat in the same call is stored.
    assert.equal((await row(dev.id)).room, 77);
    assert.ok((await row(dev.id)).roomAt >= mine.roomAt);
    // The other person's runner sets its own seat, and not this one.
    const [, their] = await ask(theirs, { have: [], state: 'working', rooms: [{ seat: rev.id, room: 30, program: 'Codex' }, { seat: dev.id, room: 1, program: 'Codex' }] });
    assert.deepEqual(their.refused, [dev.id]);
    assert.deepEqual(await read(rev.id), ['room', 30]);
    assert.deepEqual(await read(dev.id), ['room', 77]);
    // Its state is its own too.
    await ask(theirs, { have: their.seats.map(found => found.tokenId), state: 'paused' });
    assert.deepEqual([(await runnerOf(person)).state, (await runnerOf(other)).state], ['working', 'paused']);
    assert.deepEqual(await read(dev.id), ['room', 77]);
  });

  const duringRead = async (change, sent) => {
    const transact = prisma.$transaction;
    prisma.$transaction = async (...args) => {
      const result = await transact.apply(prisma, args);
      if (result?.seats?.some(seat => seat.ownerId === person)) {
        prisma.$transaction = transact;
        await change();
      }
      return result;
    };
    try { return await ask(mac, sent); } finally { prisma.$transaction = transact; }
  };

  await t.test('a seat retired since the runner last asked is refused by id, and the call still answers', async () => {
    const leaving = await seat('leaving', 'reviewer', person, { byRunner: true });
    const [, first] = await ask(mac, { have, rooms: [{ seat: leaving.id, room: 50, program: 'Codex' }] });
    assert.equal(first.refused, undefined);
    const held = [...have, first.seats.find(found => found.id === leaving.id).tokenId];
    const stored = await row(leaving.id);
    // Retired between the ask's read of the runner's seats and the storing of the figure.
    const racing = await duringRead(() => prisma.agentSeat.update({ where: { id: leaving.id }, data: { retiredAt: new Date() } }),
      { have: held, rooms: [{ seat: leaving.id, room: 10, program: 'Codex' }, { seat: dev.id, room: 77, program: 'Claude Code' }] });
    assert.deepEqual([racing[0], racing[1].refused], [200, [leaving.id]]);
    assert.deepEqual(await row(leaving.id), stored);
    // The next ask no longer lists the seat, which is how the runner learns it is gone; its figure is still refused.
    const [status, answer] = await ask(mac, { have, rooms: [{ seat: leaving.id, room: 10, program: 'Codex' }] });
    assert.deepEqual([status, answer.refused, answer.seats.map(found => found.name)], [200, [leaving.id], ['dev', 'sec']]);
    assert.deepEqual(await row(leaving.id), stored);
  });

  await t.test('a seat whose project is archived takes no figure, also when it is archived while the call runs', async () => {
    const stored = await row(dev.id);
    const sent = { have, rooms: [{ seat: dev.id, room: 3, program: 'Codex' }] };
    // Archived between the ask's read of the runner's seats and the storing of the figure.
    const racing = await duringRead(() => prisma.project.update({ where: { id: A }, data: { isArchived: true } }), sent);
    assert.deepEqual([racing[0], racing[1].refused], [200, [dev.id]]);
    assert.deepEqual(await row(dev.id), stored);
    // Archived before the call: the seat is not listed, and its figure is refused the same way.
    const [status, answer] = await ask(mac, sent);
    assert.deepEqual([status, answer.refused, answer.seats], [200, [dev.id], []]);
    assert.deepEqual(await row(dev.id), stored);
    await prisma.project.update({ where: { id: A }, data: { isArchived: false } });
    assert.equal((await ask(mac, sent))[1].refused, undefined);
    assert.equal((await row(dev.id)).room, 3);
    await ask(mac, { have, rooms: [{ seat: dev.id, room: 77, program: 'Claude Code' }] });
  });

  await t.test('a value outside the contract is refused as invalid_request, and nothing of the call is stored', async () => {
    const stored = await row(dev.id), state = (await runnerOf(person)).state;
    const figure = extra => ({ have, state: 'paused', rooms: [{ seat: dev.id, room: 5, program: 'Claude Code', ...extra }] });
    const invalid = [
      figure({ room: -1 }), figure({ room: 101 }), figure({ room: 60.5 }), figure({ room: '60' }), figure({ room: null }), figure({ room: undefined }),
      figure({ program: '' }), figure({ program: '   ' }), figure({ program: 'x'.repeat(65) }), figure({ program: 'Claude\nCode' }), figure({ program: 'Cläude' }),
      figure({ program: 7 }), figure({ program: undefined }), figure({ seat: '' }), figure({ seat: undefined }), figure({ plan: 'max' }),
      { have, state: 'sleeping' }, { have, state: '' }, { have, state: null }, { have, state: ['working'] },
      { have, rooms: { seat: dev.id, room: 5, program: 'Claude Code' } }, { have, rooms: [5] }, { have, login: 'someone@example.test' },
      // A seat is named once: two figures for one seat have no order.
      { have, state: 'paused', rooms: [{ seat: dev.id, room: 5, program: 'Claude Code' }, { seat: dev.id, room: 6, program: 'Claude Code' }] },
    ];
    for (const sent of invalid) {
      const [status, answer] = await ask(mac, sent);
      assert.deepEqual([status, answer.error, typeof answer.error_description], [400, 'invalid_request', 'string'], JSON.stringify(sent));
    }
    assert.deepEqual(await row(dev.id), stored);
    assert.equal((await runnerOf(person)).state, state);
    // A credential that is not accepted stores nothing either.
    assert.equal((await ask('collab_rc_unknown', { have: [], state: 'paused', rooms: [{ seat: dev.id, room: 5, program: 'Claude Code' }] }))[0], 401);
    assert.deepEqual(await row(dev.id), stored);
  });

  await t.test('reports recheck authorization and write the supplied state after a stale read', async () => {
    const current = await runnerOf(person);
    const sent = { have, state: 'working', rooms: [{ seat: dev.id, room: 12, program: 'Codex' }] };
    assert.equal((await duringRead(() => prisma.agentRunner.update({ where: { id: current.id }, data: { state: 'paused' } }), sent))[0], 200);
    assert.equal((await runnerOf(person)).state, 'working');

    const stored = await row(dev.id);
    const member = await prisma.workspaceMember.findFirstOrThrow({ where: { workspaceId: 'w', userId: person } });
    const denied = { ...sent, state: 'paused' };
    assert.equal((await duringRead(() => prisma.workspaceMember.update({ where: { id: member.id }, data: { status: false } }), denied))[0], 401);
    assert.deepEqual(await row(dev.id), stored);
    assert.equal((await runnerOf(person)).state, 'working');
    await prisma.workspaceMember.update({ where: { id: member.id }, data: { status: true } });

    assert.equal((await duringRead(() => runners.removeRunner({ workspaceId: 'w', actorId: person, runnerId: current.id }), denied))[0], 401);
    assert.deepEqual(await row(dev.id), stored);
    assert.equal((await prisma.agentRunner.findUniqueOrThrow({ where: { id: current.id } })).state, 'working');
  });

  await t.test('a seat made again starts with no figure: the one it had was reported for another person\'s runner', async () => {
    assert.equal((await row(rev.id)).room, 30);
    await seats.retireSeat({ workspaceId: 'w', actorId: owner, seatId: rev.id });
    assert.equal((await row(rev.id)).room, 30, 'a retired seat is read by nobody, so nothing is cleared for it');
    const again = await seat('rev', 'reviewer', person, { byRunner: true });
    assert.deepEqual([again.id, again.ownerId, await row(rev.id)], [rev.id, person, { room: null, roomProgram: null, roomAt: null }]);
    // Asking again for the seat as it is gives it a further token and keeps its figure.
    await prisma.agentSeat.update({ where: { id: hand.id }, data: { room: 20, roomProgram: 'Codex', roomAt: new Date() } });
    await seat('hand', 'developer', person);
    assert.equal((await row(hand.id)).room, 20);
  });

  const personal = await runner('laptop', owner);
  const laptop = await runnerOf(owner);
  const listed = async () => (await seats.seatsWithRoom(prisma, A)).find(s => s.id === lone.id);
  const report = async (credential, room, state = 'working') => {
    const runnerId = credential === personal ? laptop.id : pool.id;
    const have = (await prisma.appToken.findMany({ where: { runnerId, isRevoked: false } })).map(token => token.id);
    return runners.fetchSeats(credential, have, { state, rooms: [{ seat: lone.id, room, program: credential === personal ? 'local' : 'shared' }] });
  };
  await t.test("room per runner: a seat with only its owner's runner reads exactly as before", async () => {
    await report(personal, 45);
    assert.deepEqual(await read(lone.id), ['room', 45]);
    assert.equal((await listed()).room.runner?.id, laptop.id);
  });

  await t.test('room per runner: a legacy zero keeps its movement deadline before the first per-runner report', async () => {
    await report(personal, 0);
    await prisma.agentSeatRoom.deleteMany({ where: { seatId: lone.id } });
    const since = new Date(Date.now() - 12 * MINUTE);
    await prisma.appAuditLog.updateMany({ where: { actorId: lone.userId, action: 'agent_seat.no_room' }, data: { createdAt: since } });
    assert.equal((await listed()).room.kind, 'no_room');
    assert.deepEqual(await seats.noRoomDue(prisma, lone), new Date(since.getTime() + seats.NO_ROOM_MOVE_MS));
  });

  await t.test('a paused account cannot outrank an active peer with a stale zero or a cached figure', async () => {
    const where = { userId: lone.userId, workspaceId: 'w' };
    for (const room of [0, 80]) {
      await report(personal, room);
      if (room) await runners.renewRunnerTokens({ workspaceId: 'w', actorId: owner, runnerId: laptop.id });
      else await prisma.agentSeat.update({ where: { id: lone.id }, data: { roomAt: new Date(Date.now() - 16 * MINUTE) } });
      await prisma.workspaceMember.updateMany({ where, data: { status: false } });
      try {
        const paused = { ...await listed(), isDefault: true };
        const peer = { openRuns: paused.openRuns, isDefault: false, room: { kind: 'room', room: 60 } };
        assert.equal(seats.byRoom([paused, peer])[0], peer);
        assert.equal(paused.room.kind, 'no_room');
        const rows = await seats.runnerRooms(prisma, [lone.id], new Date());
        if (room) assert.equal(seats.seatRoom({ byRunner: true }, rows.get(lone.id)).room, room);
        assert.equal((await row(lone.id)).room, room);
      } finally { await prisma.workspaceMember.updateMany({ where, data: { status: true } }); }
    }
  });

  await t.test("room per runner: renewing the only owner's tokens preserves room and movement deadlines", async () => {
    const renew = () => runners.renewRunnerTokens({ workspaceId: 'w', actorId: owner, runnerId: laptop.id });
    await report(personal, 45);
    await renew();
    assert.deepEqual([(await listed()).room.room, (await row(lone.id)).room, await seats.noRoomDue(prisma, lone)], [45, 45, null]);
    assert.equal((await runners.seatRunners(prisma, [lone.id])).get(lone.id).length, 0);

    await report(personal, 0);
    const due = await seats.noRoomDue(prisma, lone);
    assert.ok(due);
    await renew();
    assert.deepEqual(await seats.noRoomDue(prisma, lone), due);
  });

  await t.test('room per runner: the personal reading survives a pause and a company token holder leaving without reporting', async () => {
    await report(personal, 45);
    const temporary = await runners.startPairing('temporary');
    await runners.admitRunner({ workspaceId: 'w', actorId: owner, code: temporary.code, kind: 'company' });
    await runners.fetchSeats(temporary.credential, []);
    const have = (await prisma.appToken.findMany({ where: { runnerId: laptop.id, isRevoked: false } })).map(token => token.id);
    await runners.fetchSeats(personal, have, { state: 'paused' });
    await runners.runnerGoodbye(temporary.credential);
    await runners.fetchSeats(personal, have, { state: 'working' });
    assert.equal((await row(lone.id)).room, 45);
    assert.equal((await listed()).room.room, 45);
  });

  const pairing = await runners.startPairing('pool');
  const { runner: pool } = await runners.admitRunner({ workspaceId: 'w', actorId: owner, code: pairing.code, kind: 'company' });
  const company = pairing.credential;
  const where = { seatId: lone.id, runnerId: pool.id };
  const spell = async () => (await prisma.appAuditLog.findFirst({ where: { actorId: lone.userId,
    action: { in: ['agent_seat.no_room', 'agent_seat.room_back'] } }, orderBy: { createdAt: 'desc' } }))?.action;
  await t.test("room per runner: each runner's figure is kept, and the seat's room is the largest fresh one from a working runner that holds its token", async () => {
    await report(personal, 0);
    await report(company, 90);
    const stored = await row(lone.id);
    assert.deepEqual([stored.room, stored.roomProgram], [90, 'shared']);
    const best = (await listed()).room;
    assert.deepEqual([best.room, best.at, best.runner.id, best.runner.kind, best.runner.name], [90, stored.roomAt, pool.id, 'company', 'pool']);
    await report(personal, 40);
    await report(company, 10);
    assert.equal((await row(lone.id)).room, 40);
    assert.equal((await listed()).room.runner.id, laptop.id);
    const figures = await prisma.agentSeatRoom.findMany({ where: { seatId: lone.id }, orderBy: { room: 'asc' } });
    assert.deepEqual(figures.map(r => [r.runnerId, r.room]), [[pool.id, 10], [laptop.id, 40]]);
  });

  await t.test("room per runner: the owner's runner at 0 or paused does not open a no-room spell while the company runner has room", async () => {
    await report(company, 90);
    await prisma.agentSeatRoom.updateMany({ where, data: { at: new Date(Date.now() - 5 * MINUTE) } });
    for (const state of ['working', 'paused']) {
      await report(personal, 0, state);
      assert.notEqual(await spell(), 'agent_seat.no_room');
      assert.equal(await seats.noRoomDue(prisma, lone), null);
      const found = await listed();
      assert.equal(found.room.room, 90);
      assert.equal(seats.byRoom([{ ...found, id: 'another', room: { kind: 'room', room: 80 } }, found])[0].id, lone.id);
    }
    await prisma.agentRunner.update({ where: { id: laptop.id }, data: { lastSeenAt: null } });
    assert.equal(await seats.noRoomDue(prisma, lone), null);
  });

  await t.test('room per runner: each seat lists token states and figures separately', async () => {
    await report(personal, 20);
    await runners.fetchSeats(company, []);
    await prisma.appToken.updateMany({ where: { runnerId: pool.id, userId: dev.userId }, data: { tokenExpiresAt: new Date(0) } });
    const map = await runners.seatRunners(prisma, [lone.id, dev.id]);
    const states = id => Array.from(map.get(id), r => [r.name, r.tokenState, r.room.room]).sort();
    assert.deepEqual(states(lone.id), [['laptop', 'held', 20], ['pool', 'renewing', 90]]);
    assert.deepEqual(states(dev.id), [['pool', 'expired', undefined]]);
  });

  await t.test('room per runner: renewing a paused company runner preserves an ongoing pause deadline', async () => {
    await report(personal, 45, 'paused');
    await report(company, 90, 'paused');
    const due = await seats.noRoomDue(prisma, lone);
    assert.ok(due);
    await runners.renewRunnerTokens({ workspaceId: 'w', actorId: owner, runnerId: pool.id });
    assert.deepEqual(await seats.noRoomDue(prisma, lone), due);
  });

  await t.test("room per runner: a tokenless company's report does not interrupt personal renewal", async () => {
    await report(personal, 45);
    await report(company, 90);
    await runners.renewRunnerTokens({ workspaceId: 'w', actorId: owner, runnerId: pool.id });
    await runners.renewRunnerTokens({ workspaceId: 'w', actorId: owner, runnerId: laptop.id });
    assert.deepEqual([(await listed()).room.room, (await row(lone.id)).room, await seats.noRoomDue(prisma, lone)], [45, 45, null]);
  });

  await t.test("room per runner: an expired company token stays listed without interrupting personal renewal", async () => {
    await report(personal, 45);
    await report(company, 90);
    await prisma.appToken.updateMany({ where: { runnerId: pool.id, userId: lone.userId }, data: { tokenExpiresAt: new Date(0) } });
    await runners.renewRunnerTokens({ workspaceId: 'w', actorId: owner, runnerId: laptop.id });
    const holders = (await runners.seatRunners(prisma, [lone.id])).get(lone.id);
    assert.deepEqual(Array.from(holders, r => [r.runnerId, r.tokenState]), [[pool.id, 'expired']]);
    const reading = (await listed()).room;
    assert.deepEqual([reading.room, reading.runner?.id, (await row(lone.id)).room, await seats.noRoomDue(prisma, lone)],
      [45, laptop.id, 45, null]);
  });

  await t.test("room per runner: the spell opens when no runner has room, and a removed, stale or tokenless runner's figure is not counted", async () => {
    await report(company, 0);
    await report(personal, 0);
    assert.equal(await spell(), 'agent_seat.no_room');
    await report(company, 30);
    assert.equal(await spell(), 'agent_seat.room_back');
    await report(personal, 25);
    await report(company, 90);
    await prisma.agentSeatRoom.updateMany({ where, data: { at: new Date(Date.now() - 16 * MINUTE) } });
    assert.equal((await listed()).room.room, 25);
    await report(company, 90);
    const tokens = { runnerId: pool.id, userId: lone.userId };
    for (const data of [{ tokenExpiresAt: new Date(0) }, { isRevoked: true }]) {
      await prisma.appToken.updateMany({ where: tokens, data });
      assert.equal((await listed()).room.room, 25);
      await report(company, 90);
      assert.equal((await listed()).room.room, 90);
    }
    await runners.removeRunner({ workspaceId: 'w', actorId: owner, runnerId: pool.id });
    assert.equal((await listed()).room.room, 25);
    assert.equal((await row(lone.id)).room, 25);
  });

  await t.test("room per runner: a removed company's report does not interrupt personal renewal", async () => {
    await report(personal, 45);
    await runners.renewRunnerTokens({ workspaceId: 'w', actorId: owner, runnerId: laptop.id });
    assert.deepEqual([(await listed()).room.room, (await row(lone.id)).room, await seats.noRoomDue(prisma, lone)], [45, 45, null]);
  });

  await t.test("room per runner: replacing the owner's laptop preserves the new reading through renewal", async () => {
    const fresh = await seat('replacement', 'developer', owner, { byRunner: true });
    const submit = (credential, room) => runners.fetchSeats(credential, [], {
      state: 'working', rooms: [{ seat: fresh.id, room, program: 'local' }],
    });
    await submit(personal, 90);
    const replacement = await runner('new-laptop', owner);
    const current = await runnerOf(owner);
    await submit(replacement, 45);
    await runners.renewRunnerTokens({ workspaceId: 'w', actorId: owner, runnerId: current.id });
    const reading = (await seats.seatsWithRoom(prisma, A)).find(s => s.id === fresh.id).room;
    assert.deepEqual([reading.room, reading.runner?.id, (await row(fresh.id)).room, await seats.noRoomDue(prisma, fresh)],
      [45, current.id, 45, null]);
  });
});

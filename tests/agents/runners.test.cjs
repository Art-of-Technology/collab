const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { PrismaClient } = require('@prisma/client');
const { load } = require('../security/helpers.cjs');
const { seatsDatabase } = require('./seats-db.cjs');

// Token-facing routes accept only cuid-shaped ids.
const owner = 'cowner00001', person = 'cperson0001', other = 'cother00001', stranger = 'cstranger01';
const A = 'cprojecta001';
const scopes = ['issues:read', 'issues:write', 'user:read'];

let db;
after(() => db?.stop());

test('runners: a runner is admitted by its code and fetches the tokens of its person\'s seats, and nothing else', async t => {
  db = await seatsDatabase(async prisma => {
    await prisma.user.createMany({ data: [owner, person, other, stranger].map(id => ({ id, name: id, email: `${id}@example.test` })) });
    await prisma.workspace.create({ data: { id: 'w', name: 'w', slug: 'w', ownerId: owner } });
    await prisma.workspace.create({ data: { id: 'elsewhere', name: 'elsewhere', slug: 'elsewhere', ownerId: stranger } });
    await prisma.workspaceMember.createMany({ data: [person, other].map(userId => ({ workspaceId: 'w', userId })) });
    await prisma.project.create({ data: { id: A, workspaceId: 'w', name: A, slug: A, issuePrefix: 'AA' } });
    await prisma.app.create({ data: { id: 'agent-app', name: 'collab-agent', slug: 'collab-agent', publisherId: 'system', status: 'PUBLISHED', visibility: 'PRIVATE', isSystemApp: true,
      scopes: { create: scopes.map(scope => ({ scope })) } } });
  });
  const { prisma } = db;

  // Tokens are stored readable here: runners are under test, not encryption.
  const crypto = { encryptToken: async value => Buffer.from(value), decryptToken: async data => Buffer.from(data).toString(), getEncryptionKey: () => {} };
  const zod = require('zod');
  const response = { NextResponse: Response };
  const globals = { console, URL, Date, Buffer, process: { env: { NEXTAUTH_URL: 'https://collab.test' } } };
  const handoffs = load('src/lib/agent-handoffs.ts', { 'node:crypto': require('node:crypto'), 'node:buffer': require('node:buffer'), zod,
    '@/lib/prisma': { prisma }, '@/lib/issue-finder': load('src/lib/issue-finder.ts', { '@/lib/prisma': { prisma } }), '@/lib/oauth-scopes': load('src/lib/oauth-scopes.ts') }, { Date });
  const loadTokens = clock => load('src/lib/agent-tokens.ts', { crypto: require('node:crypto'), '@/lib/prisma': { prisma }, '@/lib/apps/crypto': crypto }, { Buffer, Date: clock });
  const tokens = loadTokens(Date);
  const assignee = load('src/lib/issue-assignee.ts', { './agent-handoffs': handoffs });
  const seats = load('src/lib/agent-seats.ts', { '@/lib/prisma': { prisma }, '@/lib/agent-handoffs': handoffs, '@/lib/agent-tokens': tokens, '@/lib/issue-assignee': assignee }, { Date });
  const loadRunners = (clock, issuer = tokens, client = prisma) => load('src/lib/agent-runners.ts', { '@/lib/agent-seats': seats, crypto: require('node:crypto'), '@/lib/prisma': { prisma: client }, '@/lib/agent-handoffs': handoffs, '@/lib/agent-tokens': issuer }, { Date: clock });
  const runners = loadRunners(Date);
  const loadMiddleware = clock => load('src/lib/apps/auth-middleware.ts', { crypto: require('node:crypto'), 'next/server': response,
    '@/lib/apps/crypto': crypto, '@/lib/oauth-scopes': load('src/lib/oauth-scopes.ts'), '@/lib/post-access': load('src/lib/post-access.ts'),
    '@/lib/auth-error-diagnostics': load('src/lib/auth-error-diagnostics.ts'), '@/lib/prisma': { prisma } }, { ...globals, Date: clock });
  const middleware = loadMiddleware(Date);
  const http = load('src/lib/agent-handoff-http.ts', { zod, 'next/server': response, './agent-handoffs': handoffs }, globals);
  const deps = { zod, 'next/server': response, '@/lib/prisma': { prisma }, '@/lib/apps/auth-middleware': middleware, '@/lib/agent-seats': seats,
    '@/lib/agent-handoff-http': http, '@/lib/agent-runners': runners, '@/lib/auth-options': { authOptions: {} } };
  const seatsMe = load('src/app/api/apps/auth/seats/me/route.ts', deps, globals);
  const pairRoute = load('src/app/api/runner/pair/route.ts', deps, globals), fetchRoute = load('src/app/api/runner/seats/route.ts', deps, globals);
  const goodbyeRoute = load('src/app/api/runner/goodbye/route.ts', deps, globals);
  // The routes a signed-in person calls, as `signedIn`.
  let signedIn = null;
  const session = { '@/lib/request-session': { getServerSession: async () => signedIn && { user: { id: signedIn } } } };
  const admitRoute = load('src/app/api/workspaces/[workspaceId]/agent-runners/route.ts', { ...deps, ...session }, globals);
  const removeRoute = load('src/app/api/workspaces/[workspaceId]/agent-runners/[runnerId]/route.ts', { ...deps, ...session }, globals);
  const renewRoute = load('src/app/api/workspaces/[workspaceId]/agent-runners/[runnerId]/renew/route.ts', { ...deps, ...session }, globals);
  // Archiving a project is a person's own route, which reads its own session.
  const archiveRoute = load('src/app/api/projects/[projectId]/archive/route.ts', { ...deps, '@/lib/post-access': load('src/lib/post-access.ts'),
    '@/lib/session': { getCurrentUser: async () => signedIn && { id: signedIn } } }, globals);

  // As Collab's own page sends it, unless a test says otherwise.
  const post = async (handler, bearer, sent, params = {}, headers = { 'Content-Type': 'application/json', Origin: 'https://collab.test' }) => {
    const reply = await handler(new Request('https://collab.test/api', { method: 'POST', headers: { ...headers, ...(bearer && { Authorization: `Bearer ${bearer}` }) }, body: JSON.stringify(sent) }),
      { params: Promise.resolve(params) });
    return [reply.status, await reply.json(), reply.headers.get('cache-control')];
  };
  /** What a runner's ask is answered with: [status, body]. */
  const ask = (credential, have = []) => post(fetchRoute.POST, credential, { have });
  /** What a token route answers this bearer. */
  const seatResponse = bearer => seatsMe.GET(new Request('https://collab.test/api', { headers: { Authorization: `Bearer ${bearer}` } }), { params: Promise.resolve({}) });
  const me = async bearer => (await seatResponse(bearer)).status;
  const refuses = (promise, code, status) => assert.rejects(promise, error => error.code === code && error.status === status, `expected ${code}`);
  const seat = (name, role, ownerId, extra = {}) => seats.createSeat({ workspaceId: 'w', actorId: owner, projectId: A, role, ownerId, name, expiresInDays: 30, ...extra });
  const pair = async name => {
    const [status, pairing] = await post(pairRoute.POST, null, { name });
    assert.equal(status, 200, name);
    return pairing;
  };
  const admit = (as, sent, workspaceId = 'w', headers) => { signedIn = as; return post(admitRoute.POST, null, sent, { workspaceId }, headers); };
  /** Until another session waits for a lock on this table. */
  const waitsFor = async table => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await prisma.$queryRaw`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE ${`%${table}%`} AND pid <> pg_backend_pid()`).length) return true;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    return false;
  };

  let mine, theirs, first;

  await t.test('a seat made for a runner has no token: none is returned, none is stored, and none can be made by hand', async () => {
    await refuses(seat('nobody', 'developer', null, { byRunner: true }), 'owner_required', 400);
    const made = await seat('dev', 'developer', person, { byRunner: true });
    assert.equal(made.token, null);
    assert.equal(made.seat.byRunner, true);
    mine = made.seat;
    theirs = (await seat('rev', 'reviewer', other, { byRunner: true })).seat;
    assert.equal(await prisma.appToken.count(), 0);
    // Under the seat's name, as a plain token and as a seat.
    assert.equal((await tokens.createAgentToken({ workspaceId: 'w', actorId: owner, name: 'Dev', access: 'write', expiresInDays: 30 })).error, 'runner_seat');
    assert.equal((await seat('dev', 'developer', person)).error, 'runner_seat');
    assert.equal(await prisma.appToken.count(), 0);
    assert.equal(await prisma.user.count({ where: { name: { in: ['dev', 'Dev'] } } }), 1, 'the name finds the seat\'s account, not a second one');
    // A seat run by hand is not given to a runner under the same name, and an account whose tokens a person saw is not either.
    const hand = await seat('hand', 'developer', person);
    assert.ok(hand.token.token);
    await refuses(seat('hand', 'developer', person, { byRunner: true }), 'seat_exists', 409);
    await seats.retireSeat({ workspaceId: 'w', actorId: owner, seatId: hand.seat.id });
    await refuses(seat('hand', 'developer', person, { byRunner: true }), 'tokens_exist', 409);
    const audit = JSON.stringify(await prisma.appAuditLog.findMany());
    assert.ok(!audit.includes('collab_at_') && !audit.includes('collab_rc_'));
  });

  await t.test('a pairing gives the runner its credential and a code; the credential fetches nothing until a person admits the code', async () => {
    const [status, started, cache] = await post(pairRoute.POST, null, { name: 'mac' });
    assert.equal(status, 200);
    assert.equal(cache, 'no-store');
    assert.match(started.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    assert.match(started.credential, /^collab_rc_/);
    first = started;
    const row = await prisma.agentRunner.findFirstOrThrow();
    assert.ok(!JSON.stringify(row).includes(started.credential), 'only the hash of the credential is stored');
    assert.deepEqual((await ask(started.credential)).slice(0, 2).map(part => part.error ?? part), [403, 'runner_pending']);
    assert.equal((await ask('collab_rc_unknown'))[0], 401);
    assert.equal((await post(fetchRoute.POST, null, { have: [] }))[0], 401);
    assert.equal((await post(pairRoute.POST, null, { name: '' }))[0], 400);
  });

  await t.test('a member admits a runner for themselves only; the owner for anyone; a code works once', async () => {
    assert.equal((await admit(null, { code: first.code }))[0], 401);
    // Only Collab's own page admits: another origin, no origin and a body that is not sent as JSON are refused, and the code is not used up.
    for (const headers of [{ 'Content-Type': 'application/json', Origin: 'https://other.example' }, { 'Content-Type': 'application/json' }, { 'Content-Type': 'text/plain', Origin: 'https://collab.test' }]) {
      assert.deepEqual((await admit(person, { code: first.code }, 'w', headers)).slice(0, 2).map(part => part.code ?? part), [403, 'same_origin']);
    }
    assert.equal(await prisma.agentRunner.count({ where: { workspaceId: { not: null } } }), 0);
    assert.equal((await admit(stranger, { code: first.code }))[0], 404, 'not a member of this workspace');
    assert.deepEqual((await admit(person, { code: first.code, ownerId: other })).slice(0, 2).map(part => part.code ?? part), [403, 'owner_only']);
    assert.equal((await admit(person, { code: 'AAAA-AAAA' }))[1].code, 'code_not_found');
    // As typed: lower case, a space for the dash.
    const [status, admitted] = await admit(person, { code: first.code.toLowerCase().replace('-', ' ') });
    assert.equal(status, 201, JSON.stringify(admitted));
    assert.deepEqual([admitted.runner.name, admitted.runner.ownerId, admitted.replaced], ['mac', person, []]);
    assert.equal((await admit(other, { code: first.code }))[1].code, 'code_not_found');
    // The owner admits one for someone else, but not for an agent's account or for someone outside the workspace.
    const second = await pair('their-mac');
    for (const ownerId of [mine.userId, stranger]) assert.equal((await admit(owner, { code: second.code, ownerId }))[1].code, 'owner_not_found');
    assert.equal((await admit(owner, { code: second.code, ownerId: other }))[0], 201);
    theirs.credential = second.credential;
  });

  await t.test('a runner is given the seats of its person, each with a token that works, and never another person\'s', async () => {
    const [status, answer, cache] = await ask(first.credential);
    assert.equal(status, 200, JSON.stringify(answer));
    assert.equal(cache, 'no-store');
    assert.deepEqual(answer.runner, { id: answer.runner.id, name: 'mac', workspaceId: 'w', ownerId: person });
    assert.equal(answer.seats.length, 1, 'not the seat of someone else, and not the retired one');
    const [got] = answer.seats;
    assert.deepEqual({ ...got, token: null, tokenId: null, expiresAt: null }, { id: mine.id, name: 'dev', role: 'developer', project: { id: A, name: A, issuePrefix: 'AA' }, token: null, tokenId: null, expiresAt: null });
    assert.match(got.token, /^collab_at_/);
    const days = (new Date(got.expiresAt) - Date.now()) / 86_400_000;
    assert.ok(days > 29.9 && days <= 30);
    assert.equal(await me(got.token), 200);
    mine.token = got;
    // The other person's runner gets the other person's seat.
    assert.deepEqual((await ask(theirs.credential))[1].seats.map(row => row.name), ['rev']);
    const audit = JSON.stringify(await prisma.appAuditLog.findMany());
    assert.ok(!audit.includes(got.token) && !audit.includes(first.credential));
  });

  await t.test('a runner credential does nothing else: a token route refuses it', async () => {
    assert.equal(await me(first.credential), 401);
  });

  await t.test('retirement that holds the seat row prevents a new runner token', async () => {
    const changing = (await seat('changing', 'security', person, { byRunner: true })).seat;
    let pending;
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "AgentSeat" WHERE "id" = ${changing.id} FOR UPDATE`;
      pending = ask(first.credential, [mine.token.tokenId]);
      const waiting = await waitsFor('AgentSeat');
      await tx.agentSeat.update({ where: { id: changing.id }, data: { retiredAt: new Date() } });
      assert.ok(waiting, 'the mint must wait for the seat row');
    }, { timeout: 10000 });
    const [, result] = await pending;
    const changed = result.seats.find(row => row.id === changing.id);
    assert.equal(changed.problem, 'seat_changed');
    assert.equal(changed.tokenId, null);
    assert.equal(await prisma.appToken.count({ where: { userId: changing.userId } }), 0);
  });

  await t.test('a token the runner holds is not sent again; a token ends when the runner uses the one that replaces it', async () => {
    const [, holding] = await ask(first.credential, [mine.token.tokenId, 'something-else']);
    assert.deepEqual(holding.seats.map(row => [row.tokenId, row.token]), [[mine.token.tokenId, undefined]]);
    assert.equal(await prisma.appToken.count({ where: { userId: mine.userId } }), 1);
    // Two asks that overlap, as when a slow one is sent again: whichever answer arrives last, the runner holds a token that works.
    const [[, one], [, two]] = await Promise.all([ask(first.credential), ask(first.credential)]);
    // In the order the server made them, which is not the order they were asked for.
    const made = (await prisma.appToken.findMany({ where: { id: { in: [one.seats[0].tokenId, two.seats[0].tokenId] } }, orderBy: { createdAt: 'asc' }, select: { id: true } })).map(row => row.id);
    const [older, newer] = made.map(id => [one.seats[0], two.seats[0]].find(row => row.tokenId === id));
    assert.notEqual(older.tokenId, newer.tokenId);
    assert.equal(await me(mine.token.token), 401, 'two newer tokens were made since: the first one ended');
    // Holding the older of the two changes nothing: the newer answer may still arrive.
    assert.equal((await ask(first.credential, [older.tokenId]))[1].seats[0].tokenId, older.tokenId);
    // Saying it holds the newer one ends nothing either: a token the runner never uses must leave the one it
    // replaces working, so the seat is not left without one.
    assert.deepEqual((await ask(first.credential, [older.tokenId, newer.tokenId]))[1].seats.map(row => [row.tokenId, row.token]), [[newer.tokenId, undefined]]);
    assert.equal(await me(older.token), 200);
    // The first request made with the newer one ends it.
    assert.equal(await me(newer.token), 200);
    assert.equal(await me(older.token), 401);
    // A runner that lost its file gets a new token; the lost one works until the new one is used.
    const [, again] = await ask(first.credential);
    assert.deepEqual([await me(newer.token), await me(again.seats[0].token)], [200, 200]);
    assert.equal(await me(newer.token), 401);
    // A token that ended while the seat's agent stayed on (as when another of its tokens still works) reads as one the runner does not hold.
    await prisma.appToken.update({ where: { id: again.seats[0].tokenId }, data: { isRevoked: true } });
    const [, renewed] = await ask(first.credential, [again.seats[0].tokenId]);
    assert.equal(await me(renewed.seats[0].token), 200);
    mine.token = renewed.seats[0];
  });

  await t.test('a token near its end is renewed on the next ask: the seat holds a working new token before the old one ends', async () => {
    const left = async days => {
      await prisma.appToken.update({ where: { id: mine.token.tokenId }, data: { tokenExpiresAt: new Date(Date.now() + days * 86_400_000) } });
      return (await ask(first.credential, [mine.token.tokenId]))[1].seats[0];
    };
    // Outside the window the ask is answered with the token the runner already holds.
    const kept = await left(8);
    assert.deepEqual([kept.tokenId, kept.token], [mine.token.tokenId, undefined]);
    // Inside it the ask carries a new token as well, and both work: the seat is never without a valid token.
    const renewed = await left(6);
    assert.notEqual(renewed.tokenId, mine.token.tokenId);
    assert.match(renewed.token, /^collab_at_/);
    const days = (new Date(renewed.expiresAt) - Date.now()) / 86_400_000;
    assert.ok(days > 29.9 && days <= 30, 'the new token lasts 30 days of its own');
    assert.equal(await prisma.appToken.count({ where: { userId: mine.userId, isRevoked: false } }), 2);
    // A renewal the runner does not pick up leaves the old token working, and the seat says so.
    const waiting = (await runners.runnerSeats(prisma, A)).find(row => row.name === 'dev');
    assert.equal(waiting.state, 'renewing');
    assert.equal(await me(mine.token.token), 200);
    assert.equal((await ask(first.credential, [mine.token.tokenId, renewed.tokenId]))[1].seats[0].tokenId, renewed.tokenId, 'the newest token it holds, with no third one made');
    assert.equal(await prisma.appToken.count({ where: { userId: mine.userId, isRevoked: false } }), 2);
    // A retry cannot tell whether the renewal was lost or is still on its way.
    const retry = (await ask(first.credential, [mine.token.tokenId]))[1].seats[0];
    assert.deepEqual([retry.tokenId, retry.problem], [mine.token.tokenId, undefined]);
    assert.ok(retry.token === undefined);
    assert.equal(await me(mine.token.token), 200);
    assert.equal(await me(renewed.token), 200);
    assert.equal(await me(mine.token.token), 401);
    assert.equal((await runners.runnerSeats(prisma, A)).find(row => row.name === 'dev').state, 'held');
    mine.token = renewed;
  });

  await t.test('a seat whose token ran out while its runner was away shows it, and its runner gets a new one when it comes back', async () => {
    await prisma.appToken.update({ where: { id: mine.token.tokenId }, data: { tokenExpiresAt: new Date(Date.now() - 1000) } });
    const row = (await runners.runnerSeats(prisma, A)).find(seat => seat.name === 'dev');
    assert.deepEqual([row.state, row.runner, row.fetchedAt], ['expired', null, null]);
    assert.equal(await me(mine.token.token), 401);
    // The runner comes back after the token ran out: it holds nothing usable, so it is given a new one.
    const back = (await ask(first.credential, [mine.token.tokenId]))[1].seats[0];
    assert.match(back.token, /^collab_at_/);
    assert.equal(await me(back.token), 200);
    assert.equal((await runners.runnerSeats(prisma, A)).find(seat => seat.name === 'dev').state, 'held');
    mine.token = back;
  });

  await t.test('a person sees per seat whether a runner fetched its token, and a runner is listed for its person and the owner', async () => {
    const third = await seat('sec', 'security', person, { byRunner: true });
    const states = await runners.runnerSeats(prisma, A);
    assert.deepEqual(states.map(row => [row.name, row.owner, row.runner, !!row.fetchedAt]), [['dev', person, 'mac', true], ['rev', other, 'their-mac', true], ['sec', person, null, false]]);
    const list = async as => { signedIn = as; return (await admitRoute.GET(new Request('https://collab.test/api'), { params: Promise.resolve({ workspaceId: 'w' }) })).json(); };
    assert.deepEqual((await list(person)).runners.map(row => [row.name, row.seats]), [['mac', 2]]);
    assert.deepEqual((await list(owner)).runners.map(row => [row.name, row.seats]).sort(), [['mac', 2], ['their-mac', 1]]);
    assert.equal((await list(stranger)).error, 'Workspace not found');
    await seats.retireSeat({ workspaceId: 'w', actorId: owner, seatId: third.seat.id });
  });

  await t.test('admitting another runner for the same person ends the one before, with the tokens it fetched', async () => {
    const next = await pair('new-mac');
    signedIn = person;
    const [status, admitted] = await post(admitRoute.POST, null, { code: next.code }, { workspaceId: 'w' });
    assert.equal(status, 201);
    assert.deepEqual(admitted.replaced, ['mac']);
    assert.equal((await ask(first.credential))[0], 401);
    assert.equal(await me(mine.token.token), 401);
    const [, answer] = await ask(next.credential);
    assert.equal(await me(answer.seats[0].token), 200);
    mine.token = answer.seats[0];
    mine.credential = next.credential;
    mine.runnerId = admitted.runner.id;
  });

  await t.test('a runner is removed by its person or the owner, not by another member; its credential and its tokens end', async () => {
    const remove = async (as, runnerId) => { signedIn = as; return (await removeRoute.DELETE(new Request('https://collab.test/api', { method: 'DELETE' }), { params: Promise.resolve({ workspaceId: 'w', runnerId }) })); };
    assert.equal((await remove(null, mine.runnerId)).status, 401);
    assert.equal((await remove(other, mine.runnerId)).status, 404);
    assert.equal((await ask(mine.credential, [mine.token.tokenId]))[0], 200);
    const removed = await remove(owner, mine.runnerId);
    assert.deepEqual([removed.status, await removed.json()], [200, { revokedTokens: 1 }]);
    assert.equal((await ask(mine.credential))[0], 401);
    assert.equal(await me(mine.token.token), 401);
    assert.equal((await remove(owner, mine.runnerId)).status, 404, 'already removed');
    assert.equal((await runners.runnerSeats(prisma, A)).find(row => row.name === 'dev').runner, null, 'the seat is back to no runner');
    // Their own.
    const { id } = await prisma.agentRunner.findFirstOrThrow({ where: { ownerId: other, removedAt: null } });
    assert.equal((await remove(other, id)).status, 200);
  });

  await t.test('a runner never switches a seat\'s agent back on: switched off or removed, the seat gets no token until a person makes it again', async () => {
    const key = { userId_workspaceId: { userId: mine.userId, workspaceId: 'w' } };
    const member = async () => (await prisma.workspaceMember.findUnique({ where: key, select: { status: true } }))?.status ?? null;
    const usable = () => prisma.appToken.count({ where: { userId: mine.userId, isRevoked: false, tokenExpiresAt: { gt: new Date() } } });
    /** The ask gives the seat a problem and no token, and the agent is as a person left it. */
    const stays = async (credential, left) => {
      const [status, answer] = await ask(credential);
      assert.equal(status, 200, JSON.stringify(answer));
      assert.deepEqual(answer.seats.map(row => [row.name, row.problem, row.tokenId, row.token]), [['dev', 'paused', null, undefined]]);
      assert.deepEqual([await member(), await usable()], [left, 0]);
    };
    const fetched = async credential => {
      const [, answer] = await ask(credential);
      assert.equal(await me(answer.seats[0].token), 200);
      return answer.seats[0];
    };
    const one = await pair('one');
    assert.equal((await admit(person, { code: one.code }))[0], 201);
    let held = await fetched(one.credential);

    for (const removed of [false, true]) {
      if (removed) await prisma.workspaceMember.delete({ where: key });
      else await prisma.workspaceMember.update({ where: key, data: { status: false } });
      await refuses(seat('dev', 'reviewer', person, { byRunner: true }), 'seat_exists', 409);
      assert.equal(await member(), removed ? null : false);
      assert.equal((await seat('dev', 'developer', person, { byRunner: true })).seat.id, mine.id);
      assert.equal(await member(), true);
      assert.equal(await me(held.token), 200);
    }

    // Someone who manages members switches the agent off; its person then replaces the runner, which revokes what it fetched.
    await prisma.workspaceMember.update({ where: key, data: { status: false } });
    assert.equal(await me(held.token), 403);
    const two = await pair('two');
    const [, admitted] = await admit(person, { code: two.code });
    assert.deepEqual(admitted.replaced, ['one']);
    await stays(two.credential, false);

    // Switched off, and the token runs out.
    await prisma.workspaceMember.update({ where: key, data: { status: true } });
    held = await fetched(two.credential);
    await prisma.workspaceMember.update({ where: key, data: { status: false } });
    await prisma.appToken.update({ where: { id: held.tokenId }, data: { tokenExpiresAt: new Date(Date.now() - 1000) } });
    await stays(two.credential, false);

    // Its last usable token revoked on the Agent tokens page, which switches the agent off; then removed from the workspace.
    await prisma.workspaceMember.update({ where: key, data: { status: true } });
    held = await fetched(two.credential);
    assert.equal(await tokens.revokeAgentToken({ workspaceId: 'w', actorId: owner, tokenId: held.tokenId }), true);
    await stays(two.credential, false);
    await prisma.workspaceMember.delete({ where: key });
    await stays(two.credential, null);

    // A person who manages agent tokens makes the seat again, and its runner fetches as before.
    assert.equal((await seat('dev', 'developer', person, { byRunner: true })).seat.id, mine.id);
    assert.equal(await member(), true);
    mine.token = await fetched(two.credential);
    mine.credential = two.credential;
    mine.runnerId = admitted.runner.id;
  });

  await t.test('retiring a seat leaves no token a runner fetched for it, and the runner is not given it again', async () => {
    const made = (await seat('again', 'security', person, { byRunner: true })).seat;
    const [, answer] = await ask(mine.credential, [mine.token.tokenId]);
    const got = answer.seats.find(row => row.id === made.id);
    assert.equal(await me(got.token), 200);
    const retired = await seats.retireSeat({ workspaceId: 'w', actorId: owner, seatId: made.id });
    assert.equal(retired.revokedTokens, 1);
    assert.equal(await me(got.token), 401, 'revoked, not only refused as a retired seat');
    assert.deepEqual((await ask(mine.credential, [mine.token.tokenId]))[1].seats.map(row => row.id), [mine.id], 'the retired seat is not listed any more');
    // Nothing is left to refuse the name to a seat made again by hand, for another owner.
    const again = await seat('again', 'security', other);
    assert.deepEqual([again.seat.id, again.seat.ownerId, again.seat.byRunner], [made.id, other, false]);
    assert.deepEqual([await me(got.token), await me(again.token.token)], [401, 200]);
  });

  await t.test('archiving a project leaves its runner seats no token, and they are not fetched again until it is back', async () => {
    const [, before] = await ask(mine.credential, [mine.token.tokenId]);
    assert.deepEqual(before.seats.map(row => row.id), [mine.id]);
    assert.equal(await me(mine.token.token), 200);
    const archive = async isArchived => {
      signedIn = owner;
      const reply = await archiveRoute.PATCH(new Request('https://collab.test/api', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ isArchived }) }),
        { params: Promise.resolve({ projectId: A }) });
      assert.equal(reply.status, 200, JSON.stringify(await reply.json()));
    };
    await archive(true);
    assert.equal(await me(mine.token.token), 401);
    assert.deepEqual((await ask(mine.credential))[1].seats, [], 'an archived project\'s seats are not the runner\'s to run');
    await archive(false);
    const back = (await ask(mine.credential))[1].seats[0];
    assert.equal(await me(back.token), 200);
    mine.token = back;
  });

  await t.test('a project archived while a token is being made leaves none behind', async () => {
    // Asked a moment ago, so the ask below only reads rows until it makes a token.
    assert.equal((await ask(mine.credential, [mine.token.tokenId]))[0], 200);
    let pending;
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "Project" WHERE "id" = ${A} FOR UPDATE`;
      // Holding nothing, so a token is made for the seat.
      pending = ask(mine.credential);
      const waiting = await waitsFor('Project');
      await tx.project.update({ where: { id: A }, data: { isArchived: true } });
      assert.ok(waiting, 'the mint must wait for the project row');
    }, { timeout: 10000 });
    const [status, answer] = await pending;
    assert.equal(status, 200, JSON.stringify(answer));
    assert.deepEqual(answer.seats.map(row => [row.problem, row.tokenId]), [['seat_changed', null]]);
    assert.equal(await prisma.appToken.count({ where: { userId: mine.userId, isRevoked: false, tokenExpiresAt: { gt: new Date() } } }), 1, 'only the token the runner already held');
    await prisma.project.update({ where: { id: A }, data: { isArchived: false } });
  });

  await t.test('the owner asks for a renewal now: what the runner fetched is revoked at once and it gets a new token on its next ask', async () => {
    const renew = async (as, runnerId, headers) => {
      signedIn = as;
      const reply = await renewRoute.POST(new Request('https://collab.test/api', { method: 'POST', headers: headers ?? { 'Content-Type': 'application/json', Origin: 'https://collab.test' } }),
        { params: Promise.resolve({ workspaceId: 'w', runnerId }) });
      return [reply.status, await reply.json()];
    };
    assert.equal((await renew(null, mine.runnerId))[0], 401);
    assert.equal((await renew(person, mine.runnerId, { 'Content-Type': 'application/json' }))[1].code, 'same_origin');
    assert.equal((await renew(other, mine.runnerId))[0], 404, 'not this person\'s runner');
    assert.equal(await me(mine.token.token), 200);
    assert.deepEqual(await renew(owner, mine.runnerId), [200, { revokedTokens: 1 }]);
    assert.equal(await me(mine.token.token), 401, 'the token that may have leaked stops at once');
    const row = (await runners.runnerSeats(prisma, A)).find(seat => seat.name === 'dev');
    assert.deepEqual([row.state, row.runner], [null, null], 'the seat waits for a runner to fetch again, as before the first fetch');
    // The runner itself is not ended by this: it asks on, and the seat is working again a minute later.
    const fresh = (await ask(mine.credential, [mine.token.tokenId]))[1].seats[0];
    assert.equal(await me(fresh.token), 200);
    assert.deepEqual(await renew(person, mine.runnerId), [200, { revokedTokens: 1 }], 'a person renews their own runner');
    mine.token = (await ask(mine.credential))[1].seats[0];
    assert.equal(await me(mine.token.token), 200);
  });

  await t.test('a runner says goodbye: its tokens are revoked at once and its credential is refused from then on', async () => {
    assert.equal((await post(goodbyeRoute.POST, 'collab_rc_unknown', {}))[0], 401);
    assert.equal((await post(goodbyeRoute.POST, null, {}))[0], 401);
    // A pairing nobody admitted is simply dropped, so its code cannot be typed afterwards.
    const waiting = await pair('going');
    assert.deepEqual((await post(goodbyeRoute.POST, waiting.credential, {})).slice(0, 2), [200, { revokedTokens: 0 }]);
    assert.equal((await admit(person, { code: waiting.code }))[1].code, 'code_not_found');
    assert.equal(await me(mine.token.token), 200);
    const [status, said, cache] = await post(goodbyeRoute.POST, mine.credential, {});
    assert.deepEqual([status, said, cache], [200, { revokedTokens: 1 }, 'no-store']);
    assert.equal(await me(mine.token.token), 401, 'the machine is deleted with the token on it: it stops now, not in 30 days');
    assert.equal((await ask(mine.credential))[0], 401);
    assert.equal((await post(goodbyeRoute.POST, mine.credential, {}))[0], 401, 'said once');
    assert.equal((await runners.runnerSeats(prisma, A)).find(seat => seat.name === 'dev').runner, null, 'its seats show no runner');
    const audit = await prisma.appAuditLog.findFirst({ where: { action: 'agent_runner.removed' }, orderBy: { createdAt: 'desc' } });
    assert.equal(audit.details.reason, 'goodbye');
    // The machine that comes back pairs again.
    const back = await pair('back');
    assert.equal((await admit(person, { code: back.code }))[0], 201);
    mine.credential = back.credential;
    mine.token = (await ask(back.credential))[1].seats[0];
    assert.equal(await me(mine.token.token), 200);
    mine.runnerId = (await prisma.agentRunner.findFirstOrThrow({ where: { name: 'back' } })).id;
  });

  await t.test('a runner removed while its token is being made gets none', async () => {
    // Asked a moment ago, so the ask below only reads the runner's row until it makes a token.
    assert.equal((await ask(mine.credential, [mine.token.tokenId]))[0], 200);
    const usable = () => prisma.appToken.count({ where: { runnerId: mine.runnerId, isRevoked: false } });
    const before = await usable();
    let pending;
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "AgentRunner" WHERE "id" = ${mine.runnerId} FOR UPDATE`;
      // Holding nothing, so a token is made for the seat.
      pending = ask(mine.credential);
      const waiting = await waitsFor('AgentRunner');
      await tx.agentRunner.update({ where: { id: mine.runnerId }, data: { removedAt: new Date() } });
      assert.ok(waiting, 'the mint must wait for the runner row');
    }, { timeout: 10000 });
    assert.equal((await pending)[0], 401);
    assert.equal(await usable(), before);
  });

  // A workspace of its own for the levels, with its id unlike its slug, and what its people do there.
  const primary = 'clvprimary1', lvOwner = 'clvowner001', lvAdmin = 'clvadmin001', lvMember = 'clvmember01', sysAdmin = 'clvsysadmin', offOwner = 'clvoffowner', sysOut = 'clvsysout01';
  const connect = async (as, ownerId) => {
    const { code, credential } = await pair(`${ownerId ?? as}-box`);
    const reply = await admit(as, { code, ownerId }, 'lv');
    if (reply[0] !== 201) assert.equal((await post(goodbyeRoute.POST, credential, {}))[0], 200);
    return reply;
  };
  const runnerOf = async ownerId => (await prisma.agentRunner.findFirstOrThrow({ where: { workspaceId: 'lv', ownerId, removedAt: null } })).id;
  const list = async as => { signedIn = as; const reply = await admitRoute.GET(new Request('https://collab.test/api'), { params: Promise.resolve({ workspaceId: 'lv' }) }); return [reply.status, await reply.json()]; };
  const renew = async (as, runnerId) => { signedIn = as; return (await renewRoute.POST(new Request('https://collab.test/api', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://collab.test' } }),
    { params: Promise.resolve({ workspaceId: 'lv', runnerId }) })).status; };
  const remove = async (as, runnerId) => { signedIn = as; return (await removeRoute.DELETE(new Request('https://collab.test/api', { method: 'DELETE' }), { params: Promise.resolve({ workspaceId: 'lv', runnerId }) })).status; };
  const page = load('src/lib/agents-page.ts', { '@/lib/prisma': { prisma }, '@/lib/post-access': load('src/lib/post-access.ts'), '@/lib/issue-finder': {},
    '@/lib/agent-runs': {}, '@/lib/agent-runners': runners, '@/lib/agent-seats': seats, '@/lib/permissions': {} }, { Date });

  await t.test('an Owner and the primary owner admit a runner for someone else, see everyone\'s, renew and remove anyone\'s; an Admin and a standard member only their own, and someone else\'s reads as absent', async () => {
    // One person per level: the primary owner, an Owner, an Admin, a standard member, a platform
    // admin who is an Admin there, a switched-off Owner, and a platform admin who is no member.
    await prisma.user.createMany({ data: [primary, lvOwner, lvAdmin, lvMember, sysAdmin, offOwner, sysOut].map(id => ({ id, name: id, email: `${id}@example.test`,
      ...([sysAdmin, sysOut].includes(id) && { role: 'SYSTEM_ADMIN' }) })) });
    await prisma.workspace.create({ data: { id: 'lv', name: 'lv', slug: 'lv-team', ownerId: primary } });
    await prisma.workspaceMember.createMany({ data: [[lvOwner, 'OWNER'], [lvAdmin, 'ADMIN'], [lvMember, 'MEMBER'], [sysAdmin, 'ADMIN'], [offOwner, 'OWNER', false]]
      .map(([userId, role, status = true]) => ({ workspaceId: 'lv', userId, role, status })) });

    // Everyone connects their own, as today.
    for (const as of [lvAdmin, lvMember, sysAdmin]) assert.equal((await connect(as))[0], 201, as);
    // Not for someone else below the Owner level, a platform admin included; a switched-off Owner is no member at all.
    for (const as of [lvAdmin, lvMember, sysAdmin]) assert.deepEqual((await connect(as, as === lvMember ? lvAdmin : lvMember)).slice(0, 2).map(part => part.code ?? part), [403, 'owner_only'], as);
    for (const as of [offOwner, sysOut]) assert.equal((await connect(as, lvMember))[0], 404, as);
    // An Owner and the primary owner connect one for someone else, and the person must still be an active member with an email.
    const [status, admitted] = await connect(lvOwner, lvMember);
    assert.equal(status, 201, JSON.stringify(admitted));
    assert.deepEqual(admitted.replaced, [`${lvMember}-box`]);
    for (const ownerId of [offOwner, sysOut]) assert.equal((await connect(lvOwner, ownerId))[1].code, 'owner_not_found');
    assert.equal((await connect(primary, lvOwner))[0], 201);
    const audit = await prisma.appAuditLog.findFirstOrThrow({ where: { workspaceId: 'lv', action: 'agent_runner.admitted', actorId: lvOwner } });
    assert.equal(audit.details.ownerId, lvMember);

    // An Owner and the primary owner see everyone's; the others their own; a switched-off Owner and an outsider nothing.
    const everyone = [`${lvAdmin}-box`, `${lvMember}-box`, `${sysAdmin}-box`, `${lvOwner}-box`].sort();
    for (const as of [lvOwner, primary]) {
      const [code, view] = await list(as);
      assert.deepEqual([code, view.owner, view.runners.map(row => row.name).sort()], [200, true, everyone], as);
      assert.ok(view.runners.every(row => row.seats === 0));
    }
    for (const as of [lvAdmin, lvMember, sysAdmin]) {
      const [code, view] = await list(as);
      assert.deepEqual([code, view.owner, view.runners.map(row => row.name)], [200, false, [`${as}-box`]], as);
    }
    for (const as of [offOwner, sysOut]) assert.deepEqual((await list(as))[0], 404, as);

    // Renewing and removing someone else's reads as absent below the Owner level.
    for (const as of [lvAdmin, sysAdmin, offOwner, sysOut]) {
      assert.equal(await renew(as, await runnerOf(lvMember)), 404, as);
      assert.equal(await remove(as, await runnerOf(lvMember)), 404, as);
    }
    assert.equal(await renew(lvMember, await runnerOf(lvAdmin)), 404);
    assert.equal(await remove(lvMember, await runnerOf(lvAdmin)), 404);
    assert.equal(await renew(lvOwner, await runnerOf(lvAdmin)), 200);
    assert.equal(await renew(primary, await runnerOf(lvMember)), 200);
    assert.equal(await renew(lvMember, await runnerOf(lvMember)), 200, 'their own');
    assert.equal(await prisma.appAuditLog.count({ where: { workspaceId: 'lv', action: 'agent_runner.renewed', actorId: { in: [lvOwner, primary, lvMember] } } }), 3);
    assert.equal(await remove(lvOwner, await runnerOf(lvAdmin)), 200);
    assert.equal(await remove(primary, await runnerOf(sysAdmin)), 200);
    assert.equal(await remove(lvMember, await runnerOf(lvMember)), 200, 'their own');
    assert.equal(await prisma.agentRunner.count({ where: { workspaceId: 'lv', removedAt: null } }), 1, `only ${lvOwner}'s is left`);

    // The Runners tab gives the people a runner can be connected for to an Owner and the primary owner only.
    // The viewer and the active members with an email, as today.
    const members = [lvAdmin, lvMember, lvOwner, sysAdmin];
    for (const as of [lvOwner, primary]) assert.deepEqual((await page.readRunnersTab(as, 'lv-team')).people.map(person => person.id).sort(), [...new Set([as, ...members])].sort(), as);
    for (const as of [lvAdmin, lvMember, sysAdmin]) assert.deepEqual((await page.readRunnersTab(as, 'lv-team')).people.length, 0, as);
    for (const as of [offOwner, sysOut]) assert.equal(await page.readRunnersTab(as, 'lv-team'), null, as);
  });

  await t.test('an Owner acts on runners of people below Owner only; the primary owner on everyone\'s; a person with no level counts as below', async () => {
    // A second Owner, a member who will be switched off, and the primary owner with a membership row of its own.
    const lvOwner2 = 'clvowner002', gone = 'clvgone0001';
    await prisma.user.createMany({ data: [lvOwner2, gone].map(id => ({ id, name: id, email: `${id}@example.test` })) });
    await prisma.workspaceMember.createMany({ data: [[lvOwner2, 'OWNER'], [gone, 'MEMBER'], [primary, 'OWNER']].map(([userId, role]) => ({ workspaceId: 'lv', userId, role })) });
    for (const as of [primary, lvOwner2, lvAdmin, lvMember, gone]) assert.equal((await connect(as))[0], 201, as);

    // Not upward and not sideways: the primary owner's and another Owner's runner are refused, read as absent and are not listed.
    for (const ownerId of [primary, lvOwner2]) {
      assert.deepEqual((await connect(lvOwner, ownerId)).slice(0, 2).map(part => part.code ?? part), [403, 'owner_only'], ownerId);
      assert.equal(await renew(lvOwner, await runnerOf(ownerId)), 404, ownerId);
      assert.equal(await remove(lvOwner, await runnerOf(ownerId)), 404, ownerId);
    }
    const [, seen] = await list(lvOwner);
    assert.deepEqual([seen.owner, seen.runners.map(row => row.ownerId).sort()], [true, [lvOwner, lvAdmin, lvMember, gone].sort()]);
    // Downward it works, and the primary owner acts on an Owner's.
    assert.equal((await connect(lvOwner, lvAdmin))[0], 201);
    assert.equal(await renew(lvOwner, await runnerOf(lvMember)), 200);
    assert.equal(await renew(primary, await runnerOf(lvOwner2)), 200);
    assert.equal((await connect(primary, lvOwner))[0], 201);
    assert.equal(await remove(primary, await runnerOf(lvOwner2)), 200);
    assert.deepEqual((await list(primary))[1].runners.map(row => row.ownerId).sort(), [primary, lvOwner, lvAdmin, lvMember, gone].sort());

    // Someone switched off has no level: an Admin still cannot touch their leftover runner, an Owner can.
    await prisma.workspaceMember.update({ where: { userId_workspaceId: { userId: gone, workspaceId: 'lv' } }, data: { status: false } });
    assert.equal(await remove(lvAdmin, await runnerOf(gone)), 404);
    assert.ok((await list(lvOwner))[1].runners.some(row => row.ownerId === gone));
    assert.equal(await renew(lvOwner, await runnerOf(gone)), 200);
    assert.equal(await remove(lvOwner, await runnerOf(gone)), 200);

    // The people an Owner may connect a runner for: themself and active members below Owner with an email.
    assert.deepEqual((await page.readRunnersTab(lvOwner, 'lv-team')).people.map(person => person.id).sort(), [lvOwner, lvAdmin, lvMember, sysAdmin].sort());
    assert.deepEqual((await page.readRunnersTab(primary, 'lv-team')).people.map(person => person.id).sort(), [primary, lvOwner, lvOwner2, lvAdmin, lvMember, sysAdmin].sort());

    // The primary owner is the primary owner by the workspace, whatever their membership row says, or without one.
    const key = { userId_workspaceId: { userId: primary, workspaceId: 'lv' } };
    await prisma.workspaceMember.update({ where: key, data: { role: 'MEMBER' } });
    assert.ok(!(await list(lvOwner))[1].runners.some(row => row.ownerId === primary), 'a member row does not put the primary owner below');
    assert.ok(!(await page.readRunnersTab(lvOwner, 'lv-team')).people.some(person => person.id === primary));
    await prisma.workspaceMember.delete({ where: key });
    assert.ok(!(await list(lvOwner))[1].runners.some(row => row.ownerId === primary), 'no member row does not make the primary owner levelless');
  });

  const afterRead = async (model, method, change, action) => {
    const read = model[method];
    model[method] = async (...args) => {
      const rows = await read.apply(model, args);
      await change(...args);
      return rows;
    };
    try { return await action(); } finally { model[method] = read; }
  };

  await t.test('switching a peer Owner on during admission or off during selection never permits a connection', async () => {
    const membership = { userId_workspaceId: { userId: offOwner, workspaceId: 'lv' } };
    const setActive = status => prisma.workspaceMember.update({ where: membership, data: { status } });
    // Right after the levels are read, in their one batch, the peer is switched back on.
    const [status, response] = await afterRead(prisma, '$transaction', async batch => {
      if (Array.isArray(batch)) await setActive(true);
    }, () => connect(lvOwner, offOwner));
    assert.deepEqual([status, response.code], [400, 'owner_not_found']);
    assert.equal(await prisma.agentRunner.count({ where: { workspaceId: 'lv', ownerId: offOwner } }), 0);
    assert.equal((await prisma.workspaceMember.findUniqueOrThrow({ where: membership })).status, true);

    const view = await afterRead(prisma.user, 'findMany', () => setActive(false), () => page.readRunnersTab(lvOwner, 'lv-team'));
    assert.ok(!view.people.some(person => person.id === offOwner));
  });

  await t.test("the actor's level and the other person's are read in one snapshot", async () => {
    const peer = 'clvowner002';
    const pairMemberships = { workspaceId: 'lv', userId: { in: [lvOwner, peer] } };
    const setBothRoles = role => prisma.workspaceMember.updateMany({ where: pairMemberships, data: { role } });
    const demoteBoth = () => setBothRoles('ADMIN');
    assert.equal((await connect(peer))[0], 201);
    const peerRunner = await runnerOf(peer);
    // Both are Owners when the levels are read and both are demoted right after: at no instant was one above the other.
    const removePeer = () => afterRead(prisma.user, 'findUnique', ({ where }) => {
      if (where.id === lvOwner) return demoteBoth();
    }, () => remove(lvOwner, peerRunner));
    assert.equal(await afterRead(prisma, '$transaction', batch => {
      if (Array.isArray(batch)) return demoteBoth();
    }, removePeer), 404);
    assert.equal(await runnerOf(peer), peerRunner, "the peer's runner is still connected");
    assert.equal(await prisma.workspaceMember.count({ where: { ...pairMemberships, role: 'ADMIN' } }), 2);
    await setBothRoles('OWNER');
    // A list that was widened by a level the viewer no longer holds shows nothing of a former peer's.
    const [status, view] = await afterRead(prisma.agentRunner, 'findMany', demoteBoth, () => list(lvOwner));
    assert.equal(status, 200);
    assert.ok(!view.runners.some(row => row.ownerId === peer));
    await setBothRoles('OWNER');
  });

  const company = async (name, as = lvAdmin) => {
    const pairing = await pair(name);
    const [status, body] = await admit(as, { code: pairing.code, kind: 'company' }, 'lv');
    assert.equal(status, 201, JSON.stringify(body));
    assert.deepEqual([body.runner.kind, body.runner.ownerId, body.replaced], ['company', null, []]);
    assert.equal(body.runner.trial, undefined, 'legacy pairing is unchanged');
    return { ...body.runner, credential: pairing.credential };
  };

  await t.test('company runner: an Admin admits one by its code, a member is refused, and no other runner is ended', async () => {
    const member = await pair('member');
    assert.equal((await admit(lvMember, { code: member.code, kind: 'company' }, 'lv'))[0], 403);
    assert.equal((await admit(lvMember, { code: member.code }, 'lv'))[0], 201);
    const personal = await pair('admin');
    assert.equal((await admit(lvAdmin, { code: personal.code }, 'lv'))[0], 201);
    const first = await company('first');
    const second = await company('second');
    for (const box of [personal, first, second]) assert.equal((await ask(box.credential))[0], 200);
    const row = await prisma.agentRunner.findUniqueOrThrow({ where: { id: first.id } });
    assert.deepEqual([row.admittedById, row.kind, row.ownerId], [lvAdmin, 'company', null]);
    const audit = await prisma.appAuditLog.findMany({ where: { workspaceId: 'lv', action: 'agent_runner.admitted', actorId: lvAdmin } });
    assert.ok(audit.some(log => log.details.runnerId === first.id && log.details.kind === 'company'));
    for (const as of [lvMember, lvAdmin, lvOwner, primary]) {
      const [, view] = await list(as);
      assert.equal(view.mayManageCompany, as !== lvMember);
      assert.deepEqual(view.company.map(row => row.name).sort(), ['first', 'second']);
      assert.ok(view.runners.every(row => row.ownerId));
    }
    assert.equal((await post(goodbyeRoute.POST, first.credential, {}))[0], 200);
    assert.equal((await ask(first.credential))[0], 401);
    assert.equal(await remove(primary, second.id), 200);
  });

  const project = 'cpoolproject1', another = 'cpoolproject2', archived = 'cpoolproject3';
  await prisma.project.createMany({ data: [project, another, archived].map((id, i) =>
    ({ id, name: id, slug: id, issuePrefix: ['PA', 'PB', 'PC'][i], workspaceId: 'lv' })) });
  const poolSeat = async (name, ownerId, projectId = project, byRunner = true) =>
    (await seat(name, 'developer', ownerId, { workspaceId: 'lv', actorId: primary, projectId, byRunner })).seat;
  const ada = await poolSeat('ada', lvMember), ben = await poolSeat('ben', lvAdmin, another);

  await t.test('an Owner can disable the admitting Admin while trial admission waits for the Owner', async t => {
    const { checkMemberStatusChange } = load('src/lib/workspace-membership.ts', { '@/lib/prisma': { prisma } });
    const admin = await prisma.workspaceMember.findUniqueOrThrow({ where: { userId_workspaceId: { workspaceId: 'lv', userId: sysAdmin } } });
    const assign = ownerId => prisma.agentSeat.update({ where: { id: ada.id }, data: { ownerId } });
    await assign(lvOwner);
    t.after(async () => {
      await assign(lvMember);
      await prisma.workspaceMember.update({ where: { id: admin.id }, data: { status: true } });
    });
    const { code } = await pair('contended admission');
    const request = { code, kind: 'company', trial: { seatId: ada.id } };
    let pending;
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "WorkspaceMember" WHERE "workspaceId" = 'lv' AND "userId" = ${lvOwner} FOR UPDATE`;
      pending = admit(sysAdmin, request, 'lv');
      assert.ok(await waitsFor('WorkspaceMember'));
      await tx.$executeRaw`SET LOCAL lock_timeout = '500ms'`;
      assert.equal(await checkMemberStatusChange(tx, 'lv', lvOwner, admin.id), null);
      await tx.workspaceMember.update({ where: { id: admin.id }, data: { status: false } });
    });
    const [status, denied] = await pending;
    assert.deepEqual([status, denied.code], [403, 'admin_only']);
    const [accepted, result] = await admit(lvAdmin, request, 'lv');
    assert.equal(accepted, 201);
    assert.equal(result.runner.trial.seatId, ada.id);
    assert.equal(await remove(lvAdmin, result.runner.id), 200);
  });

  const heldTrial = async () => {
    const pending = await pair('one-use');
    const [status, body] = await admit(lvAdmin, { code: pending.code, kind: 'company', trial: { seatId: ada.id } }, 'lv');
    assert.equal(status, 201);
    const [initial, answer] = await ask(pending.credential);
    assert.equal(initial, 200);
    assert.deepEqual(answer.seats.map(row => row.id), [ada.id]);
    const { tokenId, token } = answer.seats[0];
    return { runnerId: body.runner.id, tokenId, token, credential: pending.credential,
      refresh: () => ask(pending.credential, [tokenId]), replace: () => ask(pending.credential) };
  };

  await t.test('a trial spent without a live run during refresh returns no held seat', async () => {
    const { runnerId, refresh } = await heldTrial();
    const spent = () => prisma.agentRunner.update({ where: { id: runnerId }, data: { trialUsedAt: new Date() } });
    const [code, refreshed] = await afterRead(prisma.appToken, 'findMany', spent, refresh);
    assert.equal(code, 200);
    assert.deepEqual(refreshed.seats, []);
    assert.ok(refreshed.runner.trial.usedAt);
    assert.equal(await remove(lvAdmin, runnerId), 200);
  });

  const trialAtCheckout = async (t, clock = Date) => {
    const { checkout, actOnRun } = load('src/lib/agent-runs.ts', {
      ...deps, '@/lib/agent-tokens': tokens,
      '@/lib/permissions': load('src/lib/permissions.ts', { './prisma': { prisma } }, { console }),
      '@/lib/forge/legacy-write-guard': { assertLegacyIssueWriteAllowed: async () => {} },
      '@/lib/issue-comment-acks': { recordCommentAcks: async () => {} },
    }, { ...globals, Date: clock });
    const trial = await heldTrial();
    const { runnerId, tokenId } = trial;
    const issue = await prisma.issue.create({ data: { workspaceId: 'lv', projectId: project, assigneeId: ada.userId, title: 'Trial', issueKey: 'PA-1' } });
    const caller = { user: { id: ada.userId }, workspace: { id: 'lv' }, app: { id: 'agent-app', slug: 'collab-agent' },
      installation: { id: 'system_' + tokenId }, token: { runnerId } };
    const start = () => checkout(caller, { issue: issue.id, generation: 'g', runner: 'one-use' });
    const renew = id => actOnRun(caller, id, { event: 'renew', generation: 'g' });
    let removed = false;
    const stop = async as => {
      if (!removed) assert.equal(await remove(as, runnerId), 200);
      removed = true;
    };
    t.after(async () => {
      await prisma.issue.delete({ where: { id: issue.id } });
      await stop(lvAdmin);
    });
    return { ...trial, start, renew, stop };
  };

  await t.test('the owner stops a live trial with a pending renewal without retiring another runner', async t => {
    const trial = await trialAtCheckout(t);
    const other = await company('unaffected');
    t.after(() => post(goodbyeRoute.POST, other.credential, {}));
    const control = (await ask(other.credential))[1].seats.find(row => row.id === ada.id);
    const { run } = await trial.start();
    await prisma.appToken.update({ where: { id: trial.tokenId }, data: { tokenExpiresAt: new Date(Date.now() + 86_400_000) } });
    const [pending] = (await trial.refresh())[1].seats;
    assert.ok(pending.token && pending.tokenId !== trial.tokenId);
    assert.equal(await me(control.token), 200);
    assert.equal(await me(trial.token), 200);
    assert.ok(run.leaseUntil > new Date());
    assert.equal(await prisma.appToken.count({ where: { runnerId: trial.runnerId, isRevoked: false } }), 2);
    await trial.stop(lvOwner);
    assert.equal((await trial.refresh())[0], 401);
    assert.equal(await me(trial.token), 401);
    assert.equal(await me(pending.token), 401);
    assert.equal(await me(control.token), 200);
  });

  await t.test('a run finishing just after renewal cancels only the undisclosed replacement', async t => {
    const { runnerId, tokenId, start, refresh } = await trialAtCheckout(t);
    await start();
    await prisma.appToken.update({ where: { id: tokenId }, data: { tokenExpiresAt: new Date(Date.now() + 86_400_000) } });
    const active = () => prisma.appToken.findMany({ where: { runnerId, isRevoked: false }, select: { id: true } });
    const [status, answer] = await afterRead(prisma, '$transaction', async () => {
      assert.equal((await active()).length, 2, 'the new token has committed');
      const ended = await prisma.agentRun.updateMany({ where: { runnerId, endedAt: null }, data: { state: 'finished', endedAt: new Date() } });
      assert.equal(ended.count, 1);
    }, refresh);
    assert.equal(status, 200);
    assert.deepEqual(answer.seats, []);
    assert.deepEqual(await active(), [{ id: tokenId }]);
  });

  await t.test('a failed state report after renewal preserves the error and only the held token', async t => {
    const { runnerId, tokenId, credential, start } = await trialAtCheckout(t);
    const { run } = await start();
    await prisma.appToken.update({ where: { id: tokenId }, data: { tokenExpiresAt: new Date(Date.now() + 86_400_000) } });
    const active = () => prisma.appToken.findMany({ where: { runnerId, isRevoked: false }, select: { id: true } });
    const failure = new Error('state report timed out');
    await assert.rejects(afterRead(prisma, '$transaction', async () => {
      assert.equal((await active()).length, 2);
      await prisma.agentRun.update({ where: { id: run.id }, data: { state: 'finished', endedAt: new Date() } });
      prisma.$transaction = async () => { throw failure; };
    }, () => runners.fetchSeats(credential, [tokenId], { state: 'working' })), error => error === failure);
    assert.deepEqual(await active(), [{ id: tokenId }]);
  });

  await t.test('checkout during refresh keeps only the held trial seat until the run lease expires', async t => {
    const { runnerId, tokenId, start, refresh } = await trialAtCheckout(t);
    const [code, refreshed] = await afterRead(prisma.appToken, 'findMany', start, refresh);
    assert.equal(code, 200);
    const { trialUsedAt } = await prisma.agentRunner.findUniqueOrThrow({ where: { id: runnerId } });
    assert.deepEqual(refreshed.runner.trial, { seatId: ada.id, usedAt: trialUsedAt.toISOString() });
    assert.equal(refreshed.runner.ownerId, null);
    assert.deepEqual(refreshed.seats.map(row => [row.id, row.ownerId, row.tokenId, row.token]), [[ada.id, lvMember, tokenId, undefined]]);
    const run = await prisma.agentRun.findFirstOrThrow({ where: { runnerId, seatId: ada.id, state: 'running', endedAt: null } });
    await prisma.agentRun.update({ where: { id: run.id }, data: { leaseUntil: new Date(0) } });
    const [status, expired] = await refresh();
    assert.equal(status, 200);
    assert.deepEqual(expired.seats, []);
    assert.deepEqual(expired.runner.trial, refreshed.runner.trial);
    assert.equal(await prisma.appToken.count({ where: { runnerId } }), 1);
  });

  await t.test('a lease expiring during the final retirement check prevents held trial delivery', async t => {
    const { credential, tokenId, start } = await trialAtCheckout(t);
    const { run } = await start();
    let now = run.leaseUntil.getTime();
    const timed = loadRunners(class extends Date {
      constructor(value = now) { super(value); }
      static now() { return now; }
    });
    const refresh = () => timed.fetchSeats(credential, [tokenId]);
    assert.equal((await refresh()).seats[0].tokenId, tokenId);
    let checks = 0;
    const expired = await afterRead(prisma, '$queryRaw', () => {
      if (++checks === 2) now++;
    }, refresh);
    assert.equal(expired.seats.length, 0);
    assert.ok(expired.runner.trial.usedAt);
  });

  for (const finish of [true, false]) {
    await t.test(`the final trial check sees a waiting run ${finish ? 'finish' : 'renew'}`, async t => {
      const { credential, tokenId, start } = await trialAtCheckout(t);
      const { run } = await start();
      await prisma.agentRun.update({ where: { id: run.id }, data: { state: 'waiting' } });
      let now = run.leaseUntil.getTime() - 1, checks = 0;
      const timed = loadRunners(class extends Date {
        constructor(value = now) { super(value); }
        static now() { return now; }
      });
      const read = prisma.$queryRaw;
      prisma.$queryRaw = async (...args) => {
        if (++checks === 2) {
          await prisma.agentRun.update({ where: { id: run.id }, data: finish
            ? { state: 'finished', endedAt: new Date() } : { leaseUntil: new Date(now + 60_000) } });
          if (!finish) now += 1000;
        }
        return read.apply(prisma, args);
      };
      try {
        const reply = await timed.fetchSeats(credential, [tokenId]);
        assert.equal(checks, 2);
        assert.deepEqual(Array.from(reply.seats, seat => seat.tokenId), finish ? [] : [tokenId]);
      } finally { prisma.$queryRaw = read; }
    });
  }

  const testLeaseRenewal = async (name, check) => {
    for (const [state, offset] of [['running', -1], ['running', 1], ['waiting', 1]]) {
      const title = offset < 0 ? name : `${name} (${state}, read starts 1 ms after expiry)`;
      await t.test(title, async t => {
        let now = Date.now();
        class Clock extends Date {
          constructor(value = now) { super(value); }
          static now() { return now; }
        }
        const { credential, tokenId, start, renew } = await trialAtCheckout(t, Clock);
        const { run } = await start();
        if (state === 'waiting') await prisma.agentRun.update({ where: { id: run.id }, data: { state } });
        const deadline = run.leaseUntil.getTime();
        now = deadline - 1;
        const beginRead = () => { now = deadline + offset; };
        const timed = loadRunners(Clock);
        const fetchSeat = async have => {
          const reply = await timed.fetchSeats(credential, have, { rooms: [{ seat: ada.id, room: 80, program: 'test' }] });
          assert.deepEqual(Array.from(reply.refused), [ada.id], 'the used trial refuses the room report exactly once');
          assert.deepEqual(Array.from(reply.seats, s => [s.id, s.ownerId]), [[ada.id, lvMember]]);
          return reply.seats[0];
        };
        const update = prisma.agentRun.updateMany;
        let written;
        prisma.agentRun.updateMany = async input => {
          const extend = async () => {
            if (written) return;
            written = await update.call(prisma.agentRun, input);
            now = deadline + 1000;
          };
          await check({ tokenId, run, fetchSeat, beginRead, extend, offset });
          return written;
        };
        try { await renew(run.id); } finally { prisma.agentRun.updateMany = update; }
        assert.equal(written?.count, 1);
      });
    }
  };

  const setTrialOwnerActive = status => prisma.workspaceMember.update({ where: { userId_workspaceId: { userId: lvMember, workspaceId: 'lv' } }, data: { status } });

  await t.test('a returning owner restores reporting only for the bound trial seat, even after completion', async t => {
    const { credential, runnerId, tokenId, start } = await trialAtCheckout(t);
    t.after(() => setTrialOwnerActive(true));
    const report = async (room, ended = []) => {
      await setTrialOwnerActive(false);
      const rooms = [ada, ben].map(seat => ({ seat: seat.id, room, program: 'test' }));
      const [status, reply] = await afterRead(prisma.agentSeat, 'findMany', () => setTrialOwnerActive(true),
        () => post(fetchRoute.POST, credential, { have: [tokenId], rooms, ended }));
      assert.equal(status, 200);
      return reply;
    };
    const before = await report(75);
    assert.deepEqual(before.refused, [ben.id]);
    assert.deepEqual(before.seats.map(row => [row.id, row.tokenId]), [[ada.id, tokenId]]);
    const { run } = await start();
    const finished = { state: 'finished', endedAt: new Date() };
    await prisma.agentRun.update({ where: { id: run.id }, data: finished });
    const other = await prisma.agentRun.create({ data: { ...finished, workspaceId: 'lv', issueId: run.issueId,
      runnerId, runner: 'one-use', generation: 'g', seatId: ben.id, userId: ben.userId } });
    const ended = await report(10, [run, other].map(row => ({ run: row.id, program: 'first' })));
    assert.deepEqual(ended.seats, []);
    assert.deepEqual(ended.refused, [ada.id, ben.id]);
    assert.deepEqual(ended.refusedRuns, [other.id]);
    assert.deepEqual(await prisma.agentSeatRoom.findMany({ where: { runnerId }, select: { seatId: true, room: true } }),
      [{ seatId: ada.id, room: 75 }]);
    const retry = await report(20, [{ run: run.id, program: 'second' }]);
    assert.equal(retry.refusedRuns, undefined);
    assert.deepEqual(retry.seats, []);
    assert.equal((await prisma.agentRun.findUniqueOrThrow({ where: { id: run.id } })).program, 'first');
    assert.equal((await prisma.agentRun.findUniqueOrThrow({ where: { id: other.id } })).program, null);
    assert.equal(await prisma.appToken.count({ where: { runnerId } }), 1);
  });

  for (const keep of [true, false]) {
    await testLeaseRenewal(`an extension after both early reads still delivers a ${keep ? 'held' : 'new'} seat`, async ({ tokenId, fetchSeat, beginRead, extend }) => {
      beginRead();
      let checks = 0;
      const seat = await afterRead(prisma, '$queryRaw', () => {
        if (++checks === 2) return extend();
      }, () => fetchSeat(keep ? [tokenId] : []));
      assert.equal(seat.problem, undefined);
      if (keep) assert.equal(seat.tokenId, tokenId);
      else assert.equal(await me(seat.token), 200);
    });

    await testLeaseRenewal(`a returning owner and a late extension recover the ${keep ? 'held' : 'new'} seat after empty selection`, async ({ tokenId, fetchSeat, beginRead, extend }) => {
      beginRead();
      let reads = 0;
      const request = () => afterRead(prisma, '$queryRaw', () => {
        if (++reads === 1) return setTrialOwnerActive(false);
      }, () => fetchSeat(keep ? [tokenId] : []));
      try {
        const seat = await afterRead(prisma, '$transaction', async () => {
          await setTrialOwnerActive(true);
          await extend();
        }, request);
        assert.equal(seat.problem, undefined);
        if (keep) assert.equal(seat.tokenId, tokenId);
        else assert.equal(await me(seat.token), 200);
      } finally { await setTrialOwnerActive(true); }
    });
  }

  for (const tokenState of ['held', 'expiring', 'expired', 'missing']) {
    await testLeaseRenewal(`a lease extension during the first lookup preserves trial delivery (${tokenState} token)`, async ({ tokenId, run, fetchSeat, beginRead, extend }) => {
      if (tokenState === 'expiring' || tokenState === 'expired') {
        const tokenExpiresAt = new Date(tokenState === 'expiring' ? run.leaseUntil.getTime() + 86_400_000 : 0);
        await prisma.appToken.update({ where: { id: tokenId }, data: { tokenExpiresAt } });
      }
      beginRead();
      const seat = await afterRead(prisma, '$queryRaw', extend, () => fetchSeat(tokenState === 'missing' ? [] : [tokenId]));
      if (tokenState === 'held') {
        assert.equal(seat.tokenId, tokenId);
        assert.equal(seat.token, undefined);
      } else {
        assert.ok(seat.tokenId);
        assert.notEqual(seat.tokenId, tokenId);
        assert.equal(await me(seat.token), 200);
      }
    });
  }

  await t.test('a change of owner after recovery prevents delivery of the previously held seat', async t => {
    const { start, refresh } = await trialAtCheckout(t);
    await start();
    const assign = ownerId => prisma.agentSeat.update({ where: { id: ada.id }, data: { ownerId } });
    await setTrialOwnerActive(false);
    try {
      let selected = false;
      const [status, reply] = await afterRead(prisma.agentSeat, 'findMany', async () => {
        if (selected) return assign(lvAdmin);
        selected = true;
        await setTrialOwnerActive(true);
      }, refresh);
      assert.equal(status, 200);
      assert.equal((await prisma.agentSeat.findUniqueOrThrow({ where: { id: ada.id } })).ownerId, lvAdmin);
      assert.deepEqual(reply.seats, []);
    } finally {
      await setTrialOwnerActive(true);
      await assign(lvMember);
    }
  });

  for (const [state, outcome] of [['running', 'renewed'], ['waiting', 'renewed'], ['running', 'finished'], ['waiting', 'ineligible']]) {
    await t.test(`a returning owner's ${state} trial is ${outcome} during recovery`, async t => {
      const { credential, runnerId, tokenId, start } = await trialAtCheckout(t);
      const { run } = await start();
      await prisma.agentRun.update({ where: { id: run.id }, data: { state } });
      const deadline = run.leaseUntil.getTime();
      let now = deadline - 1;
      const timed = loadRunners(class extends Date {
        constructor(value = now) { super(value); }
        static now() { return now; }
      }, { createAgentToken: async input => {
        if (now > deadline) return tokens.createAgentToken(input);
        now = deadline + 1;
        try { return await tokens.createAgentToken(input); }
        finally {
          await prisma.agentRun.update({ where: { id: run.id }, data: outcome === 'finished'
            ? { state: 'finished', endedAt: new Date(now) } : { leaseUntil: new Date(now + 60_000) } });
          if (outcome === 'ineligible') await setTrialOwnerActive(false);
        }
      } });
      await setTrialOwnerActive(false);
      t.after(() => setTrialOwnerActive(true));
      const reply = await afterRead(prisma.agentSeat, 'findMany', () => now < deadline && setTrialOwnerActive(true),
        () => timed.fetchSeats(credential, [], { rooms: [{ seat: ada.id, room: 80, program: 'test' }] }));
      assert.equal(now, deadline + 1);
      assert.deepEqual(Array.from(reply.refused), [ada.id]);
      assert.ok(reply.runner.trial.usedAt);
      const renewed = outcome === 'renewed';
      assert.deepEqual(Array.from(reply.seats, s => [s.id, s.ownerId, s.problem]), renewed ? [[ada.id, lvMember, undefined]] : []);
      assert.equal(await prisma.appToken.count({ where: { runnerId } }), renewed ? 2 : 1);
      if (renewed) {
        assert.notEqual(reply.seats[0].tokenId, tokenId);
        assert.equal(await me(reply.seats[0].token), 200);
      }
    });
  }

  await t.test('repeated lease changes stop recovery without reporting a live trial as finished', async t => {
    const { credential, runnerId, start } = await trialAtCheckout(t);
    const { run } = await start();
    const setLease = leaseUntil => prisma.agentRun.update({ where: { id: run.id }, data: { leaseUntil } });
    let attempts = 0;
    const client = loadRunners(Date, { createAgentToken: async input => {
      assert.ok(++attempts <= 3);
      await setLease(new Date(0));
      try { return await tokens.createAgentToken(input); }
      finally { await setLease(run.leaseUntil); }
    } });
    await assert.rejects(client.fetchSeats(credential, []), { code: 'handoff_unavailable', status: 503 });
    assert.equal(await prisma.appToken.count({ where: { runnerId } }), 1);
  });

  for (const phase of ['renewal', 'replacement', 'held reply', 'new reply', 'last renewal', 'last replacement']) {
    await testLeaseRenewal(`a live extension during the ${phase} read survives the original deadline`, async ({ tokenId, run, fetchSeat, beginRead, extend, offset }) => {
      const renewing = phase.endsWith('renewal');
      if (renewing) {
        await prisma.appToken.update({ where: { id: tokenId }, data: { tokenExpiresAt: new Date(run.leaseUntil.getTime() + 86_400_000) } });
      }
      const refresh = () => fetchSeat(renewing || phase === 'held reply' ? [tokenId] : []);
      let seat;
      if (phase.endsWith('reply')) {
        const [model, method] = phase === 'held reply' ? [prisma.appToken, 'findMany'] : [prisma, '$transaction'];
        let prepared = false;
        seat = await afterRead(model, method, () => { prepared = true; beginRead(); },
          () => afterRead(prisma, '$queryRaw', () => { if (prepared) return extend(); }, refresh));
      } else {
        // The database has read the lease, but the transaction has yet to receive the result.
        const transact = prisma.$transaction;
        let remaining = phase.startsWith('last') && offset > 0 ? 2 : 1;
        prisma.$transaction = (operation, ...options) => transact.call(prisma, async tx => {
          beginRead();
          const read = tx.$queryRaw;
          tx.$queryRaw = async (...args) => {
            const rows = await read.apply(tx, args);
            if (rows[0]?.leaseUntil?.getTime() === run.leaseUntil.getTime() && --remaining === 0) await extend();
            return rows;
          };
          try { return await operation(tx); } finally { tx.$queryRaw = read; }
        }, ...options);
        try { seat = await refresh(); } finally { prisma.$transaction = transact; }
      }
      assert.equal(seat.problem, undefined);
      if (phase === 'held reply') assert.equal(seat.tokenId, tokenId);
      else {
        assert.ok(seat.tokenId);
        assert.notEqual(seat.tokenId, tokenId);
      }
    });
  }

  for (const [state, phase] of [['running', 'selection'], ['waiting', 'issuance'], ['running', 'held reply'], ['waiting', 'new reply']]) {
    for (const commit of [true, false]) await t.test(
      `${state} trial: lease renewal pending at ${phase} ${commit ? 'commits' : 'rolls back'} before delivery`, async t => {
      const { credential, runnerId, tokenId, token, start } = await trialAtCheckout(t);
      const { run } = await start();
      if (state === 'waiting') await prisma.agentRun.update({ where: { id: run.id }, data: { state } });
      const deadline = run.leaseUntil.getTime();
      const keep = phase === 'held reply';
      let now = deadline - 1, reports = 0;
      const extension = new Date(now + 60_000);
      class Clock extends Date {
        constructor(value = now) { super(value); }
        static now() { return now; }
      }
      const timed = loadRunners(Clock, loadTokens(Clock));
      const transact = prisma.$transaction;
      const rollback = new Error('roll back lease renewal');
      let pending, reply;
      try {
        const renewal = prisma.$transaction(async tx => {
          await tx.agentRun.update({ where: { id: run.id }, data: { leaseUntil: extension } });
          if (phase === 'selection') now = deadline + 1;
          prisma.$transaction = (operation, ...options) => transact.call(prisma, client => {
            if (phase === 'issuance') now = deadline + 1;
            return afterRead(client.agentRunner, 'update', () => { reports++; now = deadline + 1; }, () => operation(client));
          }, ...options);
          pending = timed.fetchSeats(credential, keep ? [tokenId] : [], { state: 'working' });
          assert.ok(await waitsFor('"AgentRun"'), 'refresh must wait for the uncommitted lease');
          assert.equal(reports, phase === 'selection' ? 0 : 1);
          if (!commit) throw rollback;
        });
        if (commit) await renewal;
        else await assert.rejects(renewal, error => error === rollback);
        reply = await pending;
      } finally { prisma.$transaction = transact; }
      assert.equal(reports, 1);
      assert.deepEqual(await prisma.agentRun.findUniqueOrThrow({ where: { id: run.id }, select: { state: true, leaseUntil: true } }),
        { state, leaseUntil: commit ? extension : run.leaseUntil });
      assert.ok(reply.runner.trial.usedAt);
      assert.deepEqual(Array.from(reply.seats, s => [s.id, s.ownerId, s.problem]), commit ? [[ada.id, lvMember, undefined]] : []);
      if (!commit) {
        assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId, isRevoked: false }, select: { id: true } }), [{ id: tokenId }]);
        return;
      }
      const [seat] = reply.seats;
      if (keep) assert.ok(seat.tokenId === tokenId && seat.token === undefined);
      else assert.ok(seat.token && seat.tokenId !== tokenId);
      assert.equal(await me(keep ? token : seat.token), 200);
    });
  }

  await t.test('a finished trial still reports its program without preparing another seat', async t => {
    const { credential, start } = await trialAtCheckout(t);
    const { run } = await start();
    await prisma.agentRun.update({ where: { id: run.id }, data: { state: 'finished', endedAt: new Date(), program: null } });
    let attempts = 0;
    const client = loadRunners(Date, { createAgentToken: input => {
      attempts++;
      return tokens.createAgentToken(input);
    } });
    for (const report of [{ ended: [{ run: run.id, program: 'test' }] }, {}]) {
      const result = await client.fetchSeats(credential, [], report);
      assert.ok(result.runner.trial.usedAt);
      assert.equal(result.seats.length, 0);
      assert.equal(result.refusedRuns, undefined);
    }
    assert.equal((await prisma.agentRun.findUniqueOrThrow({ where: { id: run.id } })).program, 'test');
    assert.equal(attempts, 0);
  });

  await t.test("archiving the run's project suspends a workspace-wide trial until the project is restored", async t => {
    const scope = projectId => prisma.agentSeat.update({ where: { id: ada.id }, data: { projectId } });
    await scope(null);
    t.after(() => scope(project));
    const { runnerId, tokenId, start, refresh, replace } = await trialAtCheckout(t);
    const { run } = await start();
    const { trialUsedAt } = await prisma.agentRunner.findUniqueOrThrow({ where: { id: runnerId } });
    const archive = isArchived => prisma.project.update({ where: { id: project }, data: { isArchived } });
    for (const state of ['running', 'waiting']) {
      await prisma.agentRun.update({ where: { id: run.id }, data: { state } });
      await archive(true);
      try {
        for (const request of [refresh, replace]) {
          const [status, answer] = await request();
          assert.equal(status, 200);
          assert.deepEqual(answer.seats, [], state);
        }
        assert.equal(await prisma.appToken.count({ where: { runnerId } }), 1);
      } finally { await archive(false); }
      const [, restored] = await refresh();
      assert.deepEqual(restored.seats.map(s => [s.id, s.ownerId, s.tokenId]), [[ada.id, lvMember, tokenId]]);
      assert.equal(restored.runner.trial.usedAt, trialUsedAt.toISOString());
    }
  });

  await t.test('a trial retries a lost renewal and keeps at most two answers usable', async t => {
    const { runnerId, tokenId, start, refresh } = await trialAtCheckout(t);
    await start();
    await prisma.appToken.update({ where: { id: tokenId }, data: { tokenExpiresAt: new Date(Date.now() + 86_400_000) } });
    const [firstCode, first] = await refresh();
    const [secondCode, second] = await refresh();
    assert.deepEqual([firstCode, secondCode], [200, 200]);
    const [lost, retry] = [first, second].map(answer => answer.seats[0].tokenId);
    assert.equal(retry, tokenId);
    assert.ok(second.seats[0].token === undefined);
    const live = await prisma.appToken.findMany({ where: { runnerId, isRevoked: false }, select: { id: true } });
    assert.deepEqual(live.map(row => row.id).sort(), [tokenId, lost].sort());
  });

  await t.test('a waiting trial replaces a held reply only if adoption retired it before delivery', async t => {
    const { credential, tokenId, token, start, refresh, replace } = await trialAtCheckout(t);
    const { run } = await start();
    await prisma.agentRun.update({ where: { id: run.id }, data: { state: 'waiting' } });
    const [pending] = (await replace())[1].seats;
    const [held] = (await refresh())[1].seats;
    assert.deepEqual([held.tokenId, held.token], [tokenId, undefined]);
    let adopted = false;
    const [status, reply] = await afterRead(prisma, '$transaction', async () => {
      if (adopted) return;
      adopted = true;
      assert.equal(await me(pending.token), 200);
    }, () => post(fetchRoute.POST, credential, { have: [tokenId], rooms: [{ seat: ada.id, room: 80, program: 'test' }] }));
    assert.equal(status, 200);
    assert.deepEqual(reply.refused, [ada.id]);
    assert.deepEqual(reply.seats.map(row => [row.id, row.ownerId]), [[ada.id, lvMember]]);
    const [fresh] = reply.seats;
    assert.equal(await me(token), 401);
    assert.equal(await me(pending.token), 200);
    assert.ok(fresh.token && new Date(fresh.expiresAt) >= new Date(pending.expiresAt));
    assert.equal(await me(fresh.token), 200);
    assert.equal(await me(pending.token), 401);
  });

  const timedMiddleware = clock => loadMiddleware(class extends Date {
    constructor(value = clock()) { super(value); }
    static now() { return clock(); }
  });
  const authenticateToken = (auth, token) => auth.authenticateAppRequest(new Request('https://collab.test/api', {
    headers: { Authorization: `Bearer ${token}` },
  }));

  await t.test('the runner expiry deadline also applies after adoption', async t => {
    const { tokenId, token } = await trialAtCheckout(t);
    const deadline = Date.now() + 60_000;
    await prisma.appToken.update({ where: { id: tokenId }, data: { tokenExpiresAt: new Date(deadline) } });
    let now = deadline - 1;
    const timed = timedMiddleware(() => now);
    const authenticate = () => timed.authenticateAppRequest(new Request('https://collab.test/api', {
      headers: { Authorization: `Bearer ${token}` },
    }));
    assert.equal((await authenticate()).success, true);
    now = deadline;
    assert.equal((await authenticate()).error?.statusCode, 401);
    now++;
    assert.equal((await authenticate()).error?.code, 'token_expired');
  });

  await t.test('a trial declines a shorter renewal without changing the original deadline', async t => {
    const { start, refresh, token, tokenId } = await trialAtCheckout(t);
    await start();
    const original = new Date(Date.now() + 86_400_000);
    await prisma.appToken.update({ where: { id: tokenId }, data: { tokenExpiresAt: original } });
    const [code, reply] = await refresh();
    assert.equal(code, 200);
    const [short] = reply.seats;
    await prisma.appToken.update({ where: { id: short.tokenId }, data: { tokenExpiresAt: new Date(Date.now() + 60_000) } });
    assert.equal(await me(short.token), 401);
    assert.equal(await me(token), 200);
    const held = await prisma.appToken.findUniqueOrThrow({ where: { id: tokenId } });
    assert.equal(held.tokenExpiresAt.getTime(), original.getTime());
    const [nextCode, next] = await refresh();
    assert.equal(nextCode, 200);
    assert.equal(await me(next.seats[0].token), 200);
    assert.equal(await me(token), 401);
  });

  await t.test('a trial never recommends a shorter held reply over its working token', async t => {
    const { credential, start, replace, token, tokenId } = await trialAtCheckout(t);
    await start();
    const original = new Date(Date.now() + 20 * 86_400_000);
    await prisma.appToken.update({ where: { id: tokenId }, data: { tokenExpiresAt: original } });
    const [, reply] = await replace();
    const [candidate] = reply.seats;
    const setDeadline = tokenExpiresAt => prisma.appToken.update({ where: { id: candidate.tokenId }, data: { tokenExpiresAt } });
    await setDeadline(original);
    assert.equal((await ask(credential, [tokenId, candidate.tokenId]))[1].seats[0].tokenId, candidate.tokenId);
    await setDeadline(new Date(original.getTime() - 1));
    const [, both] = await ask(credential, [candidate.tokenId, tokenId]);
    assert.deepEqual(both.seats.map(s => [s.tokenId, s.expiresAt, s.token]), [[tokenId, original.toISOString(), undefined]]);
    const [, onlyShort] = await ask(credential, [candidate.tokenId]);
    const [fresh] = onlyShort.seats;
    assert.ok(fresh.token && new Date(fresh.expiresAt) >= original);
    assert.equal(await me(candidate.token), 401);
    assert.equal(await me(token), 200);
    assert.equal(await me(fresh.token), 200);
    assert.equal(await me(token), 401);
  });

  for (const offset of [0, -10]) await t.test(`a trial defers renewal when the creation clock shifts by ${offset} ms`, async t => {
    const { credential, runnerId, start, tokenId, token, refresh } = await trialAtCheckout(t);
    await start();
    const deadline = new Date(Date.now() + 86_400_000);
    await prisma.appToken.update({ where: { id: tokenId }, data: { tokenExpiresAt: deadline } });
    const [, reply] = await refresh();
    const [replacement] = reply.seats;
    const { createdAt } = await prisma.appToken.findUniqueOrThrow({ where: { id: replacement.tokenId } });
    let now = createdAt.getTime() + offset;
    class Clock extends Date {
      constructor(value = now) { super(value); }
      static now() { return createdAt.getTime() + 1000; }
    }
    const timed = loadRunners(Clock, loadTokens(Clock));
    const retry = async () => (await timed.fetchSeats(credential, [tokenId])).seats[0];
    const deferred = await retry();
    assert.deepEqual([deferred.problem, deferred.tokenId, deferred.expiresAt, deferred.token], ['shorter_renewal', tokenId, deadline, undefined]);
    assert.equal(await me(token), 200);
    const stale = await afterRead(prisma.appToken, 'findMany', async ({ where }) => {
      if (where.runnerId === runnerId) assert.equal(await me(replacement.token), 200);
    }, retry);
    assert.deepEqual([stale.problem, stale.tokenId, stale.expiresAt, stale.token], ['shorter_renewal', null, null, undefined]);
    assert.equal(await prisma.appToken.count({ where: { runnerId } }), 2);
    assert.equal((await prisma.appToken.findUniqueOrThrow({ where: { id: replacement.tokenId } })).tokenExpiresAt.toISOString(), replacement.expiresAt);
    assert.equal(await me(token), 401);
    now = createdAt.getTime() + 1;
    const fresh = await retry();
    assert.equal(await me(replacement.token), 200);
    assert.equal(await me(fresh.token), 200);
    assert.equal(await me(replacement.token), 401);
  });

  // Moving only the deadline must not stamp first use on the pending renewal.
  const setPendingDeadline = async (id, until) => {
    assert.equal(await prisma.$executeRaw`UPDATE "AppToken" SET "tokenExpiresAt" = ${until} WHERE id = ${id} AND "updatedAt" = "createdAt"`, 1);
  };
  const renewalClock = (now, stamp = now) => class extends Date {
    constructor(value = stamp) { super(value); }
    static now() { return now; }
  };
  const matchingDeadlineIssuer = (expiresAt, Clock = Date) => loadTokens(class extends Clock {
    static now() { return new Date(expiresAt).getTime() - 30 * 86_400_000; }
  });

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
              prisma.$transaction = async () => { throw interrupted; };
            }, () => competing.fetchSeats(credential, [tokenId], { state: 'paused' })), error => error === interrupted);
            assert.deepEqual(await prisma.appToken.findMany({ where: { runnerId, isRevoked: false }, select: { id: true } }),
              [{ id: replacement.tokenId }]);
            now++;
          }
          return minted;
        } finally {
          if (outcome === 'report') prisma.$transaction = async () => { throw interrupted; };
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
          if (failure === 'report') prisma.$transaction = async () => { throw interrupted; };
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
        if (failure === 'report') prisma.$transaction = async () => { throw interrupted; };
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
          if (failure === 'report') prisma.$transaction = async () => { throw interrupted; };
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
        if (readBoth && failure === 'report') throw interrupted;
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

  await t.test('company runner: it fetches a token for every owned runner-run seat of the workspace and none for a seat without an owner, a hand-run seat, a retired seat or an archived project', async () => {
    await poolSeat('manual', lvMember, project, false);
    const orphan = await poolSeat('orphan', lvMember), retired = await poolSeat('retired', lvMember);
    await prisma.agentSeat.update({ where: { id: orphan.id }, data: { ownerId: null } });
    await prisma.agentSeat.update({ where: { id: retired.id }, data: { retiredAt: new Date() } });
    await poolSeat('archived', lvMember, archived);
    await prisma.project.update({ where: { id: archived }, data: { isArchived: true } });
    const box = await company('pool');
    const [, result] = await ask(box.credential);
    assert.deepEqual(result.seats.map(row => row.name).sort(), ['ada', 'ben']);
    assert.deepEqual([result.runner.kind, result.runner.ownerId, result.runner.trial], ['company', null, undefined]);
    const owners = seats => seats.map(row => [row.name, row.ownerId]).sort();
    const expectedOwners = [['ada', lvMember], ['ben', lvAdmin]];
    assert.deepEqual(owners(result.seats), expectedOwners);
    const [, held] = await ask(box.credential, result.seats.map(row => row.tokenId));
    assert.deepEqual(owners(held.seats), expectedOwners);
    assert.ok(held.seats.every(row => row.token === undefined));
    for (const row of result.seats) assert.equal(await me(row.token), 200);
    const count = async () => (await list(lvMember))[1].company.find(row => row.id === box.id).seats;
    assert.equal(await count(), 2);
    const active = status => prisma.workspaceMember.updateMany({ where: { workspaceId: 'lv', userId: lvAdmin }, data: { status } });
    // The admitting Admin leaves after selection. Both a fresh ask and a runner holding tokens lose just that seat.
    for (const have of [[], result.seats.map(row => row.tokenId)]) {
      try {
        const [, changed] = await afterRead(prisma.agentSeat, 'findMany', () => active(false), () => ask(box.credential, have));
        assert.deepEqual(changed.seats.map(row => row.id), [ada.id]);
      } finally { await active(true); }
    }
    await active(false);
    try {
      assert.deepEqual((await ask(box.credential))[1].seats.map(row => row.id), [ada.id]);
      assert.equal(await count(), 1);
      assert.equal(await prisma.appToken.count({ where: { runnerId: box.id, userId: ben.userId } }), 1);
    } finally { await active(true); }
    assert.equal(await remove(lvOwner, box.id), 200);
  });

  const personalBox = async () => {
    const box = await pair('personal');
    assert.equal((await admit(lvMember, { code: box.code }, 'lv'))[0], 201);
    return box;
  };
  const fetchAda = async (box, have = []) => (await ask(box.credential, have))[1].seats.find(row => row.id === ada.id);
  const delayedError = async token => {
    const response = await seatResponse(token);
    assert.equal(response.status, 401);
    return (await response.json()).error;
  };

  for (const kind of ['trial', 'personal', 'company']) for (const two of [false, true]) await t.test(
    `${kind} runner: ${two ? 'only the newer of two expired tokens' : 'a lone expired token'} stays expired until its replacement is used`, async t => {
    const trial = kind === 'trial' ? await trialAtCheckout(t) : null;
    const box = trial ?? (kind === 'personal' ? await personalBox() : await company('expiry'));
    if (trial && !two) await trial.start();
    if (!trial) t.after(() => post(goodbyeRoute.POST, box.credential, {}));
    const first = trial ?? await fetchAda(box);
    const held = two ? await fetchAda(box) : first;
    const deadline = new Date(Date.now() - 1000);
    const expired = await prisma.appToken.updateMany({ where: { id: { in: [first.tokenId, held.tokenId] }, isRevoked: false }, data: { tokenExpiresAt: deadline } });
    assert.equal(expired.count, two ? 2 : 1);
    const replacement = await fetchAda(box, [first.tokenId]);
    if (two) assert.equal(await delayedError(first.token), 'invalid_token');
    assert.equal(await delayedError(held.token), 'token_expired');
    assert.equal(await me(replacement.token), 200);
    assert.equal(await delayedError(held.token), 'invalid_token');
    assert.equal((await prisma.appToken.findUniqueOrThrow({ where: { id: held.tokenId } })).tokenExpiresAt.getTime(), deadline.getTime());
  });

  const single = new PrismaClient({ datasources: { db: { url: db.url + '&connection_limit=1' } } });
  t.after(() => single.$disconnect());
  const startTimeout = (action, change) => single.$transaction(async () => {
    const transact = prisma.$transaction;
    let timeout, entered = false;
    prisma.$transaction = operation => single.$transaction(tx => {
      entered = true;
      return operation(tx);
    }, { maxWait: 100 }).catch(async error => {
      await change?.();
      timeout = error.code;
      throw error;
    });
    try {
      const response = await action();
      assert.deepEqual([timeout, entered], ['P2028', false]);
      return response;
    } finally { prisma.$transaction = transact; }
  });

  const ordinaryRenewal = async (t, kind) => {
    const box = kind === 'personal' ? await personalBox() : await company('overlapping renewal');
    t.after(() => post(goodbyeRoute.POST, box.credential, {}));
    const [, initial] = await ask(box.credential);
    const have = initial.seats.map(row => row.tokenId);
    const held = initial.seats.find(row => row.id === ada.id);
    const deadline = Date.now() + 86_400_000;
    await prisma.appToken.update({ where: { id: held.tokenId }, data: { tokenExpiresAt: new Date(deadline) } });
    return { box, have, held, deadline, runnerId: initial.runner.id, renew: () => fetchAda(box, have) };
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
      return Promise.race([transaction, lost.promise]);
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
    const refresh = () => afterRead(prisma.appToken, 'updateMany', () => {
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
          if (withdrawn && change === 'read failure') throw interrupted;
        }, () => operation(tx))), ...options);
      if (withdrawn && change === 'expired at delivery') now = deadline;
      return result;
    };
    const refresh = () => afterRead(prisma.appToken, 'updateMany', async () => {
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
      reply = await afterRead(prisma.appToken, 'updateMany', async () => {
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
      const next = retire === 'first use' ? fresh : await fetchAda(box);
      if (next !== fresh) {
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
      ...(kind === 'trial' ? [] : ['retirement timeout']),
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
      const defer = ['lost history', 'missing predecessor', 'already adopted', 'first use wins', 'retirement timeout'].includes(scenario);
      const recover = () => defer && trial ? refuses(retry(), 'handoff_unavailable', 503) : retry();
      let fresh;
      if (scenario === 'first use wins' || scenario === 'retry wins') {
        const firstUse = scenario === 'first use wins';
        const adopt = () => use(pending, deadline + (firstUse ? 200 : 260));
        const transact = prisma.$transaction;
        let waiting;
        prisma.$transaction = (operation, ...options) => {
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
      assert.equal(reports, 1);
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
      try { return await write(tx); } finally { advance(); }
    }, ...options);
    try { return await operation(); } finally { prisma.$transaction = transact; }
  };

  for (const kind of ['personal', 'company']) {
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
      const reply = await afterRead(prisma, '$transaction', async () => {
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
      } else assert.equal((await prisma.agentRunner.findUniqueOrThrow({ where: { id: reply.runner.id } })).state, 'working');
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
      await assert.rejects(retry(250, stale ? have : [], null, client), error => error === interrupted);
      assert.equal(reports, 1);
      const live = await prisma.appToken.findMany({ where: { runnerId, userId: ada.userId, isRevoked: false,
        tokenExpiresAt: { gt: new Date(deadline + 250) } }, select: { id: true } });
      const adopted = used === 'both' ? [earlier, later] : [used === 'earlier' ? earlier : later];
      for (const seat of adopted) {
        assert.ok(live.some(row => row.id === seat.tokenId));
        assert.equal((await use(seat, 300)).success, true);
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
      const check = async ({ token }) => {
        const auth = loadMiddleware(Date);
        const attempt = () => authenticateToken(auth, token);
        assert.equal((await startTimeout(attempt)).success, true);
        let completed = false;
        const result = await afterRead(prisma, '$transaction', () => {
          completed = true;
          throw new Error('commit interrupted');
        }, attempt);
        assert.ok(completed);
        assert.equal(result.success, true);
      };
      const first = await fetchAda(box);
      await check(first);
      await prisma.appToken.update({ where: { id: first.tokenId }, data: { tokenExpiresAt: new Date(Date.now() + 86_400_000) } });
      const replacement = await fetchAda(box, [first.tokenId]);
      assert.equal(await me(replacement.token), 200);
      assert.equal(await me(first.token), 401);
      await check(replacement);
    });
  }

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

  await t.test("company runner: the owner's runner keeps its token and its renewal beside the company runner's", async () => {
    const personal = await personalBox(), own = await fetchAda(personal);
    const box = await company('shared'), shared = await fetchAda(box);
    assert.equal(await me(shared.token), 200);
    assert.equal(await me(own.token), 200);
    const state = async () => (await runners.fetchedBy(prisma, [ada.userId])).get(ada.userId).state;
    assert.equal(await state(), 'held');
    await prisma.appToken.updateMany({ where: { id: { in: [own.tokenId, shared.tokenId] } }, data: { tokenExpiresAt: new Date(Date.now() + 86400000) } });
    const next = await fetchAda(personal, [own.tokenId]), replacement = await fetchAda(box, [shared.tokenId]);
    assert.equal(await state(), 'renewing');
    assert.equal(await me(replacement.token), 200);
    assert.equal(await me(shared.token), 401);
    assert.equal(await me(own.token), 200);
    assert.equal(await me(next.token), 200);
    assert.equal(await me(own.token), 401);
    assert.equal(await me(replacement.token), 200);
    assert.equal(await state(), 'held');
    assert.equal(await remove(lvAdmin, box.id), 200);
  });

  await t.test('company runner: removing or renewing it revokes only its own tokens, at once', async () => {
    const own = await fetchAda(await personalBox());
    const box = await company('renew'), shared = await fetchAda(box);
    for (const as of [lvMember, stranger]) {
      assert.equal(await remove(as, box.id), 404);
      assert.equal(await renew(as, box.id), 404);
    }
    assert.equal(await me(shared.token), 200);
    assert.equal(await renew(lvAdmin, box.id), 200);
    assert.equal(await me(shared.token), 401);
    assert.equal(await me(own.token), 200);
    const fresh = await fetchAda(box);
    assert.equal(await me(fresh.token), 200);
    assert.equal(await remove(lvAdmin, box.id), 200);
    assert.equal((await ask(box.credential))[0], 401);
    assert.equal(await me(fresh.token), 401);
    assert.equal(await me(own.token), 200);
  });

  await t.test('company runner: a paused runner stores its figure without making it available', async () => {
    const box = await company('rooms');
    const [, result] = await post(fetchRoute.POST, box.credential, { state: 'paused', rooms: [{ seat: ada.id, room: 90, program: 'x' }] });
    assert.equal(result.notStored, undefined);
    assert.equal((await prisma.agentSeatRoom.findFirstOrThrow({ where: { seatId: ada.id, runnerId: box.id } })).room, 90);
    assert.notEqual((await prisma.agentSeat.findUniqueOrThrow({ where: { id: ada.id } })).room, 90);
    assert.equal((await list(lvMember))[1].company.find(row => row.id === box.id).state, 'paused');
    assert.equal(await prisma.appAuditLog.count({ where: { actorId: ada.userId, action: 'agent_seat.no_room' } }), 0);
  });

  await t.test('deleting the workspace during a runner list excludes delegated runners', async () => {
    const [status, view] = await afterRead(prisma.agentRunner, 'findMany', () => prisma.workspace.delete({ where: { id: 'lv' } }), () => list(lvOwner));
    assert.ok(status === 404 || (status === 200 && view.runners.every(row => row.ownerId === lvOwner)));
  });

  await t.test('a runner whose person left the workspace, or whose pairing ran out, is refused; and pairings are capped', async () => {
    const gone = await pair('gone');
    signedIn = other;
    assert.equal((await post(admitRoute.POST, null, { code: gone.code }, { workspaceId: 'w' }))[0], 201);
    assert.equal((await ask(gone.credential))[0], 200);
    await prisma.workspaceMember.updateMany({ where: { userId: other }, data: { status: false } });
    assert.equal((await ask(gone.credential))[0], 401);
    // Switched off between the ask's first look and the making of a token: the token is not made.
    await prisma.workspaceMember.updateMany({ where: { userId: other }, data: { status: true } });
    const live = () => prisma.appToken.count({ where: { userId: theirs.userId, isRevoked: false } });
    const before = await live(), find = prisma.agentSeat.findMany;
    prisma.agentSeat.findMany = async (...args) => {
      const found = await find.apply(prisma.agentSeat, args);
      if (args[0]?.where?.ownerId === other) await prisma.workspaceMember.updateMany({ where: { userId: other }, data: { status: false } });
      return found;
    };
    try { assert.equal((await ask(gone.credential))[0], 401); } finally { prisma.agentSeat.findMany = find; }
    assert.equal(await live(), before);

    const late = await pair('late');
    await prisma.agentRunner.updateMany({ where: { pairingCode: late.code.replace('-', '') }, data: { pairingExpiresAt: new Date(Date.now() - 1000) } });
    assert.equal((await ask(late.credential))[0], 401);
    signedIn = person;
    assert.equal((await post(admitRoute.POST, null, { code: late.code }, { workspaceId: 'w' }))[1].code, 'code_not_found');
    // Starting a pairing clears the ones that ran out, then counts.
    for (let index = 0; index < 50; index++) await pair(`waiting-${index}`);
    assert.equal(await prisma.agentRunner.count({ where: { name: 'late' } }), 0);
    const [status, busy] = await post(pairRoute.POST, null, { name: 'one-too-many' });
    assert.deepEqual([status, busy.error], [429, 'pairing_busy']);
  });
});

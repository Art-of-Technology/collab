const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { Prisma } = require('@prisma/client');
const { load } = require('../security/helpers.cjs');
const { seatsDatabase } = require('./seats-db.cjs');

// Token-facing routes accept only cuid-shaped ids.
const owner = 'cowner00001', person = 'cperson0001', viewer = 'cviewer0001';
const A = 'cprojecta001', B = 'cprojectb001';
const scopes = ['issues:read', 'issues:write', 'user:read'];
const ago = seconds => new Date(Date.now() - seconds * 1000);

const insertConflict = async meta => {
  class HandoffError extends Error { constructor(code, message, status) { super(message); this.code = code; this.status = status; } }
  const prisma = { issue: { findFirst: async () => ({ id: 'i' }) }, agentRun: { findMany: async () => [] },
    $transaction: async () => { throw Object.assign(new Error('unique'), { code: 'P2002', meta }); } };
  const { checkout } = load('src/lib/agent-runs.ts', { zod: require('zod'), '@/lib/prisma': { prisma }, '@/lib/issue-finder': {}, '@/lib/permissions': {},
    '@/lib/agent-tokens': { AGENT_APP_SLUG: 'collab-agent' },
    '@/lib/agent-seats': { HandoffError, seatFor: async () => null, seatWriteGuard: async () => {} } }, { Date });
  return checkout({ user: { id: person }, workspace: { id: 'w' } }, { issue: 'i', generation: 'g', runner: 'r' });
};

test('a unique-index refusal on the insert is answered as already_running', async () => {
  await assert.rejects(insertConflict(), { code: 'already_running', status: 409 });
});

test('a unique-index refusal on the seat index is answered as seat_running', async () => {
  await assert.rejects(insertConflict({ target: ['seatId'] }), { code: 'seat_running', status: 409, message: 'The seat is already running' });
});

let db;
after(() => db?.stop());

test('runs: checkout, the lease, lost runs and who may clear them', async t => {
  db = await seatsDatabase(async prisma => {
    await prisma.user.createMany({ data: [owner, person, viewer].map(id => ({ id, name: id, email: `${id}@example.test` })) });
    await prisma.workspace.create({ data: { id: 'w', name: 'w', slug: 'w', ownerId: owner } });
    await prisma.workspaceMember.createMany({ data: [{ workspaceId: 'w', userId: person }, { workspaceId: 'w', userId: viewer, role: 'VIEWER' }] });
    // A has three statuses in the "in progress" group: one switched off, and "doing" stored before "in_progress" but ordered after it.
    // B has none.
    for (const [id, statuses] of [[A, { old_progress: -1, to_do: 0, doing: 3, in_progress: 1, in_review: 2, done: 4 }], [B, { to_do: 0, done: 1 }]]) {
      await prisma.project.create({ data: { id, workspaceId: 'w', name: id, slug: id, issuePrefix: id === A ? 'AA' : 'BB' } });
      await prisma.projectStatus.createMany({ data: Object.entries(statuses).map(([name, order]) => ({ id: `${id}-${name}`, projectId: id, name, displayName: name,
        order, isFinal: name === 'done', isActive: name !== 'old_progress' })) });
      // Both projects have their repository connected, as a project whose seats take issues does. It is `tests/agents/runs-repository.test.cjs` that works it out.
      await prisma.repository.create({ data: { projectId: id, githubRepoId: id, owner: 'acme', name: id, fullName: `acme/${id}`, webhookSecret: 'secret' } });
    }
    for (const [id, slug] of [['agent-app', 'collab-agent'], ['person-app', 'collab-cli']]) {
      await prisma.app.create({ data: { id, name: slug, slug, publisherId: 'system', status: 'PUBLISHED', visibility: 'PRIVATE', isSystemApp: true,
        scopes: { create: scopes.map(scope => ({ scope })) } } });
    }
  });
  // The application's client, so Trash is hidden here as it is in production.
  const raw = db.prisma;
  const prisma = raw.$extends(load('src/lib/issue-visibility.ts').issueVisibilityExtension(Prisma.dmmf.datamodel.models));
  await raw.rolePermission.create({ data: { workspaceId: 'w', role: 'MEMBER', permission: 'ASSIGN_TASK' } });

  const crypto = { encryptToken: async value => Buffer.from(value), decryptToken: async data => Buffer.from(data).toString(), getEncryptionKey: () => {} };
  const zod = require('zod');
  const response = { NextResponse: Response };
  const globals = { console, URL, Date, Buffer };
  const handoffs = load('src/lib/agent-handoffs.ts', { 'node:crypto': require('node:crypto'), 'node:buffer': require('node:buffer'), zod,
    '@/lib/prisma': { prisma }, '@/lib/issue-finder': load('src/lib/issue-finder.ts', { '@/lib/prisma': { prisma } }), '@/lib/oauth-scopes': load('src/lib/oauth-scopes.ts') }, { Date });
  const tokens = load('src/lib/agent-tokens.ts', { crypto: require('node:crypto'), '@/lib/prisma': { prisma }, '@/lib/apps/crypto': crypto }, { Buffer, Date });
  const seats = load('src/lib/agent-seats.ts', { '@/lib/prisma': { prisma }, '@/lib/agent-handoffs': handoffs, '@/lib/agent-tokens': tokens,
    '@/lib/issue-assignee': load('src/lib/issue-assignee.ts', { './agent-handoffs': handoffs }) }, { Date });
  const middleware = load('src/lib/apps/auth-middleware.ts', { crypto: require('node:crypto'), 'next/server': response,
    '@/lib/apps/crypto': crypto, '@/lib/oauth-scopes': load('src/lib/oauth-scopes.ts'), '@/lib/post-access': load('src/lib/post-access.ts'),
    '@/lib/auth-error-diagnostics': load('src/lib/auth-error-diagnostics.ts'), '@/lib/prisma': { prisma } }, globals);
  let session = person, forge = false;
  class ForgeProjectWriteError extends Error {}
  const deps = { '@/lib/forge/legacy-write-guard': { ForgeProjectWriteError,
    assertLegacyIssueWriteAllowed: async () => { if (forge) throw new ForgeProjectWriteError('Use the Forge board'); } }, zod, 'next/server': response, '@/lib/prisma': { prisma }, '@/lib/apps/auth-middleware': middleware, '@/lib/agent-seats': seats,
    '@/lib/agent-handoff-http': load('src/lib/agent-handoff-http.ts', { zod, 'next/server': response, './agent-handoffs': handoffs }, globals),
    '@/lib/issue-finder': load('src/lib/issue-finder.ts', { '@/lib/prisma': { prisma } }),
    '@/lib/permissions': load('src/lib/permissions.ts', { './prisma': { prisma } }, { console }),
    '@/lib/session': { getCurrentUser: async () => session && { id: session } }, '@/lib/agent-tokens': tokens };
  deps['@/lib/agent-runs'] = load('src/lib/agent-runs.ts', deps, { Date });
  const inboxRoute = load('src/app/api/apps/auth/seats/me/inbox/route.ts', deps, globals);
  const runs = load('src/app/api/apps/auth/runs/route.ts', deps, globals);
  const one = load('src/app/api/apps/auth/runs/[id]/route.ts', deps, globals);
  const clearRoute = load('src/app/api/issues/[issueId]/runs/[runId]/clear/route.ts', deps, globals);

  const seat = async (name, projectId, role = 'developer') => {
    const made = await seats.createSeat({ workspaceId: 'w', actorId: owner, projectId, role, ownerId: person, name, expiresInDays: 30 });
    return { ...made.seat, token: made.token.token };
  };
  const devA = await seat('dev-a', A), otherA = await seat('other-a', A), devB = await seat('dev-b', B), release = await seat('release-a', A, 'release');
  const personToken = 'collab_person_token';
  await raw.appToken.create({ data: { appId: 'person-app', workspaceId: 'w', userId: person, installationId: null,
    accessToken: Buffer.from(personToken).toString('base64'), scopes } });

  /** Calls a token route and returns [status, body]. */
  const call = async (handler, token, { body, id } = {}) => {
    const reply = await handler(new Request('https://collab.test/api', { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}` },
      ...(body && { body: JSON.stringify(body) }) }), { params: Promise.resolve({ id }) });
    return [reply.status, await reply.json()];
  };
  const checkout = (token, issue, generation = 'g1') => call(runs.POST, token, { body: { issue: issue.issueKey, generation, runner: 'test' } });
  const act = (token, id, event, generation = 'g1') => call(one.PATCH, token, { id, body: { event, generation } });
  const read = (token, id) => call(one.GET, token, { id });
  const inbox = async token => (await call(inboxRoute.GET, token))[1].items;
  const clear = async (target, runId) => {
    const reply = await clearRoute.POST(new Request('https://collab.test/api', { method: 'POST' }), { params: Promise.resolve({ issueId: target.issueKey, runId }) });
    return [reply.status, await reply.json()];
  };
  const refused = async (pending, status, code) => {
    const [got, body] = await pending;
    assert.deepEqual([got, body.error], [status, code]);
  };
  let count = 0;
  /** An issue assigned to `to` (a seat or a user id), in status `status` of its project. */
  const issue = async (to, { project = to?.projectId ?? A, status = 'to_do', ...data } = {}) => {
    const userId = to?.userId ?? to;
    const made = await raw.issue.create({ data: { workspaceId: 'w', projectId: project, title: `Issue ${++count}`, issueKey: `K-${count}`,
      statusId: `${project}-${status}`, assigneeId: userId, createdAt: ago(900), ...data } });
    if (userId) await raw.issueAssignee.create({ data: { issueId: made.id, userId, role: 'ASSIGNEE', status: 'APPROVED', assignedAt: ago(600), approvedAt: ago(600) } });
    return made;
  };
  const stored = id => raw.agentRun.findUniqueOrThrow({ where: { id } });
  const statusOf = async target => (await raw.issue.findUniqueOrThrow({ where: { id: target.id } })).statusId;
  const lapse = id => raw.agentRun.update({ where: { id }, data: { leaseUntil: ago(1) } });
  const activities = (target, action) => raw.issueActivity.findMany({ where: { itemId: target.id, action } });

  // A refusal can leave the seat busy. Give each case a free seat.
  t.afterEach(async () => {
    await raw.agentRun.updateMany({ where: { endedAt: null, state: { in: ['running', 'waiting'] } }, data: { state: 'stopped', endedAt: new Date() } });
  });

  await t.test('rule 4: two checkouts at the same moment give one run and one already_running, and the issue starts', async () => {
    const target = await issue(devA);
    const replies = await Promise.all([checkout(devA.token, target, 'g1'), checkout(devA.token, target, 'g2')]);
    assert.deepEqual(replies.map(([status]) => status).sort(), [200, 409]);
    assert.equal(replies.find(([status]) => status === 409)[1].error, 'already_running');
    const { run } = replies.find(([status]) => status === 200)[1];
    assert.deepEqual([run.issueId, run.state], [target.id, 'running']);
    const lease = Date.parse(run.leaseUntil) - Date.now();
    assert.ok(lease > 55_000 && lease <= 60_000, `lease of ${lease} ms`);
    assert.equal(await raw.agentRun.count({ where: { issueId: target.id } }), 1);
    assert.equal((await stored(run.id)).seatId, devA.id);
    // The first status of the group that is in use, by order.
    const started = await raw.issue.findUniqueOrThrow({ where: { id: target.id } });
    assert.deepEqual([started.statusId, started.status, started.statusValue], [`${A}-in_progress`, 'in_progress', 'in_progress']);
    assert.ok(started.firstStartedAt && started.lastProgressAt);
    const [moved] = await activities(target, 'STATUS_CHANGED');
    assert.deepEqual([moved.oldStatusId, moved.newStatusId, moved.userId], [`${A}-to_do`, `${A}-in_progress`, devA.userId]);
    // A later checkout is refused the same way, and never offered: the run is open.
    await refused(checkout(devA.token, target, 'g3'), 409, 'already_running');
    assert.deepEqual(await inbox(devA.token), []);
  });

  await t.test('checkout leaves the status alone where the project has no "in progress" status, and where the issue is in one already', async () => {
    const plain = await issue(devB);
    assert.equal((await checkout(devB.token, plain))[0], 200);
    assert.equal(await statusOf(plain), `${B}-to_do`);
    const doing = await issue(devA, { status: 'doing' });
    assert.equal((await checkout(devA.token, doing))[0], 200);
    assert.equal(await statusOf(doing), `${A}-doing`);
    assert.deepEqual(await activities(doing, 'STATUS_CHANGED'), []);
    for (const target of [plain, doing]) {
      const updated = await raw.issue.findUniqueOrThrow({ where: { id: target.id } });
      assert.ok(updated.firstStartedAt && updated.lastProgressAt);
    }
  });

  await t.test('an agent token that is not a seat takes nothing, even an issue assigned to it', async () => {
    const agent = await tokens.createAgentToken({ workspaceId: 'w', actorId: owner, name: 'non-seat', access: 'write', expiresInDays: 30 });
    const account = await raw.appToken.findUniqueOrThrow({ where: { id: agent.id } });
    const target = await issue(account.userId);
    await refused(checkout(agent.token, target), 403, 'seat_required');
    assert.equal(await raw.agentRun.count({ where: { issueId: target.id } }), 0);
    assert.equal(await statusOf(target), `${A}-to_do`);
  });

  await t.test('a run marked lost is not revived by a renew that judged the lease before it lapsed', async () => {
    const target = await issue(devA);
    const { run } = (await checkout(devA.token, target))[1];
    // What that renew meets: the mark is there, and by its own, earlier clock the lease still holds.
    await raw.agentRun.update({ where: { id: run.id }, data: { state: 'lost' } });
    await refused(act(devA.token, run.id, 'renew'), 409, 'run_fenced');
    assert.equal((await stored(run.id)).state, 'lost');
    assert.equal((await act(devA.token, run.id, 'close'))[0], 200);
  });

  await t.test('rule 5: a lapsed lease is lost on the next read, needs a person or the runner\'s close, and then resumes', async () => {
    const target = await issue(devA, { priority: 'low' });
    const { run } = (await checkout(devA.token, target))[1];
    await lapse(run.id);
    // Several readers at once report it once.
    const reads = await Promise.all([devA.token, devA.token, otherA.token, personToken].map(inbox));
    assert.equal(reads[0].some(item => item.issueId === target.id), false);
    assert.equal((await stored(run.id)).state, 'lost');
    const [lost] = await activities(target, 'AGENT_RUN_LOST');
    assert.deepEqual([lost.userId, lost.projectId, JSON.parse(lost.details).runId], [devA.userId, A, run.id]);
    // Reading again does not report it again.
    await inbox(devA.token);
    assert.equal((await activities(target, 'AGENT_RUN_LOST')).length, 1);

    await refused(checkout(devA.token, target, 'g2'), 409, 'needs_person');
    // Lost is the end of that session's lease: it cannot renew its way back, and another generation cannot close it.
    await refused(act(devA.token, run.id, 'renew'), 409, 'run_fenced');
    await refused(act(devA.token, run.id, 'close', 'g2'), 409, 'run_fenced');
    await refused(act(otherA.token, run.id, 'close'), 404, 'not_found');
    assert.equal((await stored(run.id)).state, 'lost');

    const [status, closed] = await act(devA.token, run.id, 'close');
    assert.deepEqual([status, closed.run.state], [200, 'stopped']);
    assert.ok(closed.run.endedAt);
    const items = await inbox(devA.token);
    assert.deepEqual(items.filter(item => item.issueId === target.id).map(item => [item.issueId, item.reason]), [[target.id, 'resume']]);
    // And it can be taken again.
    assert.equal((await checkout(devA.token, target, 'g2'))[0], 200);
  });

  await t.test('a lease that lapsed is lost whoever reads first: a checkout, a renew, or reading the run', async () => {
    const byCheckout = await issue(devA);
    const first = (await checkout(devA.token, byCheckout))[1].run;
    await lapse(first.id);
    await refused(checkout(devA.token, byCheckout, 'g2'), 409, 'needs_person');
    assert.equal((await stored(first.id)).state, 'lost');

    const byRenew = await issue(devA);
    const second = (await checkout(devA.token, byRenew))[1].run;
    await lapse(second.id);
    await refused(act(devA.token, second.id, 'renew'), 409, 'run_fenced');
    assert.equal((await stored(second.id)).state, 'lost');

    const byRead = await issue(devA);
    const third = (await checkout(devA.token, byRead))[1].run;
    await lapse(third.id);
    const [status, body] = await read(devA.token, third.id);
    assert.deepEqual([status, body.run.state, body.run.ask], [200, 'lost', null]);
    // A run is read by the account that holds it.
    await refused(read(otherA.token, third.id), 404, 'not_found');
    for (const run of [first, second, third]) assert.equal((await act(devA.token, run.id, 'close'))[0], 200);
  });

  await t.test('a renew within the lease extends it; another generation, or a run that ended, is fenced', async () => {
    const target = await issue(devA);
    const { run } = (await checkout(devA.token, target))[1];
    await raw.agentRun.update({ where: { id: run.id }, data: { leaseUntil: new Date(Date.now() + 5000) } });
    const [status, renewed] = await act(devA.token, run.id, 'renew');
    assert.equal(status, 200);
    assert.ok(Date.parse(renewed.run.leaseUntil) - Date.now() > 55_000);
    const [readStatus, current] = await read(devA.token, run.id);
    assert.equal(readStatus, 200);
    for (const reply of [renewed, current]) {
      assert.equal(reply.run.issueKey, target.issueKey);
      assert.ok(Math.abs(Date.parse(reply.now) - Date.now()) < 5000);
    }
    await refused(act(devA.token, run.id, 'renew', 'g2'), 409, 'run_fenced');
    assert.equal((await act(devA.token, run.id, 'close'))[0], 200);
    await refused(act(devA.token, run.id, 'renew'), 409, 'run_fenced');
    await refused(act(devA.token, run.id, 'close'), 409, 'run_fenced');
    await refused(call(one.PATCH, devA.token, { id: run.id, body: { event: 'finish', generation: 'g1' } }), 400, 'invalid_request');
  });

  await t.test("a release seat's unfinished run is cleared only by a person with the assign permission", async () => {
    const target = await issue(release, { agentRequestRole: 'release' });
    const { run } = (await checkout(release.token, target))[1];
    await refused(act(release.token, run.id, 'close'), 409, 'needs_person');
    assert.equal((await stored(run.id)).state, 'running');
    // A run that is still held cannot be cleared.
    await refused(clear(target, run.id), 409, 'not_lost');
    await lapse(run.id);
    await refused(act(release.token, run.id, 'close'), 409, 'needs_person');

    session = null;
    assert.equal((await clear(target, run.id))[0], 401);
    session = viewer;
    await refused(clear(target, run.id), 403, 'forbidden');
    session = 'cstranger001';
    await refused(clear(target, run.id), 404, 'not_found');
    session = person;
    // The run is named together with its issue.
    await refused(clear(await issue(devA), run.id), 404, 'not_found');
    assert.equal((await stored(run.id)).state, 'lost');

    const [status, cleared] = await clear(target, run.id);
    assert.deepEqual([status, cleared.run.state], [200, 'stopped']);
    const [entry] = await activities(target, 'AGENT_RUN_CLEARED');
    assert.deepEqual([entry.userId, JSON.parse(entry.details).runId], [person, run.id]);
    assert.deepEqual((await inbox(release.token)).map(item => [item.issueId, item.reason]), [[target.id, 'resume']]);
    await refused(clear(target, run.id), 409, 'not_lost');
    // Clearing is itself a read: a lease that lapsed unseen is lost by then.
    const again = (await checkout(release.token, target, 'g2'))[1].run;
    await lapse(again.id);
    assert.equal((await clear(target, again.id))[1].run.state, 'stopped');
  });

  await t.test("a person's run has no lease, is never lost, and starting again returns the run that is open", async () => {
    const target = await issue(person);
    const [status, { run }] = await checkout(personToken, target);
    assert.deepEqual([status, run.leaseUntil, run.state], [200, null, 'running']);
    assert.equal((await stored(run.id)).seatId, null);
    await raw.agentRun.update({ where: { id: run.id }, data: { startedAt: ago(86_400) } });
    await inbox(personToken);
    assert.equal((await stored(run.id)).state, 'running');
    // Starting again changes nothing, on the run or on the issue.
    const before = await raw.issue.update({ where: { id: target.id }, data: { statusId: `${A}-in_review` } });
    const [again, second] = await checkout(personToken, target, 'g2');
    assert.deepEqual([again, second.run.id, second.run.generation], [200, run.id, 'g1']);
    assert.deepEqual(await raw.issue.findUniqueOrThrow({ where: { id: target.id } }), before);
    assert.equal((await activities(target, 'STATUS_CHANGED')).length, 1);
    assert.deepEqual([(await act(personToken, run.id, 'renew'))[0], (await stored(run.id)).leaseUntil], [200, null]);
    assert.equal((await act(personToken, run.id, 'close'))[1].run.state, 'stopped');
  });

  await t.test("a person's run that was left open is cleared by a person who may assign, since it can never become lost", async () => {
    const target = await issue(person);
    const { run } = (await checkout(personToken, target))[1];
    await raw.issue.update({ where: { id: target.id }, data: { assigneeId: devA.userId } });
    await refused(checkout(devA.token, target), 409, 'already_running');
    session = viewer;
    await refused(clear(target, run.id), 403, 'forbidden');
    session = owner;
    const [status, cleared] = await clear(target, run.id);
    session = person;
    assert.deepEqual([status, cleared.run.state], [200, 'stopped']);
    assert.equal((await activities(target, 'AGENT_RUN_CLEARED'))[0].userId, owner);
    assert.equal((await checkout(devA.token, target))[0], 200);
  });

  await t.test('rejected checkout sweeps lapsed runs in the workspace', async () => {
    for (const rejected of ['unknown', 'forge']) {
      const target = await issue(devA);
      const run = (await checkout(devA.token, target))[1].run;
      await lapse(run.id);
      forge = rejected === 'forge';
      try {
        await refused(checkout(devA.token, rejected === 'unknown' ? { issueKey: 'K-0' } : target),
          rejected === 'unknown' ? 404 : 409, rejected === 'unknown' ? 'not_found' : 'forge_connected_project');
      } finally { forge = false; }
      assert.equal((await stored(run.id)).state, 'lost');
      assert.equal((await activities(target, 'AGENT_RUN_LOST')).length, 1);
      await act(devA.token, run.id, 'close');
    }
  });

  await t.test('seats and people cannot take each other\'s issues, and a seat takes nothing outside its project', async () => {
    const ofSeat = await issue(devA), ofPerson = await issue(person), free = await issue(null);
    await refused(checkout(personToken, ofSeat), 403, 'not_assigned');
    await refused(checkout(devA.token, ofPerson), 403, 'not_assigned');
    await refused(checkout(otherA.token, ofSeat), 403, 'not_assigned');
    await refused(checkout(devA.token, free), 403, 'not_assigned');
    // Even one that carries its name.
    const elsewhere = await issue(devA.userId, { project: B });
    await refused(checkout(devA.token, elsewhere), 403, 'wrong_project');
    const trashed = await issue(devA);
    await raw.issue.update({ where: { id: trashed.id }, data: { deletedAt: new Date() } });
    await refused(checkout(devA.token, trashed), 404, 'not_found');
    await refused(checkout(devA.token, { issueKey: 'K-0' }), 404, 'not_found');
    await refused(call(runs.POST, devA.token, { body: { issue: ofSeat.issueKey, generation: 'g1' } }), 400, 'invalid_request');
    assert.equal(await raw.agentRun.count({ where: { issueId: { in: [ofSeat.id, ofPerson.id, free.id, elsewhere.id, trashed.id] } } }), 0);

    const retired = await seat('dev-retired', A);
    const left = await issue(retired);
    await seats.retireSeat({ workspaceId: 'w', actorId: owner, seatId: retired.id });
    await raw.issue.update({ where: { id: left.id }, data: { assigneeId: retired.userId } });
    await refused(checkout(retired.token, left), 403, 'seat_scope');
  });

  await t.test('review focus 1: an issue reassigned while its run is open fences the run and changes nothing', async () => {
    const target = await issue(devA);
    const { run } = (await checkout(devA.token, target))[1];
    await raw.issue.update({ where: { id: target.id }, data: { assigneeId: person } });
    const before = await stored(run.id);
    await refused(act(devA.token, run.id, 'renew'), 409, 'run_fenced');
    assert.deepEqual(await stored(run.id), before);
    assert.deepEqual([await statusOf(target), (await raw.issue.findUniqueOrThrow({ where: { id: target.id } })).assigneeId], [`${A}-in_progress`, person]);
    // The new owner cannot start until the old session is confirmed gone, which its runner can still do.
    await refused(checkout(personToken, target), 409, 'already_running');
    assert.equal((await act(devA.token, run.id, 'close'))[1].run.state, 'stopped');
    assert.equal((await checkout(personToken, target))[0], 200);
  });

  const waitForBlocked = async (tx, pid, lock = '') => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      await tx.$executeRaw`SELECT pg_stat_clear_snapshot()`;
      const rows = await tx.$queryRaw`SELECT pid FROM pg_locks JOIN pg_stat_activity USING (pid)
        WHERE NOT granted AND ${pid} = ANY(pg_blocking_pids(pid)) AND query LIKE ${`%${lock}%`}`;
      if (rows.length) return rows[0].pid;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail(`no transaction waited on backend ${pid} for ${lock}`);
  };
  const waitForCheckout = async (tx, lock) => {
    const [{ pid }] = await tx.$queryRaw`SELECT pg_backend_pid() AS pid`;
    return waitForBlocked(tx, pid, lock);
  };

  /** Holds `change` open in a transaction, starts a checkout, shows it waits on `lock`, then lets the change commit. */
  const during = async (change, lock, target, by) => {
    let taking;
    await raw.$transaction(async tx => {
      await change(tx);
      taking = checkout(by.token, target);
      await waitForCheckout(tx, lock);
    }, { timeout: 15000 });
    return taking;
  };

  await t.test('a checkout waits for a reassignment or a retirement that is under way and then sees it', async () => {
    const reassigned = await issue(devA);
    await refused(during(tx => tx.issue.update({ where: { id: reassigned.id }, data: { assigneeId: person } }), '"Issue"%FOR UPDATE', reassigned, devA), 403, 'not_assigned');
    // Retiring a seat locks its row first, as here, and a retired seat takes nothing.
    const leaving = await seat('dev-leaving', A);
    const kept = await issue(leaving);
    await refused(during(tx => tx.agentSeat.update({ where: { id: leaving.id }, data: { retiredAt: new Date() } }), '"AgentSeat"%FOR SHARE', kept, leaving), 403, 'seat_scope');
    assert.equal(await raw.agentRun.count({ where: { issueId: { in: [reassigned.id, kept.id] } } }), 0);
  });

  await t.test("a Forge-connected project's issue is not taken here", async () => {
    const target = await issue(devA);
    forge = true;
    try { await refused(checkout(devA.token, target), 409, 'forge_connected_project'); } finally { forge = false; }
    assert.equal(await statusOf(target), `${A}-to_do`);
  });

  await t.test('a seat cannot be retired while it holds a run, and a seat token reaches the run routes only for its own work', async () => {
    const target = await issue(otherA);
    const { run } = (await checkout(otherA.token, target))[1];
    await assert.rejects(seats.retireSeat({ workspaceId: 'w', actorId: owner, seatId: otherA.id }), error => error.code === 'already_running');
    await refused(act(devA.token, run.id, 'renew'), 404, 'not_found');
    await refused(read(personToken, run.id), 404, 'not_found');
    assert.equal((await act(otherA.token, run.id, 'close'))[0], 200);
  });
  const browserOrigin = 'https://collab.test';
  const secret = 'test-only-session-signing-secret';
  const { NextRequest } = require('next/server');
  const jwt = require('next-auth/jwt');
  const cookie = async (userId, maxAge = 3600) => `__Secure-next-auth.session-token=${await jwt.encode({ token: { sub: userId }, secret, maxAge })}`;
  const answerRoute = (mode = 'nextauth') => {
    const routeGlobals = { ...globals, process: { env: { NEXTAUTH_URL: browserOrigin, NEXTAUTH_SECRET: secret, COLLAB_AUTH_MODE: mode } } };
    return load('src/app/api/issues/[issueId]/runs/[runId]/answer/route.ts', {
      ...deps, '@/lib/gateway-identity': load('src/lib/gateway-identity.ts', { 'node:crypto': require('node:crypto') }, routeGlobals),
      'next-auth/jwt': { getToken: options => jwt.getToken({ ...options, secureCookie: true, secret }) },
    }, routeGlobals);
  };
  const answer = async (target, runId, questionId, headers, body = { questionId, decision: 'approved' }, mode) => {
    const route = answerRoute(mode);
    assert.equal(route.GET, undefined);
    const reply = await route.POST(new NextRequest(`${browserOrigin}/api/issues/${target.issueKey}/runs/${runId}/answer`, {
      method: 'POST', headers: { Origin: browserOrigin, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    }), { params: Promise.resolve({ issueId: target.issueKey, runId }) });
    return [reply.status, await reply.json()];
  };
  const ask = (token, id, ask, generation = 'g1') => call(one.PATCH, token, { id, body: { event: 'ask', generation, ask } });

  await t.test('only the run holder adds immutable questions, one at a time, and the owner is notified once', async () => {
    const target = await issue(release);
    const { run } = (await checkout(release.token, target))[1];
    await refused(ask(devA.token, run.id, 'another seat'), 404, 'not_found');
    await refused(ask(release.token, run.id, 'wrong generation', 'stale'), 409, 'run_fenced');
    await refused(ask(release.token, run.id, '   '), 400, 'invalid_request');
    await refused(call(one.PATCH, release.token, { id: run.id, body: { event: 'answer', generation: 'g1', decision: 'approved' } }), 400, 'invalid_request');
    const question = '  Merge <script> https://example.test\r\n\t**now**?\n';
    const submissions = await Promise.all([ask(release.token, run.id, question), ask(release.token, run.id, question)]);
    assert.deepEqual(submissions.map(([status]) => status).sort(), [200, 409]);
    assert.equal(submissions.find(([status]) => status === 409)[1].error, 'question_open');
    const accepted = submissions.find(([status]) => status === 200)[1];
    assert.equal(accepted.run.state, 'waiting');
    assert.equal(accepted.run.issueKey, target.issueKey);
    assert.deepEqual(accepted.run.ask, [{ id: accepted.run.ask[0].id, text: question, answer: null }]);
    await refused(ask(release.token, run.id, 'replacement'), 409, 'question_open');
    const [notification] = await raw.notification.findMany({ where: { senderId: release.userId, type: 'ISSUE_RUN_QUESTION' } });
    assert.equal(await raw.notification.count({ where: { senderId: release.userId, type: 'ISSUE_RUN_QUESTION' } }), 1);
    assert.equal(notification.userId, person);
    assert.equal(notification.content, `asked a question on ${target.issueKey}. Open the issue in Collab and select Activity to answer.`);

    const renewed = (await act(release.token, run.id, 'renew'))[1];
    const readBack = (await read(release.token, run.id))[1];
    for (const reply of [renewed, readBack]) {
      assert.equal(reply.run.issueKey, target.issueKey);
      assert.equal(reply.run.state, 'waiting');
      assert.deepEqual(reply.run.ask, accepted.run.ask);
      assert.ok(Math.abs(Date.now() - Date.parse(reply.now)) < 5000);
    }

    const issueRuns = load('src/app/api/issues/[issueId]/runs/route.ts', {
      ...deps, '@/lib/gateway-identity': load('src/lib/gateway-identity.ts', { 'node:crypto': require('node:crypto') }, { process }),
    }, globals);
    const pageRun = async viewer => {
      session = viewer;
      const reply = await issueRuns.GET(new Request(browserOrigin), { params: Promise.resolve({ issueId: target.id }) });
      return (await reply.json()).run;
    };
    assert.deepEqual((await pageRun(person)).question, { id: accepted.run.ask[0].id, text: question });
    assert.equal((await pageRun(owner)).question, undefined);
    session = person;

    const ownerCookie = await cookie(person);
    const id = accepted.run.ask[0].id;
    const answers = await Promise.all([
      answer(target, run.id, id, { Cookie: ownerCookie }, { questionId: id, decision: 'approved', text: 'Go ahead' }),
      answer(target, run.id, id, { Cookie: ownerCookie }, { questionId: id, decision: 'approved', text: 'Go ahead' }),
    ]);
    assert.deepEqual(answers.map(([status]) => status).sort(), [200, 409]);
    const answered = (await read(release.token, run.id))[1];
    assert.equal(answered.run.state, 'running');
    const receipt = answered.run.ask[0].answer;
    assert.deepEqual(receipt, { decision: 'approved', text: 'Go ahead', userId: person, at: receipt.at });
    const entries = await activities(target, 'AGENT_RUN_ANSWERED');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].userId, person);
    assert.equal(entries[0].createdAt.toISOString(), receipt.at);
    assert.equal(JSON.parse(entries[0].details).questionId, id);

    const next = (await ask(release.token, run.id, 'Another question'))[1].run;
    assert.deepEqual(next.ask[0], answered.run.ask[0]);
    const secondId = next.ask[1].id;
    assert.notEqual(secondId, id);
    await refused(answer(target, run.id, id, { Cookie: ownerCookie }), 409, 'question_not_open');
    assert.equal((await answer(target, run.id, secondId, { Cookie: ownerCookie }, { questionId: secondId, decision: 'refused' }))[0], 200);
    assert.equal((await read(release.token, run.id))[1].run.ask[1].answer.decision, 'refused');
    const pending = (await ask(release.token, run.id, 'Leave this unanswered'))[1].run;
    const finished = await call(one.PATCH, release.token, { id: run.id, body: {
      event: 'finish', generation: 'g1', outcome: 'done', note: '## Done\nDone\n## Decisions\nNone\n## Evidence\nTest\n## Next\nNone',
    } });
    assert.equal(finished[0], 200);
    assert.equal((await read(release.token, run.id))[1].run.ask, null);
    await refused(answer(target, run.id, pending.ask[2].id, { Cookie: ownerCookie }), 409, 'question_not_open');
  });

  await t.test("the owner's CLI login cannot answer a question", async () => {
    const own = await issue(person);
    assert.equal((await checkout(personToken, own))[0], 200, 'the CLI login is valid');
    const target = await issue(release);
    const { run } = (await checkout(release.token, target))[1];
    const waiting = await ask(release.token, run.id, 'Approve this?');
    assert.equal(waiting[0], 200);
    await refused(answer(target, run.id, waiting[1].run.ask[0].id, { Authorization: `Bearer ${personToken}` }), 401, 'browser_session_required');
    assert.equal((await stored(run.id)).state, 'waiting');
    await lapse(run.id);
  });

  await t.test('the answer needs a current owner cookie and same-origin POST, and a lost run cannot be answered', async () => {
    const target = await issue(release);
    const { run } = (await checkout(release.token, target))[1];
    const waiting = await ask(release.token, run.id, 'Owner only');
    assert.equal(waiting[0], 200);
    const id = waiting[1].run.ask[0].id;
    const ownerCookie = await cookie(person);
    await refused(answer(target, run.id, id, {}), 401, 'browser_session_required');
    await refused(answer(target, run.id, id, { Cookie: await cookie(owner) }), 403, 'seat_owner_required');
    await refused(answer(target, run.id, id, { Cookie: await cookie(person, -60) }), 401, 'browser_session_required');
    await refused(answer(target, run.id, id, { Authorization: `Bearer ${release.token}` }), 401, 'browser_session_required');
    await refused(answer(target, run.id, id, { Authorization: `Bearer ${ownerCookie.split('=')[1]}` }), 401, 'browser_session_required');
    await refused(answer(target, run.id, id, { Cookie: ownerCookie, Origin: 'https://another.test' }), 403, 'same_origin');
    await refused(answer(target, run.id, id, { Cookie: ownerCookie, Origin: 'https://another.test', Host: 'another.test' }), 403, 'same_origin');
    await refused(answer(target, run.id, id, { Cookie: ownerCookie, Origin: 'null' }), 403, 'same_origin');
    await refused(answer(target, run.id, id, { Cookie: ownerCookie, 'Content-Type': 'text/plain' }), 403, 'same_origin');
    await refused(answer(target, run.id, id, { Cookie: ownerCookie, 'x-collab-email-verified': 'true' }, undefined, 'gateway'), 401, 'browser_session_required');
    assert.equal((await stored(run.id)).state, 'waiting');
    await lapse(run.id);
    await refused(answer(target, run.id, id, { Cookie: ownerCookie }), 409, 'question_not_open');
    assert.equal((await stored(run.id)).state, 'lost');
    assert.equal((await activities(target, 'AGENT_RUN_ANSWERED')).length, 0);
  });

  const { seat: shared } = await seats.createSeat({ workspaceId: 'w', actorId: owner, projectId: A, role: 'developer',
    ownerId: person, name: 'shared', byRunner: true, expiresInDays: 30 });
  const runnerToken = async (name, kind, ownerId, trialSeatId) => {
    const runner = await raw.agentRunner.create({ data: { workspaceId: 'w', name, kind, ownerId, trialSeatId, credentialHash: name, admittedAt: new Date() },
      select: { id: true, name: true, kind: true } });
    const token = 'collab_' + name;
    await raw.appToken.create({ data: { appId: 'agent-app', workspaceId: 'w', userId: shared.userId, runnerId: runner.id,
      accessToken: Buffer.from(token).toString('base64'), scopes, tokenExpiresAt: new Date(Date.now() + 3_600_000) } });
    return { runner, token };
  };
  const local = await runnerToken('local', 'person', person);
  const pool = await runnerToken('stech-pool-1', 'company', null);

  await t.test('a trial checkout leaves the runner available to a token renewal holding the seat account', async () => {
    const trial = await runnerToken('renewal', 'company', null, shared.id);
    const target = await issue(shared);
    let taking;
    const renewed = await tokens.createAgentToken({
      workspaceId: 'w', actorId: shared.userId, name: shared.name, access: 'write', expiresInDays: 30, runnerId: trial.runner.id,
      seat: async tx => {
        taking = checkout(trial.token, target);
        await waitForCheckout(tx);
        await tx.$queryRaw`SELECT id FROM "AgentRunner" WHERE id = ${trial.runner.id} FOR SHARE NOWAIT`;
      },
    });
    assert.ok(renewed.token);
    const [status, { run }] = await taking;
    assert.equal(status, 200);
    assert.equal((await stored(run.id)).runnerId, trial.runner.id);
    assert.equal((await act(renewed.token, run.id, 'renew'))[0], 200);
  });

  await t.test('a trial waits for the owner leaving, then refuses the checkout without spending it', async () => {
    const trial = await runnerToken('owner-leaving', 'company', null, shared.id);
    const target = await issue(shared);
    const change = (db, status) => db.workspaceMember.updateMany({ where: { workspaceId: 'w', userId: person }, data: { status } });
    try {
      await refused(during(tx => change(tx, false), '"WorkspaceMember"%FOR SHARE', target, trial), 403, 'runner_trial_scope');
      assert.equal((await raw.agentRunner.findUniqueOrThrow({ where: { id: trial.runner.id } })).trialUsedAt, null);
      assert.equal(await raw.agentRun.count({ where: { issueId: target.id } }), 0);
    } finally { await change(raw, true); }
  });

  await t.test('a waiting trial starts once only if the outgoing owner becomes an active member', async () => {
    const trial = await runnerToken('owner-transfer', 'company', null, shared.id);
    const target = await issue(shared);
    const member = { workspaceId: 'w', userId: owner };
    const setOwner = (db, ownerId) => db.workspace.update({ where: { id: 'w' }, data: { ownerId } });
    assert.equal(await raw.workspaceMember.count({ where: member }), 0);
    await raw.agentSeat.update({ where: { id: shared.id }, data: { ownerId: owner } });
    try {
      await refused(during(tx => setOwner(tx, person), '"Workspace"%FOR SHARE', target, trial), 403, 'runner_trial_scope');
      assert.equal((await raw.agentRunner.findUniqueOrThrow({ where: { id: trial.runner.id } })).trialUsedAt, null);
      assert.equal(await raw.agentRun.count({ where: { issueId: target.id } }), 0);

      await setOwner(raw, owner);
      const [status, { run }] = await during(async tx => {
        await setOwner(tx, person);
        await tx.workspaceMember.create({ data: { ...member, role: 'OWNER', status: true } });
      }, '"Workspace"%FOR SHARE', target, trial);
      assert.equal(status, 200);
      assert.equal(run.issueId, target.id);
      assert.ok((await raw.agentRunner.findUniqueOrThrow({ where: { id: trial.runner.id } })).trialUsedAt);
      await refused(checkout(trial.token, target), 409, 'runner_trial_used');
      assert.equal(await raw.agentRun.count({ where: { runnerId: trial.runner.id } }), 1);
    } finally {
      await setOwner(raw, owner);
      await raw.workspaceMember.deleteMany({ where: member });
      await raw.agentSeat.update({ where: { id: shared.id }, data: { ownerId: person } });
    }
  });

  await t.test('a trial rechecks both the seat account and the presented token after a concurrent revocation', async () => {
    for (const revoke of [false, true]) {
      const trial = await runnerToken(revoke ? 'token-revoked' : 'seat-disabled', 'company', null, shared.id);
      const target = await issue(shared);
      const member = { workspaceId: 'w', userId: shared.userId };
      let taking;
      try {
        await raw.$transaction(async tx => {
          await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${shared.userId} FOR UPDATE`;
          taking = checkout(trial.token, target);
          await waitForCheckout(tx, '"User"%FOR KEY SHARE');
          if (revoke) await tx.appToken.updateMany({ where: { runnerId: trial.runner.id }, data: { isRevoked: true } });
          else await tx.workspaceMember.updateMany({ where: member, data: { status: false } });
        }, { timeout: 15000 });
        await refused(taking, 403, 'runner_trial_scope');
        assert.equal((await raw.agentRunner.findUniqueOrThrow({ where: { id: trial.runner.id } })).trialUsedAt, null);
        assert.equal(await raw.agentRun.count({ where: { issueId: target.id } }), 0);
      } finally {
        if (!revoke) await raw.workspaceMember.updateMany({ where: member, data: { status: true } });
      }
    }
  });

  for (const [field, changed, original] of [
    ['isSystemApp', false, true],
    ['status', 'SUSPENDED', 'PUBLISHED'],
    ['slug', 'renamed-agent', 'collab-agent'],
  ]) {
    await t.test(`a trial waits for the agent app's ${field} change and refuses checkout without spending it`, async () => {
      const trial = await runnerToken('app-' + field, 'company', null, shared.id);
      const target = await issue(shared);
      const change = (db, value) => db.app.update({ where: { id: 'agent-app' }, data: { [field]: value } });
      try {
        await refused(during(tx => change(tx, changed), '"App"%FOR SHARE', target, trial), 403, 'runner_trial_scope');
        assert.equal((await raw.agentRunner.findUniqueOrThrow({ where: { id: trial.runner.id } })).trialUsedAt, null);
        assert.equal(await raw.agentRun.count({ where: { issueId: target.id } }), 0);
        assert.equal(await statusOf(target), target.statusId);
      } finally { await change(raw, original); }
      assert.equal((await checkout(trial.token, target))[0], 200);
    });
  }

  await t.test('an insert referencing the parent can finish while a trial waits for the project', async () => {
    const trial = await runnerToken('child-insert', 'company', null, shared.id);
    const target = await issue(shared);
    let taking;
    await raw.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "Project" WHERE id = ${A} FOR UPDATE`;
      taking = checkout(trial.token, target);
      await waitForCheckout(tx, '"Project"%FOR SHARE');
      // The child holds a key share on its parent until commit.
      await tx.issue.create({ data: { workspaceId: 'w', projectId: A, parentId: target.id, title: 'Child',
        issueKey: 'K-' + ++count, statusId: A + '-to_do' } });
    }, { timeout: 15000 }).catch(async error => {
      // A failed insert releases the project lock. Let checkout settle before
      // afterEach stops open runs, even on the regression path.
      await Promise.allSettled([taking]);
      throw error;
    });
    const [status, { run }] = await taking;
    assert.equal(status, 200);
    assert.equal((await stored(run.id)).runnerId, trial.runner.id);
  });

  const mode = load('src/lib/agent-mode.ts', { ...deps, '@/lib/agent-handoffs': handoffs }, { Date });
  const claimant = await raw.agentRegistration.create({ data: { workspaceId: 'w', userId: person, name: 'worker' } });
  for (const first of ['checkout', 'carry-over']) {
    await t.test(`trial checkout and mode carry-over complete when ${first} gets the project first`, async () => {
      const trial = await runnerToken('mode-' + first, 'company', null, shared.id);
      const target = await issue(person);
      await raw.agentHandoff.create({ data: { workspaceId: 'w', issueId: target.id, sourceKey: target.id,
        status: 'claimed', content: 'Work in progress', claimedById: claimant.id, claimedOnce: true } });
      const preview = await mode.agentModeState(prisma, A);
      assert.ok(preview.claims.some(claim => claim.issueId === target.id));
      assert.equal(preview.carryTo.userId, devA.userId);
      if (first === 'checkout') await raw.issue.update({ where: { id: target.id }, data: { assigneeId: shared.userId } });
      const carry = () => mode.setAgentMode({ workspaceId: 'w', projectId: A, actorId: owner, mode: 'seats',
        carryOver: [target.id] }).catch(error => error);
      let taking, switching;
      try {
        await raw.$transaction(async tx => {
          await tx.$queryRaw`SELECT id FROM "Project" WHERE id = ${A} FOR UPDATE`;
          if (first === 'checkout') taking = checkout(trial.token, target);
          else switching = carry();
          const firstPid = await waitForCheckout(tx, '"Project"');
          if (first === 'checkout') switching = carry();
          else taking = checkout(trial.token, target);
          await waitForBlocked(tx, firstPid, 'pg_advisory_xact_lock');
        }, { timeout: 15000 });
        const [reply, result] = await Promise.all([taking, switching]);
        const { trialUsedAt } = await raw.agentRunner.findUniqueOrThrow({ where: { id: trial.runner.id } });
        if (first === 'checkout') {
          assert.equal(reply[0], 200);
          assert.equal(result.code, 'invalid_request');
          assert.ok(trialUsedAt);
          assert.equal(await raw.agentRun.count({ where: { issueId: target.id, runnerId: trial.runner.id } }), 1);
        } else {
          assert.equal(result.mode, 'seats');
          assert.equal((await raw.issue.findUniqueOrThrow({ where: { id: target.id } })).assigneeId, devA.userId);
          await refused(reply, 403, 'not_assigned');
          assert.equal(trialUsedAt, null);
          assert.equal(await raw.agentRun.count({ where: { issueId: target.id } }), 0);
        }
      } finally {
        await Promise.allSettled([taking, switching]);
        if (first === 'carry-over') await raw.project.update({ where: { id: A }, data: { agentMode: 'handoffs', agentSwitchedAt: null } });
      }
    });
  }

  await t.test('a trial cannot start in a project the issue moved to during checkout', async () => {
    const trial = await runnerToken('project-move', 'company', null, shared.id);
    const target = await issue(person, { project: B });
    await refused(during(tx => tx.issue.update({ where: { id: target.id }, data: {
      projectId: A, statusId: A + '-to_do', assigneeId: shared.userId,
    } }), '"Issue"%FOR NO KEY UPDATE', target, trial), 403, 'runner_trial_scope');
    assert.equal((await raw.agentRunner.findUniqueOrThrow({ where: { id: trial.runner.id } })).trialUsedAt, null);
    assert.equal(await raw.agentRun.count({ where: { issueId: target.id } }), 0);
    assert.equal((await checkout(trial.token, target))[0], 200);
  });

  await t.test('only the authenticated runner spends its trial when three runners share a seat', async () => {
    const trial = await runnerToken('one-run', 'company', null, shared.id);
    const x = await issue(shared), y = await issue(shared);
    const used = async () => (await raw.agentRunner.findUniqueOrThrow({ where: { id: trial.runner.id } })).trialUsedAt;
    const open = (await checkout(local.token, x))[1].run;
    await refused(checkout(trial.token, y), 409, 'seat_running');
    assert.equal(await used(), null);
    assert.equal((await act(local.token, open.id, 'close'))[0], 200);
    const [status, { run }] = await call(runs.POST, trial.token, { body: { issue: y.issueKey, generation: 'g1', runner: pool.runner.name } });
    assert.equal(status, 200);
    assert.equal((await stored(run.id)).runnerId, trial.runner.id);
    assert.ok(await used());
    assert.equal((await act(trial.token, run.id, 'renew'))[0], 200);
    assert.equal((await act(trial.token, run.id, 'close'))[0], 200);
    await refused(checkout(trial.token, x), 409, 'runner_trial_used');
    assert.equal((await checkout(pool.token, x))[0], 200);
  });

  await t.test('ordinary checkouts still work and a running or waiting seat is refused as seat_running', async () => {
    const x = await issue(shared), y = await issue(shared);
    const { run } = (await checkout(local.token, x))[1];
    await refused(checkout(pool.token, y), 409, 'seat_running');
    assert.equal((await ask(local.token, run.id, 'Continue?'))[1].run.state, 'waiting');
    await refused(checkout(pool.token, y), 409, 'seat_running');
    assert.equal(await raw.agentRun.count({ where: { issueId: y.id } }), 0);
    assert.equal((await act(local.token, run.id, 'close'))[0], 200);
    assert.equal((await checkout(pool.token, y))[0], 200);
    assert.equal((await raw.agentRunner.findUniqueOrThrow({ where: { id: pool.runner.id } })).trialUsedAt, null);
  });

  await t.test('a lost run does not hold its seat, and a hand-run seat is held like any other', async () => {
    const x = await issue(devA), y = await issue(devA);
    const { run } = (await checkout(devA.token, x))[1];
    await refused(checkout(devA.token, y), 409, 'seat_running');
    await lapse(run.id);
    assert.equal((await checkout(devA.token, y))[0], 200);
    assert.equal((await stored(run.id)).state, 'lost');
    await refused(checkout(devA.token, x), 409, 'needs_person');
    const hand = (await read(devA.token, run.id))[1].run;
    assert.deepEqual([hand.runner, hand.account], [null, null]);
  });

  await t.test('a run records the runner of the token that started it and the account label sent, and reads back both', async () => {
    const x = await issue(shared);
    const start = account => call(runs.POST, pool.token, { body: { issue: x.issueKey, generation: 'g1', runner: 'legacy', account } });
    for (const invalid of ['a'.repeat(65), 123, {}, 'bad\u0000label']) await refused(start(invalid), 400, 'invalid_request');
    assert.equal(await raw.agentRun.count({ where: { issueId: x.id } }), 0);
    const [status, { run }] = await start('ops-3');
    assert.equal(status, 200);
    const row = await stored(run.id);
    assert.deepEqual([row.runner, row.runnerId, row.account], ['legacy', pool.runner.id, 'ops-3']);
    const page = await deps['@/lib/agent-runs'].openRun(person, x.id, true);
    for (const reply of [page, (await read(local.token, run.id))[1]]) {
      assert.deepEqual(reply.run.runner, pool.runner);
      assert.equal(reply.run.account, 'ops-3');
      assert.equal(reply.run.agentRunner, undefined);
    }
    assert.equal((await raw.agentSeat.findUniqueOrThrow({ where: { id: shared.id } })).ownerId, person);
    assert.equal((await act(pool.token, run.id, 'close'))[0], 200);
    const next = (await checkout(local.token, x))[1].run;
    assert.equal((await stored(next.id)).account, null);
    assert.equal((await read(local.token, next.id))[1].run.account, null);
  });

  await t.test('simultaneous checkouts of different issues for one seat start exactly one run', async () => {
    const x = await issue(shared), y = await issue(shared);
    const replies = await Promise.all([checkout(local.token, x), checkout(pool.token, y)]);
    assert.deepEqual(replies.map(([status]) => status).sort(), [200, 409]);
    assert.equal(replies.find(([status]) => status === 409)[1].error, 'seat_running');
    assert.equal(await raw.agentRun.count({ where: { issueId: { in: [x.id, y.id] } } }), 1);
  });
});

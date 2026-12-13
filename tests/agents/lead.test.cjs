const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { Prisma } = require('@prisma/client');
const { load } = require('../security/helpers.cjs');
const { seatsDatabase } = require('./seats-db.cjs');

// Token-facing routes accept only cuid-shaped ids.
const owner = 'cowner00001', person = 'cperson0001';
const A = 'cprojecta001', B = 'cprojectb001', C = 'cprojectc001';
const scopes = ['issues:read', 'issues:write', 'user:read'];
const ago = minutes => new Date(Date.now() - minutes * 60_000);
const NOTE = '## Done\nx\n## Decisions\nx\n## Evidence\nx\n## Next\nx';

let db;
after(() => db?.stop());

test('lead seat: assigns its project\'s issues to seats, within a limit, and is woken by what happens to them', async t => {
  db = await seatsDatabase(async prisma => {
    await prisma.user.createMany({ data: [{ id: owner, name: owner }, { id: person, name: person, email: 'person@collab.test' }] });
    await prisma.workspace.create({ data: { id: 'w', name: 'w', slug: 'w', ownerId: owner } });
    await prisma.workspaceMember.create({ data: { workspaceId: 'w', userId: person } });
    for (const [id, issuePrefix] of [[A, 'AA'], [B, 'BB'], [C, 'CC']]) {
      await prisma.project.create({ data: { id, workspaceId: 'w', name: id, slug: id, issuePrefix } });
      await prisma.projectStatus.createMany({ data: ['to_do', 'in_progress', 'done'].map((name, order) => ({ id: `${id}-${name}`, projectId: id, name, displayName: name, order, isDefault: !order, isFinal: name === 'done' })) });
      // The projects have their repository connected, as a project whose seats take issues does. It is `tests/agents/runs-repository.test.cjs` that works it out.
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

  const crypto = { encryptToken: async value => Buffer.from(value), decryptToken: async data => Buffer.from(data).toString(), getEncryptionKey: () => {} };
  const zod = require('zod');
  const response = { NextResponse: Response };
  const globals = { console, URL, Date, Buffer };
  const finder = load('src/lib/issue-finder.ts', { '@/lib/prisma': { prisma } });
  const handoffs = load('src/lib/agent-handoffs.ts', { 'node:crypto': require('node:crypto'), 'node:buffer': require('node:buffer'), zod,
    '@/lib/prisma': { prisma }, '@/lib/issue-finder': finder, '@/lib/oauth-scopes': load('src/lib/oauth-scopes.ts') }, { Date });
  const tokens = load('src/lib/agent-tokens.ts', { crypto: require('node:crypto'), '@/lib/prisma': { prisma }, '@/lib/apps/crypto': crypto }, { Buffer, Date });
  const assignee = load('src/lib/issue-assignee.ts', { './agent-handoffs': handoffs });
  const seats = load('src/lib/agent-seats.ts', { '@/lib/prisma': { prisma }, '@/lib/agent-handoffs': handoffs, '@/lib/agent-tokens': tokens, '@/lib/issue-assignee': assignee }, { Date });
  const middleware = load('src/lib/apps/auth-middleware.ts', { crypto: require('node:crypto'), 'next/server': response,
    '@/lib/apps/crypto': crypto, '@/lib/oauth-scopes': load('src/lib/oauth-scopes.ts'), '@/lib/post-access': load('src/lib/post-access.ts'),
    '@/lib/auth-error-diagnostics': load('src/lib/auth-error-diagnostics.ts'), '@/lib/prisma': { prisma } }, globals);
  const deps = {
    '@/lib/redis': { publishEvent: async (channel, event, timeoutMs) => {
      assert.equal(channel, 'workspace:w:events');
      assert.equal(event.type, 'issue.comments.changed');
      assert.equal(event.workspaceId, 'w');
      assert.equal(timeoutMs, 1000);
      assert.ok(await raw.issueComment.count({ where: { issueId: event.issueId } }), 'publish follows a persisted comment');
      return true;
    } }, zod, '@prisma/client': require('@prisma/client'), 'next/server': response,
    '@/lib/prisma': { prisma, issueTrashPrisma: raw }, '@/lib/issue-finder': finder, '@/lib/issue-assignee': assignee, '@/lib/agent-seats': seats, '@/lib/agent-tokens': tokens,
    '@/lib/agent-handoffs': handoffs, '@/lib/agent-handoff-http': load('src/lib/agent-handoff-http.ts', { zod, 'next/server': response, './agent-handoffs': handoffs }, globals),
    '@/lib/agent-label-triggers': load('src/lib/agent-label-triggers.ts', { 'node:crypto': require('node:crypto') }),
    '@/lib/permissions': { Permission: {}, canActOnOwnContent: () => true, checkUserPermission: async () => ({ hasPermission: true }),
      checkUserPermissions: async () => ({ undefined: { hasPermission: true } }) },
    '@/utils/html-normalizer': { normalizeDescriptionHTML: value => value },
    '@/lib/forge/legacy-write-guard': { assertLegacyProjectWriteAllowed: async () => {}, assertLegacyIssueWriteAllowed: async () => {}, assertLegacyIssueDeleteAllowed: async () => {}, ForgeProjectWriteError: class extends Error {} },
    '@/lib/apps/auth-middleware': middleware,
    '@/lib/event-bus': { emitIssueCreated: async () => {}, emitIssueUpdated: async () => {}, emitIssueDeleted: async () => {} },
  };
  deps['@/lib/issue-mutation'] = load('src/lib/issue-mutation.ts', deps);
  deps['@/lib/agent-runs'] = load('src/lib/agent-runs.ts', deps, { Date, process: { env: {} } });
  const route = path => load(`src/app/api/apps/auth/${path}/route.ts`, deps, globals);
  const issues = route('issues'), item = route('issues/[issueIdOrKey]'), assign = route('issues/[issueIdOrKey]/assign'),
    comments = route('issues/[issueIdOrKey]/comments'), contextRoute = route('issues/[issueIdOrKey]/run-context'),
    inboxRoute = route('seats/me/inbox'), runs = route('runs'), one = route('runs/[id]');

  const send = async (handler, token, method, { body, params = {} } = {}) => {
    const reply = await handler(new Request('https://collab.test/api', { method, headers: { Authorization: `Bearer ${token}` },
      ...(body && { body: JSON.stringify(body) }) }), { params: Promise.resolve(params) });
    return { status: reply.status, body: await reply.json().catch(() => null) };
  };
  const seat = async (name, projectId, role = 'developer') => {
    const made = await seats.createSeat({ workspaceId: 'w', actorId: owner, projectId, role, ownerId: person, name, expiresInDays: 30 });
    return { ...made.seat, token: made.token.token };
  };
  const personToken = 'collab_person_token';
  await raw.appToken.create({ data: { appId: 'person-app', workspaceId: 'w', userId: person, installationId: null,
    accessToken: Buffer.from(personToken).toString('base64'), scopes } });

  let count = 0;
  const issue = (projectId, data = {}) => raw.issue.create({ data: { workspaceId: 'w', projectId, title: `Issue ${++count}`, issueKey: `K-${count}`, statusId: `${projectId}-to_do`, ...data } });
  /** The assignee as `token` sets it through the route every token uses; `[status, error code]`. */
  const give = async (token, target, assigneeId) => {
    const reply = await send(item.PATCH, token, 'PATCH', { body: { assigneeId }, params: { issueIdOrKey: target.issueKey } });
    return [reply.status, reply.status === 200 ? undefined : reply.body.error];
  };
  /** What a person's edit on the web leaves: the assignee, and the person's hand on the row that made it so. */
  const personGives = async (target, userId) => {
    await raw.issue.update({ where: { id: target.id }, data: { assigneeId: userId } });
    const row = { role: 'ASSIGNEE', status: 'APPROVED', approvedAt: new Date(), approvedBy: person };
    if (userId) await raw.issueAssignee.upsert({ where: { issueId_userId: { issueId: target.id, userId } }, create: { issueId: target.id, userId, ...row }, update: row });
  };
  const inbox = async who => (await send(inboxRoute.GET, who.token, 'GET')).body.items.map(entry => [entry.issueKey, entry.reason]);
  const start = async (who, target) => {
    const reply = await send(runs.POST, who.token, 'POST', { body: { issue: target.issueKey, generation: 'g1', runner: 'test' } });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    return reply.body.run.id;
  };
  const finish = async (who, id, outcome, extra = {}) => {
    const reply = await send(one.PATCH, who.token, 'PATCH', { body: { event: 'finish', generation: 'g1', outcome, note: NOTE, ...extra }, params: { id } });
    return [reply.status, reply.status === 200 ? undefined : reply.body.error];
  };
  /** One whole session on an issue. */
  const work = async (who, target, outcome, extra) => assert.deepEqual(await finish(who, await start(who, target), outcome, extra), [200, undefined]);
  const holder = async target => (await raw.issue.findUniqueOrThrow({ where: { id: target.id } })).assigneeId;

  const lead = await seat('lead-a', A, 'lead'), devA = await seat('dev-a', A), otherA = await seat('other-a', A), reviewerA = await seat('reviewer-a', A, 'reviewer');
  const leadB = await seat('lead-b', B, 'lead'), devB = await seat('dev-b', B);

  await t.test('lead assignment rechecks the lead and issue inside the transaction', async () => {
    let change, inside;
    const racingSeats = { ...seats, assertTokenMayAssign: async (...args) => {
      const result = await seats.assertTokenMayAssign(...args);
      if (change && (args[0] === prisma) !== inside) { const run = change; change = null; await run(); }
      return result;
    } };
    const racingItem = load('src/app/api/apps/auth/issues/[issueIdOrKey]/route.ts', { ...deps, '@/lib/agent-seats': racingSeats }, globals);
    // `within`: the change lands after the transaction's first read, not before the transaction.
    const race = async (target, action, within = false) => {
      change = action; inside = within;
      const reply = await send(racingItem.PATCH, lead.token, 'PATCH', { body: { assigneeId: devA.userId }, params: { issueIdOrKey: target.issueKey } });
      return [reply.status, reply.body.error];
    };
    const moved = await issue(A);
    assert.deepEqual(await race(moved, () => raw.issue.update({ where: { id: moved.id }, data: { projectId: B } })), [403, 'wrong_project']);
    assert.equal(await holder(moved), null);
    const request = await issue(A);
    assert.deepEqual(await race(request, () => raw.issue.update({ where: { id: request.id }, data: { agentRequestRole: 'review' } })), [422, 'role_mismatch']);
    assert.equal(await holder(request), null);
    const retired = await issue(A);
    assert.deepEqual(await race(retired, () => raw.agentSeat.update({ where: { id: lead.id }, data: { retiredAt: new Date() } })), [403, 'seat_scope']);
    assert.equal(await holder(retired), null);
    await raw.agentSeat.update({ where: { id: lead.id }, data: { retiredAt: null } });
    // A seat's row written while the placement runs (its inbox stamps it) is a conflict to retry, not a server error. The
    // placement holds the seat rows from its first statement (CLB-957), so the stamp is under way when it starts, and it waits for it.
    const stamped = await issue(A);
    let stamping;
    const stamp = async () => {
      let release, ready;
      const held = new Promise(resolve => { release = resolve; });
      const started = new Promise(resolve => { ready = resolve; });
      stamping = raw.$transaction(async tx => { await tx.agentSeat.update({ where: { id: devA.id }, data: { lastSeenAt: new Date() } }); ready(); await held; }, { timeout: 15000 });
      await started;
      // Let the stamp end once the placement waits for it.
      (async () => {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline && !(await raw.$queryRaw`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%AgentSeat%FOR SHARE%' AND pid <> pg_backend_pid()`).length) {
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        release();
      })();
    };
    assert.deepEqual(await race(stamped, stamp), [409, 'issue_conflict']);
    await stamping;
    assert.equal(await holder(stamped), null);
    assert.deepEqual(await give(lead.token, stamped, devA.userId), [200, undefined]);
  });

  await t.test('a project has one lead seat; it takes ordinary issues and no requests', async () => {
    await assert.rejects(seat('lead-a2', A, 'lead'), error => error.code === 'lead_seat_exists' && error.status === 409);
    assert.deepEqual(await give(personToken, await issue(A, { type: 'EPIC' }), lead.userId), [200, undefined]);
    assert.deepEqual(await give(personToken, await issue(A, { agentRequestRole: 'developer' }), lead.userId), [422, 'role_mismatch']);
  });

  await t.test('a lead gives an issue of its project to another seat of that project, and nothing else', async () => {
    const child = await issue(A);
    assert.deepEqual(await give(lead.token, child, devA.userId), [200, undefined]);
    assert.equal(await holder(child), devA.userId);
    assert.equal((await raw.issueAssignee.findFirstOrThrow({ where: { issueId: child.id, userId: devA.userId } })).approvedBy, lead.userId);
    // One entry on the timeline, under the lead's name, and it names the seat.
    const entries = await raw.issueActivity.findMany({ where: { itemId: child.id, fieldName: 'assignee' } });
    assert.deepEqual(entries.map(entry => [entry.action, entry.userId, entry.newValue, JSON.parse(entry.details).to]), [['LEAD_ASSIGNED', lead.userId, devA.userId, 'dev-a']]);

    const free = () => issue(A);
    // Any other seat still changes no assignee, also to a seat of its project.
    assert.deepEqual(await give(devA.token, await free(), otherA.userId), [403, 'seat_scope']);
    // Not to a person, not to itself, and it takes an issue from nobody.
    assert.deepEqual(await give(lead.token, await free(), person), [403, 'seat_scope']);
    assert.deepEqual(await give(lead.token, await free(), lead.userId), [403, 'seat_scope']);
    assert.deepEqual(await give(lead.token, child, null), [403, 'seat_scope']);
    assert.equal(await holder(child), devA.userId);
    // Not across projects, either way.
    assert.deepEqual(await give(lead.token, await free(), devB.userId), [403, 'wrong_project']);
    assert.deepEqual(await give(lead.token, await issue(B), devB.userId), [403, 'wrong_project']);
    // A seat gets only what its role takes, and a retired seat nothing.
    assert.deepEqual(await give(lead.token, await free(), reviewerA.userId), [422, 'role_mismatch']);
    const gone = await seat('gone-a', A);
    await seats.retireSeat({ workspaceId: 'w', actorId: owner, seatId: gone.id });
    assert.deepEqual(await give(lead.token, await free(), gone.userId), [400, 'assignee_not_found']);
    // Only an existing issue, and only through the one route.
    const created = await send(issues.POST, lead.token, 'POST', { body: { title: 'New', projectId: A, assigneeId: devA.userId } });
    assert.deepEqual([created.status, created.body.error], [403, 'seat_scope']);
    const assigned = await send(assign.POST, lead.token, 'POST', { body: { assigneeId: devA.userId }, params: { issueIdOrKey: (await free()).issueKey } });
    assert.deepEqual([assigned.status, assigned.body.error], [403, 'seat_scope']);
  });

  await t.test('what someone else decided stands: the lead moves only its own placement', async () => {
    const byPerson = await issue(A);
    await personGives(byPerson, otherA.userId);
    assert.deepEqual(await give(lead.token, byPerson, devA.userId), [403, 'assign_by_person']);

    const moved = await issue(A);
    assert.deepEqual(await give(lead.token, moved, devA.userId), [200, undefined]);
    assert.deepEqual(await give(lead.token, moved, otherA.userId), [200, undefined]);
    // A person gives it back to the first seat: now it is the person's choice, though the lead once made the same one.
    await personGives(moved, devA.userId);
    assert.deepEqual(await give(lead.token, moved, otherA.userId), [403, 'assign_by_person']);

    const taken = await issue(A);
    assert.deepEqual(await give(lead.token, taken, devA.userId), [200, undefined]);
    await personGives(taken, null);
    assert.deepEqual(await give(lead.token, taken, devA.userId), [403, 'assign_by_person']);
    assert.equal(await holder(taken), null);
  });

  await t.test('a seat holds at most three open issues from the lead, and the server counts', async () => {
    const capped = await seat('capped-a', A);
    // What a person gave the seat is not the lead's.
    for (let n = 0; n < 2; n++) await personGives(await issue(A), capped.userId);
    const placed = [];
    for (let n = 0; n < 3; n++) { placed.push(await issue(A)); assert.deepEqual(await give(lead.token, placed[n], capped.userId), [200, undefined]); }
    const fourth = await issue(A);
    assert.deepEqual(await give(lead.token, fourth, capped.userId), [429, 'lead_cap']);
    assert.equal(await holder(fourth), null);
    // Another seat has its own count.
    assert.deepEqual(await give(lead.token, fourth, otherA.userId), [200, undefined]);
    // A slot is free once one of the three is done.
    await raw.issue.update({ where: { id: placed[0].id }, data: { statusId: `${A}-done` } });
    const next = await issue(A);
    assert.deepEqual(await give(lead.token, next, capped.userId), [200, undefined]);

    // A done issue is not counted, so it is not placed either, nor is one the same call marks done: reopened, they would pass the limit.
    for (const target of [otherA, capped]) {
      const closed = await issue(A, { statusId: `${A}-done` }), closing = await issue(A);
      assert.deepEqual(await give(lead.token, closed, target.userId), [403, 'seat_scope']);
      const both = await send(item.PATCH, lead.token, 'PATCH', { body: { assigneeId: target.userId, status: 'done' }, params: { issueIdOrKey: closing.issueKey } });
      assert.deepEqual([both.status, both.body.error], [403, 'seat_scope']);
      assert.deepEqual([await holder(closed), await holder(closing)], [null, null]);
      assert.equal(await raw.issueActivity.count({ where: { itemId: { in: [closed.id, closing.id] }, action: 'LEAD_ASSIGNED' } }), 0);
    }

    // Two placements at once that each fit: one gets in.
    const raced = await seat('raced-a', A);
    for (let n = 0; n < 2; n++) assert.deepEqual(await give(lead.token, await issue(A), raced.userId), [200, undefined]);
    const pair = [await issue(A), await issue(A)];
    const results = await Promise.all(pair.map(target => give(lead.token, target, raced.userId)));
    assert.equal(results.filter(([status]) => status === 200).length, 1, JSON.stringify(results));
    assert.ok(results.some(([status, code]) => (status === 409 && code === 'issue_conflict') || (status === 429 && code === 'lead_cap')), JSON.stringify(results));
    assert.equal(await raw.issue.count({ where: { assigneeId: raced.userId } }), 3);
  });

  await t.test('an epic with three children and one developer seat is worked through with no person assigning', async () => {
    const epic = await issue(B, { type: 'EPIC' });
    const [first, second, third] = [await issue(B, { parentId: epic.id }), await issue(B, { parentId: epic.id }), await issue(B, { parentId: epic.id })];
    await personGives(epic, leadB.userId);
    assert.deepEqual(await inbox(leadB), [[epic.issueKey, 'assigned']]);

    let run = await start(leadB, epic);
    const context = (await send(contextRoute.GET, leadB.token, 'GET', { params: { issueIdOrKey: epic.issueKey } })).body;
    assert.deepEqual(context.children.map(child => [child.issueKey, child.category, child.assigneeId, child.lastRun]),
      [first, second, third].map(child => [child.issueKey, 'todo', null, null]));
    // What was there stays; the lead is also told whose seat it is, its room and its owner's open runs, here the lead's own (CLB-777).
    assert.deepEqual(context.lead, { cap: 3, seats: [{ userId: devB.userId, name: 'dev-b', role: 'developer', openFromLead: 0,
      owner: { id: person, name: person }, room: { kind: 'unknown', reason: 'the seat is run by hand' }, openRuns: 1 }] });
    assert.ok(context.commands.includes('collab issues update CHILD_KEY --assignee-id SEAT_USER_ID'));
    assert.deepEqual(await give(leadB.token, first, devB.userId), [200, undefined]);
    // The lead waits for its children: blocked, with nothing named.
    assert.deepEqual(await finish(leadB, run, 'blocked'), [200, undefined]);
    assert.deepEqual(await inbox(leadB), []);
    assert.deepEqual(await inbox(devB), [[first.issueKey, 'assigned']]);

    // The child blocks on a person: the lead is told, asks nobody's question itself, and waits again.
    await work(devB, first, 'blocked', { askedUser: person });
    assert.deepEqual(await inbox(leadB), [[epic.issueKey, 'child_blocked']]);
    await work(leadB, epic, 'blocked', { askedUser: person });
    assert.deepEqual(await inbox(leadB), []);
    await send(comments.POST, personToken, 'POST', { body: { content: 'Here is the answer' }, params: { issueIdOrKey: first.issueKey } });
    assert.deepEqual(await inbox(devB), [[first.issueKey, 'reply']]);

    // The first child is finished: the epic comes back, and the lead gives out the second.
    await work(devB, first, 'done');
    assert.deepEqual(await inbox(leadB), [[epic.issueKey, 'child_done']]);
    run = await start(leadB, epic);
    const later = (await send(contextRoute.GET, leadB.token, 'GET', { params: { issueIdOrKey: epic.issueKey } })).body;
    assert.deepEqual(later.children[0], { ...later.children[0], category: 'done', assigneeId: devB.userId, assignee: 'dev-b', lastRun: 'done' });
    assert.deepEqual(await give(leadB.token, second, devB.userId), [200, undefined]);
    assert.equal((await send(contextRoute.GET, leadB.token, 'GET', { params: { issueIdOrKey: epic.issueKey } })).body.lead.seats[0].openFromLead, 1);
    assert.deepEqual(await finish(leadB, run, 'blocked'), [200, undefined]);
    assert.deepEqual(await inbox(leadB), []);

    // The second child sits with its seat and no run starts: two hours after it was given, the epic comes back, once.
    const held = { where: { issueId_userId: { issueId: second.id, userId: devB.userId } } };
    // The clock is turned back for everything the lead's last run is measured against.
    await raw.issueAssignee.update({ where: { issueId_userId: { issueId: epic.id, userId: leadB.userId } }, data: { approvedAt: ago(300) } });
    await raw.issue.update({ where: { id: first.id }, data: { updatedAt: ago(200) } });
    await raw.agentRun.updateMany({ where: { issueId: epic.id }, data: { startedAt: ago(101), endedAt: ago(100) } });
    await raw.issueAssignee.update({ ...held, data: { approvedAt: ago(119) } });
    assert.deepEqual(await inbox(leadB), []);
    await raw.issueAssignee.update({ ...held, data: { approvedAt: ago(121) } });
    assert.deepEqual(await inbox(leadB), [[epic.issueKey, 'child_idle']]);
    // A run that started after the child was given means it did not sit.
    const began = await raw.agentRun.create({ data: { workspaceId: 'w', issueId: second.id, seatId: devB.id, userId: devB.userId, runner: 'test', generation: 'g0',
      state: 'stopped', startedAt: ago(110), endedAt: ago(105) } });
    assert.deepEqual(await inbox(leadB), []);
    await raw.agentRun.delete({ where: { id: began.id } });
    await work(leadB, epic, 'blocked');
    assert.deepEqual(await inbox(leadB), []);

    await work(devB, second, 'done');
    assert.deepEqual(await inbox(leadB), [[epic.issueKey, 'child_done']]);
    run = await start(leadB, epic);
    assert.deepEqual(await give(leadB.token, third, devB.userId), [200, undefined]);
    assert.deepEqual(await finish(leadB, run, 'blocked'), [200, undefined]);
    await work(devB, third, 'done');
    assert.deepEqual(await inbox(leadB), [[epic.issueKey, 'child_done']]);

    // Every child is done: there is nothing left to wait for, and the lead finishes the epic.
    run = await start(leadB, epic);
    assert.deepEqual(await finish(leadB, run, 'blocked'), [422, 'exit_state_required']);
    assert.deepEqual(await finish(leadB, run, 'done'), [200, undefined]);
    assert.equal((await raw.issue.findUniqueOrThrow({ where: { id: epic.id } })).statusId, `${B}-done`);
    assert.deepEqual(await inbox(leadB), []);
  });

  await t.test('a child that finishes while the lead\'s session runs still brings the epic back; a blocked status alone does not', async () => {
    const epic = await issue(B, { type: 'EPIC' });
    const [first, second] = [await issue(B, { parentId: epic.id }), await issue(B, { parentId: epic.id })];
    await personGives(epic, leadB.userId);
    const run = await start(leadB, epic);
    assert.deepEqual(await give(leadB.token, first, devB.userId), [200, undefined]);
    await personGives(second, person);
    // Done before the lead's session ends: the session may not have seen it.
    await work(devB, first, 'done');
    assert.deepEqual(await finish(leadB, run, 'blocked'), [200, undefined]);
    assert.deepEqual(await inbox(leadB), [[epic.issueKey, 'child_done']]);
    // The next session starts after it, so it is not news a second time.
    await work(leadB, epic, 'blocked');
    assert.deepEqual(await inbox(leadB), []);
    await raw.issue.update({ where: { id: second.id }, data: { statusId: `${B}-done` } });
    assert.deepEqual(await inbox(leadB), [[epic.issueKey, 'child_done']]);
    await work(leadB, epic, 'done');

    // An epic that sits in a blocked status and was never run: its children say nothing yet.
    await raw.projectStatus.create({ data: { id: `${B}-blocked`, projectId: B, name: 'blocked', displayName: 'blocked', order: 5, category: 'blocked' } });
    const parked = await issue(B, { type: 'EPIC', statusId: `${B}-blocked` });
    await personGives(parked, leadB.userId);
    await issue(B, { parentId: parked.id, statusId: `${B}-done` });
    assert.deepEqual(await inbox(leadB), []);
  });

  await t.test('a seat that is not a lead waits for no child, as before', async () => {
    const parent = await issue(B), child = await issue(B, { parentId: parent.id });
    await personGives(parent, devB.userId);
    const run = await start(devB, parent);
    assert.deepEqual(await finish(devB, run, 'blocked'), [422, 'exit_state_required']);
    assert.deepEqual(await finish(devB, run, 'blocked', { askedUser: person }), [200, undefined]);
    await raw.issue.update({ where: { id: child.id }, data: { statusId: `${B}-done` } });
    assert.deepEqual(await inbox(devB), []);
    // Its run context lists the child and nothing about a lead.
    const context = (await send(contextRoute.GET, devB.token, 'GET', { params: { issueIdOrKey: parent.issueKey } })).body;
    assert.deepEqual([context.children.length, context.lead], [1, undefined]);
  });

  const epicOf = async (projectId, holder, kids = 2) => {
    const epic = await issue(projectId, { type: 'EPIC' });
    if (holder) await personGives(epic, holder.userId);
    return [epic, ...await Promise.all(Array.from({ length: kids }, () => issue(projectId, { parentId: epic.id })))];
  };
  const blocks = (blocker, waiting) => raw.issueRelation.create({ data: {
    sourceIssueId: blocker.id, targetIssueId: waiting.id, relationType: 'BLOCKS',
  } });
  /** One session of a lead on an epic: it places what it is given and waits for the children. */
  const waits = async (who, epic, to, ...placed) => {
    const run = await start(who, epic);
    for (const child of placed) assert.deepEqual(await give(who.token, child, to.userId), [200, undefined]);
    // When the session places nothing, it may have only unassigned children left. Name a person then.
    assert.deepEqual(await finish(who, run, 'blocked', placed.length ? {} : { askedUser: person }), [200, undefined]);
  };
  await t.test('a lead cannot wait for a foreign-workspace child after its last local child moves away', async () => {
    const [epic, local] = await epicOf(B, leadB, 1);
    const foreign = await raw.workspace.create({ data: { name: 'Foreign', slug: 'foreign', ownerId: owner } });
    await issue(B, { workspaceId: foreign.id, parentId: epic.id });
    const run = await start(leadB, epic);
    await raw.issue.update({ where: { id: local.id }, data: { parentId: null } });
    assert.deepEqual(await finish(leadB, run, 'blocked'), [422, 'exit_state_required']);
    assert.deepEqual(await finish(leadB, run, 'done'), [200, undefined]);
  });
  await t.test('ten completions in twenty minutes wake only the owning epic and epics with newly ready children (CLB-1196)', async () => {
    const leadBurst = await seat('lead-burst', C, 'lead');
    const [source, ...blockers] = await epicOf(C, leadBurst, 10);
    const [dependent, first, second] = await epicOf(C, leadBurst);
    const [unrelated] = await epicOf(C, leadBurst);
    const [stillBlocked, held] = await epicOf(C, leadBurst);
    const outside = await issue(B);
    await raw.issueRelation.createMany({ data: [
      { sourceIssueId: blockers[0].id, targetIssueId: first.id, relationType: 'BLOCKS' },
      { sourceIssueId: first.id, targetIssueId: blockers[2].id, relationType: 'BLOCKED_BY' },
      { sourceIssueId: blockers[7].id, targetIssueId: second.id, relationType: 'BLOCKS' },
      { sourceIssueId: blockers[0].id, targetIssueId: held.id, relationType: 'BLOCKS' },
      { sourceIssueId: outside.id, targetIssueId: held.id, relationType: 'BLOCKS' },
    ] });
    const epics = [source, dependent, unrelated, stillBlocked];
    const began = ago(21).getTime();
    await raw.issueAssignee.updateMany({ where: { issueId: { in: epics.map(epic => epic.id) } },
      data: { assignedAt: new Date(began), approvedAt: new Date(began) } });
    const ranAt = async (epic, at, outcome = 'blocked') => {
      const runId = await start(leadBurst, epic);
      assert.deepEqual(await finish(leadBurst, runId, outcome, outcome === 'blocked' ? { askedUser: person } : {}), [200, undefined]);
      await raw.agentRun.update({ where: { id: runId }, data: { startedAt: new Date(at), endedAt: new Date(at + 1) } });
    };
    for (const epic of epics) await ranAt(epic, began);
    assert.deepEqual(await inbox(leadBurst), []);

    // Replay timestamped completions and drain the lead inbox between them, starting and finishing real runs.
    const repeatRuns = new Map(epics.map(epic => [epic.issueKey, []]));
    for (const [index, child] of blockers.entries()) {
      const at = began + (index + 1) * 2 * 60_000;
      const done = await send(item.PATCH, personToken, 'PATCH', { body: { status: 'done' }, params: { issueIdOrKey: child.issueKey } });
      assert.equal(done.status, 200, JSON.stringify(done.body));
      assert.ok((await raw.issue.findUniqueOrThrow({ where: { id: child.id } })).finishedAt);
      await raw.issue.update({ where: { id: child.id }, data: { updatedAt: new Date(at), finishedAt: new Date(at) } });
      for (const [key, reason] of await inbox(leadBurst)) {
        repeatRuns.get(key).push([index + 1, reason]);
        await ranAt({ issueKey: key }, at + 1, key === source.issueKey && index === 9 ? 'done' : 'blocked');
      }
      assert.deepEqual(await inbox(leadBurst), []);
    }
    const counts = epics.map(epic => repeatRuns.get(epic.issueKey).length);
    t.diagnostic(`Lead runs after 10 completions in 20 minutes: ${counts.reduce((sum, count) => sum + count, 0)} (owning, dependent, unrelated, still blocked: ${counts.join(', ')})`);
    assert.deepEqual(counts, [10, 2, 0, 0]);
    assert.deepEqual(repeatRuns.get(dependent.issueKey), [[3, 'unassigned_ready'], [8, 'unassigned_ready']]);
  });
  await t.test('a dependency whose status the lead cannot read does not count as cleared', async () => {
    const [source, completed] = await epicOf(B, leadB, 1);
    const [dependent, waiting] = await epicOf(B, leadB, 1);
    const [crossWorkspace, linked] = await epicOf(B, leadB, 1);
    const otherWorkspace = await raw.workspace.create({ data: { name: 'Other', slug: 'other-blocker', ownerId: owner } });
    const otherProject = await raw.project.create({ data: { workspaceId: otherWorkspace.id, name: 'Other', slug: 'other-blocker', issuePrefix: 'OB' } });
    const hidden = await issue(B, { projectId: otherProject.id, statusId: null });
    const outside = await issue(B, { workspaceId: otherWorkspace.id, projectId: otherProject.id, statusId: null });
    await blocks(completed, waiting);
    await blocks(hidden, waiting);
    await blocks(completed, linked);
    await blocks(outside, linked);
    await waits(leadB, source, devB, completed);
    await waits(leadB, dependent, devB);
    await waits(leadB, crossWorkspace, devB);

    await work(devB, completed, 'done');
    const offered = await inbox(leadB);
    await work(leadB, source, 'done');
    await raw.issue.updateMany({ where: { id: { in: [dependent.id, crossWorkspace.id] } }, data: { statusId: `${B}-done` } });
    assert.deepEqual(offered, [[source.issueKey, 'child_done']]);
  });
  await t.test('a completed blocker wakes its dependent epic with work the lead may place, once', async () => {
    const moreB = await seat('more-b', B), farDev = await seat('far-a', A);
    // The lead holds four epics: one whose child is at work, one with a child held back, one with nothing left to
    // place, and one whose open children the lead may not place: a person took one from its seat, the other is a request.
    const [epicA, a1] = await epicOf(B, leadB, 1), [epicB, b1, b2] = await epicOf(B, leadB), [placedOut, p1, p2] = await epicOf(B, leadB), [taken, t1, t2] = await epicOf(B, leadB);
    for (const child of [b2, p1, t1, t2]) await blocks(a1, child);
    await raw.issue.update({ where: { id: t2.id }, data: { agentRequestRole: 'review' } });
    await waits(leadB, epicA, devB, a1);
    await waits(leadB, epicB, devB, b1);
    await waits(leadB, placedOut, moreB, p1, p2);
    await waits(leadB, taken, moreB, t1);
    await personGives(t1, null);
    // Another project's lead waits the same way on an epic with a child held back.
    const [far, x1, x2] = await epicOf(A, lead);
    await blocks(a1, x2);
    await waits(lead, far, farDev, x1);
    const waiting = async who => (await inbox(who)).filter(([key]) => [epicA, epicB, placedOut, taken, far].some(epic => epic.issueKey === key));
    assert.deepEqual(await inbox(leadB), []);

    const foreign = await raw.workspace.create({ data: { name: 'Other workspace', slug: 'other', ownerId: owner } });
    const foreignLoose = await issue(B, { workspaceId: foreign.id, parentId: placedOut.id });
    await blocks(a1, foreignLoose);
    const foreignChild = await issue(B, { workspaceId: foreign.id, parentId: epicA.id });
    const loose = await issue(B, { parentId: epicB.id });
    await blocks(foreignChild, loose);
    await raw.issue.update({ where: { id: foreignChild.id }, data: { statusId: `${B}-done` } });
    assert.deepEqual(await inbox(leadB), []);

    // The blocker need not belong to an epic this lead holds, or even to the same project.
    const [, u1] = await epicOf(B, null, 1), [stray, s1] = await epicOf(A, leadB, 1);
    const s2 = await issue(B, { parentId: stray.id });
    for (const [child, projectId] of [[u1, B], [s1, A], [s2, B]]) {
      await blocks(child, await issue(B, { parentId: epicB.id }));
      await raw.issue.update({ where: { id: child.id }, data: { statusId: `${projectId}-done` } });
    }
    await work(farDev, x1, 'done');
    assert.deepEqual(await inbox(leadB), [[epicB.issueKey, 'unassigned_ready']]);
    await waits(leadB, epicB, devB);
    assert.deepEqual(await waiting(lead), [[far.issueKey, 'child_done']]);
    await waits(lead, far, farDev);

    // A's child frees work in B and in the other project's epic.
    await work(devB, a1, 'done');
    assert.deepEqual(await inbox(leadB), [[epicA.issueKey, 'child_done'], [epicB.issueKey, 'unassigned_ready']]);
    assert.deepEqual(await waiting(lead), [[far.issueKey, 'unassigned_ready']]);
    await waits(lead, far, farDev);
    // It does not hang on A staying open.
    await work(leadB, epicA, 'done');
    assert.deepEqual(await inbox(leadB), [[epicB.issueKey, 'unassigned_ready']]);
    // Once: the lead looked and still holds the child back. The same done child is not news a second time.
    await waits(leadB, epicB, devB);
    assert.deepEqual(await inbox(leadB), []);
    // The next completion is unrelated to B, so only the child's own epic is offered.
    await work(moreB, p1, 'done');
    assert.deepEqual(await inbox(leadB), [[placedOut.issueKey, 'child_done']]);
  });

  await t.test('editing a child that was done before brings back no other epic (CLB-1179)', async () => {
    const [old, o1] = await epicOf(B, leadB, 1), [held, child] = await epicOf(B, leadB);
    await blocks(o1, child);
    await waits(leadB, held, devB);
    await waits(leadB, old, devB, o1);
    await work(devB, o1, 'done');
    await work(leadB, old, 'done');
    // Every waiting epic has been looked at since the blocker completed.
    for (const [issueKey] of await inbox(leadB)) await waits(leadB, { issueKey }, devB);
    assert.deepEqual(await inbox(leadB), []);
    assert.ok(await raw.issue.count({ where: { parentId: held.id, assigneeId: null } }));
    const renamed = await send(item.PATCH, personToken, 'PATCH', { body: { title: 'Renamed long after it was done' }, params: { issueIdOrKey: o1.issueKey } });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    assert.ok((await raw.issue.findUniqueOrThrow({ where: { id: o1.id } })).updatedAt > (await raw.agentRun.findFirstOrThrow({ where: { issueId: held.id }, orderBy: { startedAt: 'desc' } })).startedAt);
    assert.deepEqual(await inbox(leadB), []);
  });

  await t.test('two epics do not wake each other: once the lead has looked, neither comes back until another child is done (CLB-1179)', async () => {
    const [one, c1, c2] = await epicOf(B, leadB), [two, d1, d2] = await epicOf(B, leadB);
    await blocks(c1, d1);
    await blocks(c2, d2);
    await waits(leadB, one, devB, c1);
    const run = await start(leadB, two);
    const back = async () => (await inbox(leadB)).filter(([key]) => [one, two].some(epic => epic.issueKey === key));
    await work(devB, c1, 'done');
    assert.deepEqual(await finish(leadB, run, 'blocked', { askedUser: person }), [200, undefined]);
    assert.deepEqual(await back(), [[one.issueKey, 'child_done'], [two.issueKey, 'unassigned_ready']]);
    await waits(leadB, one, devB);
    assert.deepEqual(await back(), [[two.issueKey, 'unassigned_ready']]);
    // Both still have a child to place. The lead's own runs are no news to the other epic, however often it looks.
    for (const epic of [two, one, two]) {
      await waits(leadB, epic, devB);
      assert.deepEqual(await back(), []);
    }
    for (const [issueKey] of await inbox(leadB)) await waits(leadB, { issueKey }, devB);
    assert.deepEqual(await inbox(leadB), []);
    // A different blocker reaches done through the API and frees a different child.
    const closed = await send(item.PATCH, personToken, 'PATCH', { body: { status: 'done' }, params: { issueIdOrKey: c2.issueKey } });
    assert.equal(closed.status, 200, JSON.stringify(closed.body));
    assert.deepEqual(await back(), [[one.issueKey, 'child_done'], [two.issueKey, 'unassigned_ready']]);
  });

  await t.test('a child in a done status that is not final wakes no other epic until its status is final (CLB-1179)', async () => {
    await raw.projectStatus.create({ data: { id: `${B}-merged`, projectId: B, name: 'merged', displayName: 'merged', order: 6, category: 'done' } });
    const [one, c1] = await epicOf(B, leadB), [two, child] = await epicOf(B, leadB);
    await blocks(c1, child);
    await waits(leadB, one, devB, c1);
    await waits(leadB, two, devB);
    const back = async () => (await inbox(leadB)).filter(([key]) => key === two.issueKey);
    assert.deepEqual(await back(), []);
    await raw.issue.update({ where: { id: c1.id }, data: { statusId: `${B}-merged` } });
    assert.equal((await raw.issue.findUniqueOrThrow({ where: { id: c1.id } })).finishedAt, null);
    assert.deepEqual(await back(), []);
    await raw.issue.update({ where: { id: c1.id }, data: { statusId: `${B}-done` } });
    assert.deepEqual(await back(), [[two.issueKey, 'unassigned_ready']]);
  });

  await t.test('a sibling completion outranks a reply and yields to a child the lead can move (CLB-1179)', async () => {
    const full = await seat('full-b', B), available = await seat('available-b', B);
    const [waiting, placed, child] = await epicOf(B, leadB), [, sibling] = await epicOf(B, leadB, 1);
    await blocks(sibling, child);
    await waits(leadB, waiting, full, placed);
    const waitingItem = async () => {
      const reply = await send(inboxRoute.GET, leadB.token, 'GET');
      assert.equal(reply.status, 200);
      return reply.body.items.find(entry => entry.issueKey === waiting.issueKey);
    };

    const comment = await send(comments.POST, personToken, 'POST', { body: { content: 'Ready to continue' }, params: { issueIdOrKey: waiting.issueKey } });
    assert.equal(comment.status, 201);
    assert.equal((await waitingItem()).reason, 'reply');
    await raw.issue.update({ where: { id: sibling.id }, data: { statusId: `${B}-done` } });
    const completed = await waitingItem();
    assert.equal(completed.reason, 'unassigned_ready');
    assert.equal('noRoom' in completed, false);

    await raw.agentSeat.update({ where: { id: full.id }, data: { byRunner: true, ownerId: owner, createdAt: ago(10) } });
    await raw.agentRunner.create({ data: { workspaceId: 'w', ownerId: person, name: 'available', credentialHash: 'available', admittedAt: new Date(), lastSeenAt: new Date() } });
    await raw.agentSeat.update({ where: { id: available.id }, data: { byRunner: true, room: 50, roomAt: new Date() } });
    const movable = await waitingItem();
    assert.equal(movable.reason, 'child_no_room');
    assert.deepEqual(movable.noRoom, [{ issueKey: placed.issueKey, seat: full.name, reason: 'no runner is connected' }]);
  });
  await t.test('the issue routes answer by the issue read rule: a seat and a lead read and update as before, and an issue a token\'s account may not read is not found', async () => {
    const [epic, child] = await epicOf(B, leadB, 1);
    await personGives(child, devB.userId);
    // An issue of this workspace with a status of a project in a workspace these accounts are not in: they may not read it.
    const elsewhere = await raw.workspace.create({ data: { name: 'Elsewhere', slug: 'elsewhere', ownerId: owner } });
    const elsewhereProject = await raw.project.create({ data: { workspaceId: elsewhere.id, name: 'Elsewhere', slug: 'elsewhere', issuePrefix: 'EW' } });
    const status = await raw.projectStatus.create({ data: { projectId: elsewhereProject.id, name: 'open', displayName: 'Open', order: 1 } });
    const hidden = await issue(B, { parentId: epic.id, statusId: status.id, assigneeId: devB.userId, title: 'Not for these accounts' });
    const link = await raw.issueRelation.create({ data: { sourceIssueId: hidden.id, targetIssueId: child.id, relationType: 'BLOCKS' } });
    const hiddenTargetLink = await raw.issueRelation.create({ data: { sourceIssueId: child.id, targetIssueId: hidden.id, relationType: 'RELATES_TO' } });
    const shown = await raw.issueRelation.create({ data: { sourceIssueId: epic.id, targetIssueId: child.id, relationType: 'RELATES_TO' } });
    const log = await raw.workLog.create({ data: { issueId: hidden.id, userId: person, workspaceId: 'w', timeSpent: 5 } });
    const at = (target, more = {}) => ({ issueIdOrKey: target, ...more });
    const relations = route('issues/[issueIdOrKey]/relations'), relation = route('issues/[issueIdOrKey]/relations/[relationId]'),
      logs = route('issues/[issueIdOrKey]/work-logs'), oneLog = route('issues/[issueIdOrKey]/work-logs/[workLogId]');

    // The seat reads and updates the issue assigned to it.
    const mine = await send(item.GET, devB.token, 'GET', { params: at(child.issueKey) });
    assert.deepEqual([mine.status, mine.body.id, mine.body.assignee.id, mine.body.parent.id], [200, child.id, devB.userId, epic.id]);
    assert.equal(mine.body.stats.relationCount, 1);
    assert.equal((await send(item.PATCH, devB.token, 'PATCH', { body: { title: 'Changed by its seat' }, params: at(child.issueKey) })).status, 200);
    assert.equal((await raw.issue.findUniqueOrThrow({ where: { id: child.id } })).title, 'Changed by its seat');
    // The lead reads its epic: of the children and links, those its account may read.
    const read = await send(item.GET, leadB.token, 'GET', { params: at(epic.issueKey) });
    assert.deepEqual([read.status, read.body.children.map(row => row.id), read.body.stats.childCount, read.body.stats.relationCount], [200, [child.id], 1, 1]);
    const linked = (await send(relations.GET, leadB.token, 'GET', { params: at(child.issueKey) })).body.relations;
    assert.deepEqual([linked.blocked_by, linked.relates_to.map(row => row.relationId)], [[], [shown.id]]);
    // A member comments on it as before.
    assert.equal((await send(comments.POST, personToken, 'POST', { body: { content: 'As before' }, params: at(child.issueKey) })).status, 201);

    // Every read and write of the issue these accounts may not read answers as for an issue that does not exist.
    const calls = [
      [item.GET, 'GET'], [item.PATCH, 'PATCH', { title: 'Changed' }], [comments.GET, 'GET'], [comments.POST, 'POST', { content: 'A comment' }],
      [relations.GET, 'GET'], [relations.POST, 'POST', { targetIssueId: child.id, relationType: 'RELATES_TO' }], [relation.DELETE, 'DELETE', undefined, { relationId: link.id }],
      [logs.GET, 'GET'], [logs.POST, 'POST', { timeSpent: 5 }],
      [oneLog.GET, 'GET', undefined, { workLogId: log.id }], [oneLog.PATCH, 'PATCH', { timeSpent: 9 }, { workLogId: log.id }], [oneLog.DELETE, 'DELETE', undefined, { workLogId: log.id }],
    ];
    for (const token of [devB.token, leadB.token, personToken]) {
      for (const [handler, method, body, more] of calls) {
        const missing = await send(handler, token, method, { body, params: at('K-0', more) });
        assert.equal(missing.status, 404, method);
        for (const name of [hidden.issueKey, hidden.id]) assert.deepEqual(await send(handler, token, method, { body, params: at(name, more) }), missing, method);
      }
    }
    // Assigning is not for seat tokens; a member is answered the same way.
    for (const body of [{ assigneeId: devB.userId }, { unassign: true }]) {
      const missing = await send(assign.POST, personToken, 'POST', { body, params: at('K-0') });
      assert.deepEqual([missing.status, missing.body.error], [404, 'not_found']);
      for (const name of [hidden.issueKey, hidden.id]) {
        assert.deepEqual(await send(assign.POST, personToken, 'POST', { body, params: at(name) }), missing);
      }
    }
    // Nor is it a parent or the other end of a link: it is answered as an issue id nobody has.
    const nobody = 'c000000000000000000000000';
    for (const [handler, method, body, params] of [
      [item.PATCH, 'PATCH', id => ({ parentId: id }), at(child.issueKey)], [issues.POST, 'POST', id => ({ title: 'A child', projectId: B, parentId: id }), {}],
      [relations.POST, 'POST', id => ({ targetIssueId: id, relationType: 'RELATES_TO' }), at(child.issueKey)],
    ]) {
      const missing = await send(handler, personToken, method, { body: body(nobody), params });
      assert.equal(missing.status, 404, JSON.stringify(missing.body));
      assert.deepEqual(await send(handler, personToken, method, { body: body(hidden.id), params }), missing);
    }
    // Nothing of it changed.
    const after = await raw.issue.findUniqueOrThrow({ where: { id: hidden.id }, include: { comments: true, workLogs: true, sourceRelations: true, targetRelations: true, children: true } });
    assert.deepEqual([after.title, after.assigneeId, after.comments, after.children, after.targetRelations.map(row => row.id), after.sourceRelations.map(row => row.id), after.workLogs.map(row => [row.id, row.timeSpent])],
      ['Not for these accounts', devB.userId, [], [], [hiddenTargetLink.id], [link.id], [[log.id, 5]]]);

    // A membership that is not active is refused at the door, as everywhere in the app API.
    const inactive = 'cinactive01';
    await raw.user.create({ data: { id: inactive, name: inactive } });
    await raw.workspaceMember.create({ data: { workspaceId: 'w', userId: inactive, status: false } });
    await raw.appToken.create({ data: { appId: 'person-app', workspaceId: 'w', userId: inactive, installationId: null, accessToken: Buffer.from('collab_inactive_token').toString('base64'), scopes } });
    const refused = await send(item.GET, 'collab_inactive_token', 'GET', { params: at(child.issueKey) });
    assert.deepEqual([refused.status, refused.body.error], [403, 'workspace_access_denied']);
  });
});

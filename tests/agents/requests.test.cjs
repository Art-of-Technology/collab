const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { Prisma } = require('@prisma/client');
const { load } = require('../security/helpers.cjs');
const { seatsDatabase } = require('./seats-db.cjs');
const { extraRole, extendedCatalogue } = require('./role-catalogue-fixture.cjs');

// Token-facing routes accept only cuid-shaped ids.
const owner = 'cowner00001', person = 'cperson0001';
const A = 'cprojecta001', B = 'cprojectb001', C = 'cprojectc001';
const scopes = ['issues:read', 'issues:write', 'user:read'];
const ago = seconds => new Date(Date.now() - seconds * 1000);
/** A request body with every section the Task template requires, except the ones named. */
const body = (...without) => ['What', 'Why', 'Done when'].filter(title => !without.includes(title)).map(title => `## ${title}\n\nSomething real about ${title}.`).join('\n\n');
const note = ['Done', 'Decisions', 'Evidence', 'Next'].map(heading => `## ${heading}\n\nWhat there is to say.`).join('\n\n');

let db;
after(() => db?.stop());

test('requests: one seat asks another, in its own project or in another one', async t => {
  db = await seatsDatabase(async prisma => {
    await prisma.user.createMany({ data: [owner, person].map(id => ({ id, name: id, email: `${id}@example.test` })) });
    await prisma.workspace.create({ data: { id: 'w', name: 'w', slug: 'w', ownerId: owner, issueTemplatesEnforced: true } });
    await prisma.workspaceMember.create({ data: { workspaceId: 'w', userId: person } });
    for (const [id, issuePrefix] of [[A, 'AA'], [B, 'BB'], [C, 'CC']]) {
      await prisma.project.create({ data: { id, workspaceId: 'w', name: id, slug: id, issuePrefix } });
      await prisma.projectStatus.createMany({ data: ['to_do', 'in_progress', 'blocked', 'done'].map((name, order) => ({ id: `${id}-${name}`, projectId: id, name, displayName: name,
        order, isDefault: name === 'to_do', isFinal: name === 'done' })) });
      // Every project has its repository connected, as a project whose seats take issues does. It is `tests/agents/runs-repository.test.cjs` that works it out.
      await prisma.repository.create({ data: { projectId: id, githubRepoId: id, owner: 'acme', name: id, fullName: `acme/${id}`, webhookSecret: 'secret' } });
    }
    for (const [id, slug] of [['agent-app', 'collab-agent'], ['person-app', 'collab-cli']]) {
      await prisma.app.create({ data: { id, name: slug, slug, publisherId: 'system', status: 'PUBLISHED', visibility: 'PRIVATE', isSystemApp: true,
        scopes: { create: scopes.map(scope => ({ scope })) } } });
    }
    await prisma.taskLabel.createMany({ data: ['Review request', 'Release request'].map(name => ({ workspaceId: 'w', name, color: '#123456' })) });
  });
  // The application's client, so Trash is hidden here as it is in production.
  const raw = db.prisma;
  const prisma = raw.$extends(load('src/lib/issue-visibility.ts').issueVisibilityExtension(Prisma.dmmf.datamodel.models));

  const crypto = { encryptToken: async value => Buffer.from(value), decryptToken: async data => Buffer.from(data).toString(), getEncryptionKey: () => {} };
  const zod = require('zod');
  const response = { NextResponse: Response };
  const globals = { console, URL, Date, Buffer };
  const handoffs = load('src/lib/agent-handoffs.ts', { 'node:crypto': require('node:crypto'), 'node:buffer': require('node:buffer'), zod,
    '@/lib/prisma': { prisma }, '@/lib/issue-finder': load('src/lib/issue-finder.ts', { '@/lib/prisma': { prisma } }), '@/lib/oauth-scopes': load('src/lib/oauth-scopes.ts') }, { Date });
  const tokens = load('src/lib/agent-tokens.ts', { crypto: require('node:crypto'), '@/lib/prisma': { prisma }, '@/lib/apps/crypto': crypto }, { Buffer, Date });
  const roleDeps = { '@/lib/agent-role-catalogue': extendedCatalogue() };
  const assignee = load('src/lib/issue-assignee.ts', { ...roleDeps, './agent-handoffs': handoffs });
  const seats = load('src/lib/agent-seats.ts', { ...roleDeps, '@/lib/prisma': { prisma }, '@/lib/agent-handoffs': handoffs, '@/lib/agent-tokens': tokens, '@/lib/issue-assignee': assignee }, { Date });
  const middleware = load('src/lib/apps/auth-middleware.ts', { crypto: require('node:crypto'), 'next/server': response,
    '@/lib/apps/crypto': crypto, '@/lib/oauth-scopes': load('src/lib/oauth-scopes.ts'), '@/lib/post-access': load('src/lib/post-access.ts'),
    '@/lib/auth-error-diagnostics': load('src/lib/auth-error-diagnostics.ts'), '@/lib/prisma': { prisma } }, globals);
  const templates = load('src/lib/issue-templates.ts', { '@/lib/comment-html': load('src/lib/comment-html.ts', { 'isomorphic-dompurify': { default: require('isomorphic-dompurify') }, marked: require('marked') }) });
  const emitted = [];
  let forge = false;
  let beforeIssueGuard;
  class ForgeProjectWriteError extends Error {}
  const guard = async () => { if (forge) throw new ForgeProjectWriteError('Use the Forge board'); };
  const deps = {
    ...roleDeps,
    '@/lib/redis': { publishEvent: async (channel, event, timeoutMs) => {
      assert.equal(channel, 'workspace:w:events');
      assert.equal(event.type, 'issue.comments.changed');
      assert.equal(event.workspaceId, 'w');
      assert.equal(timeoutMs, 1000);
      assert.ok(await raw.issueComment.count({ where: { issueId: event.issueId } }), 'publish follows a persisted comment');
      return true;
    } }, zod, 'next/server': response, '@/lib/prisma': { prisma }, '@/lib/apps/auth-middleware': middleware, '@/lib/agent-seats': seats, '@/lib/issue-assignee': assignee,
    '@/lib/agent-handoff-http': load('src/lib/agent-handoff-http.ts', { zod, 'next/server': response, './agent-handoffs': handoffs }, globals),
    '@/lib/forge/legacy-write-guard': { ForgeProjectWriteError, assertLegacyIssueWriteAllowed: async () => { await guard(); await beforeIssueGuard?.(); }, assertLegacyProjectWriteAllowed: guard },
    '@/lib/permissions': {}, '@/lib/agent-tokens': tokens, '@/lib/issue-templates': templates,
    '@/lib/issue-template-store': load('src/lib/issue-template-store.ts', { '@/lib/prisma': { prisma }, '@/lib/issue-templates': templates }),
    '@/lib/event-bus': { emitIssueCreated: async made => { emitted.push(made.id); } } };
  // The deployment's settings, as a finish reads them: none is set until a test sets one.
  const env = {};
  deps['@/lib/agent-runs'] = load('src/lib/agent-runs.ts', deps, { Date, process: { env } });
  deps['@/lib/agent-requests'] = load('src/lib/agent-requests.ts', deps, { Date });
  const route = path => load(`src/app/api/apps/auth/${path}/route.ts`, deps, globals);
  const requests = route('seats/me/requests'), inboxRoute = route('seats/me/inbox'), runs = route('runs'), one = route('runs/[id]'), comments = route('issues/[issueIdOrKey]/comments');

  const seat = async (name, projectId, role = 'developer', extra = {}) => {
    const made = await seats.createSeat({ workspaceId: 'w', actorId: owner, projectId, role, ownerId: person, name, expiresInDays: 30, ...extra });
    return { ...made.seat, token: made.token.token };
  };
  const devA = await seat('dev-a', A), otherA = await seat('other-a', A), reviewerA = await seat('rev-a', A, 'reviewer');
  // Project B's default developer seat is not the one that was made first.
  const devB = await seat('dev-b', B), leadB = await seat('lead-b', B, 'developer', { isDefault: true });
  const integration = await tokens.createAgentToken({ workspaceId: 'w', actorId: owner, name: 'crm', access: 'write', expiresInDays: 30 });
  const personToken = 'collab_person_token';
  await raw.appToken.create({ data: { appId: 'person-app', workspaceId: 'w', userId: person, installationId: null,
    accessToken: Buffer.from(personToken).toString('base64'), scopes } });

  /** Calls a token route and returns [status, body]. */
  const call = async (handler, token, { body: sent, params = {}, url = 'https://collab.test/api' } = {}) => {
    const reply = await handler(new Request(url, { method: sent ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}` },
      ...(sent && { body: JSON.stringify(sent) }) }), { params: Promise.resolve(params) });
    return [reply.status, await reply.json()];
  };
  let count = 0;
  /** An issue assigned to `to` (a seat or nobody) in its project. */
  const issue = async (to, { project = to?.projectId ?? A, ...data } = {}) => {
    const made = await raw.issue.create({ data: { workspaceId: 'w', projectId: project, title: `Issue ${++count}`, issueKey: `K-${count}`,
      statusId: `${project}-to_do`, assigneeId: to?.userId, createdAt: ago(900), ...data } });
    if (to) await raw.issueAssignee.create({ data: { issueId: made.id, userId: to.userId, role: 'ASSIGNEE', status: 'APPROVED', assignedAt: ago(600), approvedAt: ago(600) } });
    return made;
  };
  /** Files a request as `by`; `from` is the source issue. */
  const file = (by, from, sent = {}) => call(requests.POST, by.token ?? by, { body: { role: 'developer', title: 'Please look at this', body: body(), fromIssue: from.issueKey, ...sent } });
  const filed = async (by, from, sent) => {
    const [status, reply] = await file(by, from, sent);
    assert.equal(status, 200, JSON.stringify(reply));
    return { reply, row: await raw.issue.findUniqueOrThrow({ where: { id: reply.issue.id }, include: { labels: true, sourceRelations: true, helpers: true, comments: true } }) };
  };
  /** Asserts the refusal and returns its body. */
  const refused = async (pending, status, code) => {
    const [got, reply] = await pending;
    assert.deepEqual([got, reply.error], [status, code], reply.error_description);
    return reply;
  };
  const offered = async (by, target) => (await call(inboxRoute.GET, by.token))[1].items.filter(item => item.issueId === target.id).map(item => item.reason);
  const comment = (by, target, content = 'A word') => call(comments.POST, by.token ?? by, { body: { content }, params: { issueIdOrKey: target.id } });
  /** Every request in a project is done, so the cap between two projects starts again. */
  const settle = project => raw.issue.updateMany({ where: { projectId: project, agentRequestRole: { not: null } }, data: { statusId: `${project}-done` } });
  const requestCount = () => raw.issue.count({ where: { agentRequestRole: { not: null } } });

  await t.test('rule 8: a request lands in the target project, assigned to its default seat for the role and linked to its source', async () => {
    const source = await issue(devA, { priority: 'high' });
    const { reply, row } = await filed(devA, source, { project: 'BB', blocks: true });
    assert.deepEqual(Object.keys(reply), ['issue'], 'a developer seat that has not read its inbox is no warning');
    assert.match(reply.issue.issueKey, /^BB-\d+$/);
    assert.deepEqual([row.projectId, row.assigneeId, row.reporterId, row.agentRequestRole, row.type, row.priority, row.statusId, row.title, row.description],
      [B, leadB.userId, devA.userId, 'developer', 'TASK', 'high', `${B}-to_do`, 'Please look at this', body()]);
    assert.deepEqual(row.helpers.map(helper => [helper.userId, helper.role, helper.status]), [[leadB.userId, 'ASSIGNEE', 'APPROVED']]);
    assert.deepEqual(row.sourceRelations.map(relation => [relation.targetIssueId, relation.relationType, relation.createdBy]), [[source.id, 'BLOCKS', devA.userId]]);
    assert.deepEqual(row.labels, []);
    assert.deepEqual([await offered(leadB, row), await offered(devB, row)], [['assigned'], []], 'the request is work for the seat it went to, and for no other');
    assert.ok(emitted.includes(row.id), 'the request is announced like any new issue, so search finds it');

    // Inside a project it is the same call without `project`; the project's id names it as well as its prefix does.
    const review = await filed(devA, source, { role: 'review' });
    assert.deepEqual([review.row.projectId, review.row.assigneeId, review.row.agentRequestRole], [A, reviewerA.userId, 'review']);
    assert.deepEqual(review.row.sourceRelations.map(relation => relation.relationType), ['RELATES_TO']);
    assert.deepEqual(review.row.labels.map(label => label.name), ['Review request'], 'people see what it is by its label');
    assert.equal(await raw.agentHandoff.count(), 0, 'the label is for people: it hands the request to nobody');
    assert.equal((await filed(devA, source, { project: B })).row.projectId, B);
    // A seat that is not its project's default reaches the default one the same way.
    assert.equal((await filed(otherA, source)).row.assigneeId, devA.userId);
    await settle(B);
  });

  await t.test('a request starts in the first status by order where every status is stored as the default (CLB-524)', async () => {
    // A project made in the web app before the fix. Its first status is stored last and is last by name, so a read without an order does not return it.
    await raw.projectStatus.updateMany({ where: { projectId: B }, data: { isDefault: true } });
    await raw.projectStatus.update({ where: { id: `${B}-to_do` }, data: { displayName: 'To do' } });
    assert.equal((await filed(devA, await issue(devA), { project: 'BB' })).row.statusId, `${B}-to_do`);
    await raw.projectStatus.updateMany({ where: { projectId: B, name: { not: 'to_do' } }, data: { isDefault: false } });
    await settle(B);
  });

  await t.test('a request comes from a seat, from an issue of its own project, and goes to a seat that is not itself', async () => {
    const mine = await issue(devA), theirs = await issue(devB), before = await requestCount();
    await refused(file(devA, theirs, { project: 'BB' }), 403, 'wrong_project');
    await refused(file(devA, theirs), 403, 'wrong_project');
    await refused(file(devA, { issueKey: 'K-0' }), 404, 'not_found');
    await refused(file(devA, mine, { project: 'ZZ' }), 404, 'project_not_found');
    await refused(file(devA, mine, { project: 'CC' }), 409, 'no_default_seat');
    await refused(file(devA, mine, { project: 'BB', role: 'release' }), 409, 'no_default_seat');
    await refused(file(devA, mine), 400, 'invalid_request');
    await refused(file(devA, mine, { role: 'reviewer' }), 400, 'invalid_request');
    await refused(file(devA, mine, { project: 'BB', priority: 'urgent' }), 400, 'invalid_request');
    for (const token of [personToken, integration.token]) await refused(file(token, mine, { project: 'BB' }), 403, 'seat_required');
    forge = true;
    await refused(file(devA, mine, { project: 'BB' }), 409, 'forge_connected_project');
    forge = false;
    // A seat that was retired takes no request, and the role has no default until another seat is made.
    const leaving = await seat('rel-c', C, 'release');
    await seats.retireSeat({ workspaceId: 'w', actorId: owner, seatId: leaving.id });
    await refused(file(devA, mine, { project: 'CC', role: 'release' }), 409, 'no_default_seat');
    // The one rule for who may be assigned holds here too: an account whose membership is switched off takes nothing.
    await raw.workspaceMember.updateMany({ where: { userId: leadB.userId }, data: { status: false } });
    await refused(file(devA, mine, { project: 'BB' }), 400, 'assignee_not_found');
    await raw.workspaceMember.updateMany({ where: { userId: leadB.userId }, data: { status: true } });
    assert.equal(await requestCount(), before, 'a refused request writes nothing');
  });

  await t.test('filing rechecks the seat and source after concurrent changes', async () => {
    const source = await issue(devA), leaving = await seat('race-a', A), before = await requestCount();
    const race = async (by, change, code) => {
      let resume, reached;
      const paused = new Promise(resolve => { resume = resolve; });
      const ready = new Promise(resolve => { reached = resolve; });
      beforeIssueGuard = async () => { reached(); await paused; };
      const pending = file(by, source, { project: 'BB' });
      await ready;
      try { await change(); } finally { beforeIssueGuard = undefined; resume(); }
      await refused(pending, 403, code);
    };
    await race(devA, () => raw.issue.update({ where: { id: source.id }, data: { projectId: C } }), 'wrong_project');
    await raw.issue.update({ where: { id: source.id }, data: { projectId: A } });
    await race(leaving, () => seats.retireSeat({ workspaceId: 'w', actorId: owner, seatId: leaving.id }), 'seat_scope');
    assert.equal(await requestCount(), before);
  });

  await t.test('the request body is held to the workspace\'s issue template', async () => {
    const source = await issue(devA), before = await requestCount();
    const refusal = await refused(file(devA, source, { project: 'BB', body: body('Done when') }), 422, 'template_required');
    assert.deepEqual([refusal.issue_type, refusal.missing_sections, refusal.missing_fields], ['TASK', ['Done when'], []]);
    assert.match(refusal.error_description, /Missing required sections: Done when\./);
    assert.equal(await requestCount(), before);
    // Only the body is held to the template. A request's fields are the server's, and the asking seat can state no
    // other: a template that requires story points and labels refused every request in its workspace (CLB-510).
    await raw.issueTemplate.create({ data: { workspaceId: 'w', issueType: 'TASK', version: 2, updatedById: owner,
      sections: [{ title: 'What', required: true, guidance: 'The change.' }], requiredFields: ['storyPoints', 'labels', 'dueDate'] } });
    await filed(devA, source, { role: 'review', body: body('Why', 'Done when') });
    await filed(devA, source, { project: 'BB', body: body('Why', 'Done when') });
    const noSection = await refused(file(devA, source, { project: 'BB', body: body('What') }), 422, 'template_required');
    assert.deepEqual([noSection.missing_sections, noSection.missing_fields, noSection.template.requiredFields], [['What'], [], []]);
    await raw.issueTemplate.deleteMany();
    // A workspace that does not hold agents to its templates does not hold requests to them either.
    await raw.workspace.update({ where: { id: 'w' }, data: { issueTemplatesEnforced: false } });
    await filed(devA, source, { project: 'BB', body: 'Just a sentence.' });
    await raw.workspace.update({ where: { id: 'w' }, data: { issueTemplatesEnforced: true } });
    await settle(B);
  });

  await t.test('rule 8: at most five open requests from one project to another', async () => {
    const source = await issue(devA), elsewhere = await issue(devB);
    const requestKinds = [['docs', 'docs'], ['changelog', 'changelog'], ['design', 'architect']];
    for (const [role, seatRole] of requestKinds) {
      const targetSeat = await seat(`${seatRole}-b`, B, seatRole);
      const { row } = await filed(devA, source, { project: 'BB', role });
      assert.deepEqual([row.agentRequestRole, row.assigneeId], [role, targetSeat.userId]);
    }
    await filed(otherA, source, { project: 'BB' });
    // Two at the same moment for the one place left: the count is settled before either is written.
    const racing = await Promise.all([file(devA, source, { project: 'BB' }), file(otherA, source, { project: 'BB' })]);
    assert.deepEqual(racing.map(([status]) => status).sort(), [200, 429]);
    assert.equal(racing.find(([status]) => status === 429)[1].error, 'request_cap');
    for (const by of [devA, otherA]) await refused(file(by, source, { project: 'BB' }), 429, 'request_cap');
    for (const [role] of requestKinds) await refused(file(devA, source, { project: 'BB', role }), 429, 'request_cap');
    assert.equal(await raw.issue.count({ where: { projectId: B, agentRequestRole: { not: null }, statusId: `${B}-to_do` } }), 5);
    // Requests inside a project have no count, and the other direction has its own: what project A asked itself is not B's.
    for (let n = 1; n <= 6; n++) await filed(devA, source, { role: 'review' });
    await filed(devB, elsewhere, { project: 'AA' });
    // A request in Trash is not open, and neither is one that is done.
    const [first, second] = await raw.issue.findMany({ where: { projectId: B, agentRequestRole: { not: null }, statusId: `${B}-to_do` }, take: 2 });
    await raw.issue.update({ where: { id: first.id }, data: { deletedAt: new Date() } });
    await filed(devA, source, { project: 'BB' });
    await refused(file(devA, source, { project: 'BB' }), 429, 'request_cap');
    await raw.issue.update({ where: { id: second.id }, data: { statusId: `${B}-done` } });
    await filed(devA, source, { project: 'BB' });
    await settle(B); await settle(A);
  });

  await t.test('a reply on a request brings the seat\'s blocked issue back to its inbox', async () => {
    const source = await issue(devA);
    const [, started] = await call(runs.POST, devA.token, { body: { issue: source.issueKey, generation: 'g1', runner: 'test' } });
    const { reply, row } = await filed(devA, source, { project: 'BB', blocks: true });
    // What filing wrote is what a finish accepts as the thing the issue waits for.
    const [status, finished] = await call(one.PATCH, devA.token, { params: { id: started.run.id },
      body: { event: 'finish', generation: 'g1', outcome: 'blocked', note, blockedBy: reply.issue.issueKey } });
    assert.equal(status, 200, JSON.stringify(finished));
    assert.deepEqual(await offered(devA, source), []);
    await new Promise(resolve => setTimeout(resolve, 5));
    // The seat may say more on its request; its own words are not a reply.
    assert.equal((await comment(devA, row, 'One more detail'))[0], 201);
    assert.deepEqual(await offered(devA, source), []);
    assert.equal((await comment(devB, row, 'Here is the answer'))[0], 201);
    assert.deepEqual(await offered(devA, source), ['reply']);
    await settle(B);
  });

  await t.test('a request to a seat that no runner has fetched yet succeeds, with a warning and a comment, until a runner holds its token', async () => {
    const source = await issue(devA);
    const made = await seats.createSeat({ workspaceId: 'w', actorId: owner, projectId: C, role: 'reviewer', ownerId: person, name: 'rev-c', expiresInDays: 30, byRunner: true });
    assert.equal(made.token, null);
    const waiting = await filed(devA, source, { project: 'CC', role: 'review' });
    assert.equal(waiting.reply.warning, 'seat_idle');
    assert.equal(waiting.row.assigneeId, made.seat.userId);
    assert.match(waiting.row.comments[0].content, /^rev-c is run by a runner, and no runner has fetched its token yet/);
    const token = await raw.appToken.create({ data: { appId: 'agent-app', workspaceId: 'w', userId: made.seat.userId, accessToken: 'fetched', scopes, runnerId: 'crunner00001', tokenExpiresAt: new Date(Date.now() + 60_000) } });
    const fetched = await filed(devA, await issue(devA), { project: 'CC', role: 'review' });
    assert.equal(fetched.reply.warning, undefined);
    assert.equal(fetched.row.comments.length, 0);
    // The runner stayed away through the renewal window and the token ran out: the request warns again, and says which it is.
    await raw.appToken.update({ where: { id: token.id }, data: { tokenExpiresAt: new Date(Date.now() - 60_000) } });
    const ran = await filed(devA, await issue(devA), { project: 'CC', role: 'review' });
    assert.equal(ran.reply.warning, 'seat_idle');
    assert.match(ran.row.comments[0].content, /^rev-c is run by a runner, and the last token a runner fetched for it ran out at /);
    await raw.appToken.update({ where: { id: token.id }, data: { tokenExpiresAt: new Date(Date.now() + 60_000) } });
    await settle(C);
  });

  await t.test('a request to a release seat that has not read its inbox for ten minutes succeeds, with a warning and a comment', async () => {
    const source = await issue(devA);
    const releaseB = await seat('rel-b', B, 'release');
    const seen = at => raw.agentSeat.update({ where: { id: releaseB.id }, data: { lastSeenAt: at } });
    const never = await filed(devA, source, { project: 'BB', role: 'release' });
    assert.equal(never.reply.warning, 'seat_idle');
    assert.deepEqual([never.row.assigneeId, never.row.agentRequestRole, never.row.labels.map(label => label.name)], [releaseB.userId, 'release', ['Release request']]);
    assert.deepEqual(never.row.comments.map(row => row.authorId), [devA.userId]);
    assert.match(never.row.comments[0].content, /rel-b.*has never read its inbox/);
    await seen(ago(11 * 60));
    const stale = await filed(devA, source, { project: 'BB', role: 'release' });
    assert.equal(stale.reply.warning, 'seat_idle');
    assert.match(stale.row.comments[0].content, /rel-b.*last read its inbox at \d{4}-\d{2}-\d{2}T/);
    await seen(ago(9 * 60));
    const fresh = await filed(devA, source, { project: 'BB', role: 'release' });
    assert.deepEqual([fresh.reply.warning, fresh.row.comments], [undefined, []]);
    // Reading the inbox is what counts as being there.
    await seen(null);
    await call(inboxRoute.GET, releaseB.token);
    assert.equal((await filed(devA, source, { project: 'BB', role: 'release' })).reply.warning, undefined);
    await settle(B);
  });

  await t.test('a security request always blocks, and is done only with a verdict that both timelines keep', async () => {
    const secA = await seat('sec-a', A, 'security'), secB = await seat('sec-b', B, 'security');
    assert.deepEqual([secA.isDefault, secB.isDefault], [true, true], 'the first security seat of a project is its default');
    const source = await issue(devA), other = await issue(devA);
    await refused(file(devA, source, { project: 'CC', role: 'security' }), 409, 'no_default_seat');
    const start = async (by, target, generation) => (await call(runs.POST, by.token, { body: { issue: target.issueKey, generation, runner: 'test' } }))[1].run.id;
    const finish = (by, id, generation, sent) => call(one.PATCH, by.token, { params: { id }, body: { event: 'finish', generation, outcome: 'done', note, ...sent } });
    const timeline = async target => (await raw.issueActivity.findMany({ where: { itemId: target.id, action: { startsWith: 'SECURITY_' } }, orderBy: { createdAt: 'asc' } }))
      .map(row => [row.action, row.userId, row.projectId, JSON.parse(row.details)]);
    // Through JSON: the module's objects are another realm's, which a deep comparison does not take as equal.
    const reviews = async target => JSON.parse(JSON.stringify(await deps['@/lib/agent-runs'].securityReviews({ id: target.id, workspaceId: 'w' })));

    // The caller says it does not block: it blocks all the same, and the reply says so.
    const asking = await start(devA, source, 's1');
    const first = await filed(devA, source, { role: 'security', blocks: false });
    assert.equal(first.reply.blocks, true);
    assert.deepEqual([first.row.projectId, first.row.assigneeId, first.row.agentRequestRole, first.row.sourceRelations.map(relation => [relation.targetIssueId, relation.relationType])],
      [A, secA.userId, 'security', [[source.id, 'BLOCKS']]]);
    assert.deepEqual(await reviews(source), [{ requestKey: first.row.issueKey, state: 'open' }]);
    assert.equal((await finish(devA, asking, 's1', { outcome: 'blocked', blockedBy: first.row.issueKey }))[0], 200);
    assert.deepEqual(await offered(devA, source), []);
    // Only a security seat takes it, and a security seat takes nothing else.
    for (const [role, who] of [['security', devA], [null, secA], ['review', secA]]) {
      await assert.rejects(assignee.assertAssignable(prisma, { workspaceId: 'w', projectId: A, agentRequestRole: role }, who.userId), { code: 'role_mismatch', status: 422 });
    }

    // Done needs the verdict and what was read: the pull request and full commit (CLB-1306), or until the deployment
    // requires those, `reviewed` in words. A refusal lists what is missing and changes nothing.
    const reviewing = await start(secA, first.row, 'v1');
    const at = (digit, number = 12) => ({ pullRequest: `acme/${A}#${number}`, headCommit: digit.repeat(40) });
    assert.deepEqual((await refused(finish(secA, reviewing, 'v1'), 422, 'exit_state_required')).missing, ['verdict', 'pullRequest', 'headCommit']);
    assert.deepEqual((await refused(finish(secA, reviewing, 'v1', { verdict: 'passed' }), 422, 'exit_state_required')).missing, ['pullRequest', 'headCommit']);
    assert.deepEqual((await refused(finish(secA, reviewing, 'v1', { reviewed: 'PR 12' }), 422, 'exit_state_required')).missing, ['verdict']);
    env.COLLAB_VERDICT_FIELDS_REQUIRED = 'true';
    assert.deepEqual((await refused(finish(secA, reviewing, 'v1', { verdict: 'passed', reviewed: 'PR 12' }), 422, 'exit_state_required')).missing, ['pullRequest', 'headCommit']);
    assert.deepEqual((await refused(finish(secA, reviewing, 'v1', { verdict: 'passed', pullRequest: `acme/${A}#12`, headCommit: 'abc1234' }), 422, 'exit_note_required')).missing, ['headCommit']);
    await refused(finish(secA, reviewing, 'v1', { verdict: 'maybe', reviewed: 'PR 12', ...at('a') }), 400, 'invalid_request');
    // A review's words are not a security verdict.
    await refused(finish(secA, reviewing, 'v1', { verdict: 'approved', ...at('a') }), 400, 'invalid_request');
    await refused(finish(secA, reviewing, 'v1', { outcome: 'blocked', askedUser: person, verdict: 'passed', reviewed: 'PR 12' }), 400, 'invalid_request');
    assert.equal((await raw.agentRun.findUniqueOrThrow({ where: { id: reviewing } })).endedAt, null);
    // A link somebody adds later moves no verdict: it goes to the issue the request was filed for. Nor does a second
    // opinion the security seat asks for on its own request.
    await raw.issueRelation.create({ data: { sourceIssueId: first.row.id, targetIssueId: other.id, relationType: 'BLOCKS', createdBy: devA.userId } });
    const opinion = await filed(secA, first.row, { role: 'security', project: 'BB' });
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal((await finish(secA, reviewing, 'v1', { verdict: 'failed', reviewed: 'PR 12 at abc1234', ...at('a') }))[0], 200);
    const failed = { verdict: 'failed', reviewed: 'PR 12 at abc1234', pullRequest: `acme/${A}#12`, commit: 'a'.repeat(40),
      requestId: first.row.id, requestKey: first.row.issueKey, runId: reviewing, seatId: secA.id };
    assert.deepEqual(await timeline(first.row), [['SECURITY_REQUESTED', devA.userId, A, { forIssueId: source.id, forIssueKey: source.issueKey }],
      ['SECURITY_REQUESTED', secA.userId, A, { requestId: opinion.row.id, requestKey: opinion.row.issueKey }], ['SECURITY_VERDICT', secA.userId, A, { ...failed, forIssueKey: source.issueKey }]]);
    // The request's own page lists what was filed for it, not itself.
    assert.deepEqual(await reviews(first.row), [{ requestKey: opinion.row.issueKey, state: 'open' }]);
    assert.deepEqual(await timeline(source), [['SECURITY_REQUESTED', devA.userId, A, { requestId: first.row.id, requestKey: first.row.issueKey }], ['SECURITY_VERDICT', secA.userId, A, failed]]);
    assert.deepEqual(await timeline(other), []);
    // The issue comes back whatever the verdict, and its next session reads the verdict with the request.
    assert.deepEqual(await offered(devA, source), ['blocker_resolved']);
    const context = await deps['@/lib/agent-runs'].runContext({ user: { id: devA.userId }, workspace: { id: 'w' } }, source.issueKey);
    assert.deepEqual([...context.requests].map(request => [request.issueKey, request.requestRole, request.verdict, request.reviewed, request.pullRequest, request.commit]),
      [[first.row.issueKey, 'security', 'failed', 'PR 12 at abc1234', `acme/${A}#12`, 'a'.repeat(40)]]);

    await raw.issue.update({ where: { id: opinion.row.id }, data: { statusId: `${B}-done` } });
    // The fix gets a request of its own, here in another project: each keeps its verdict, so the issue shows the history.
    const second = await filed(devA, source, { role: 'security', project: 'BB', blocks: true });
    assert.deepEqual([second.row.projectId, second.row.assigneeId, second.reply.blocks], [B, secB.userId, true]);
    const again = await start(secB, second.row, 'v2');
    // With the setting off, as it is until runners pass the fields on, a security verdict may say in words what was read; then it names no commit as a field.
    delete env.COLLAB_VERDICT_FIELDS_REQUIRED;
    assert.equal((await finish(secB, again, 'v2', { verdict: 'passed', reviewed: 'PR 12 at def5678' }))[0], 200);
    assert.equal(JSON.parse((await raw.issueActivity.findFirstOrThrow({ where: { itemId: second.row.id, action: 'SECURITY_VERDICT' } })).details).commit, undefined);
    assert.deepEqual((await timeline(source)).map(([action, by, project, details]) => [action, by, project, details.verdict ?? details.requestKey]), [
      ['SECURITY_REQUESTED', devA.userId, A, first.row.issueKey], ['SECURITY_VERDICT', secA.userId, A, 'failed'],
      ['SECURITY_REQUESTED', devA.userId, A, second.row.issueKey], ['SECURITY_VERDICT', secB.userId, A, 'passed']]);
    // What the issue's page reads: every request with where it stands, oldest first.
    const third = await filed(devA, source, { role: 'security' });
    const closed = await filed(devA, source, { role: 'security' });
    await raw.issue.update({ where: { id: closed.row.id }, data: { statusId: `${A}-done` } });
    assert.deepEqual(await reviews(source), [
      { requestKey: first.row.issueKey, state: 'failed', reviewed: 'PR 12 at abc1234', by: 'sec-a' },
      { requestKey: second.row.issueKey, state: 'passed', reviewed: 'PR 12 at def5678', by: 'sec-b' },
      { requestKey: third.row.issueKey, state: 'open' }, { requestKey: closed.row.issueKey, state: 'closed' }]);

    // Nothing but a security request that finishes done takes a verdict.
    const plain = await issue(devA), plainRun = await start(devA, plain, 'p1');
    await refused(finish(devA, plainRun, 'p1', { verdict: 'passed', reviewed: 'PR 12' }), 400, 'invalid_request');
    assert.equal((await finish(devA, plainRun, 'p1'))[0], 200);
    await settle(A); await settle(B);
  });
  await t.test('one catalogue entry enables seat creation and request routing', async () => {
    const collection = load('src/app/api/workspaces/[workspaceId]/agent-seats/route.ts', {
      ...deps,
      '@/lib/request-session': { getServerSession: async () => ({ user: { id: owner } }) },
      '@/lib/auth-options': {},
      '@/lib/permissions': { Permission: { MANAGE_AGENTS: 'manage' }, checkUserPermission: async () => ({ hasPermission: true }) },
    }, globals);
    const create = sent => call(collection.POST, '', { params: { workspaceId: 'w' }, body: {
      name: 'maps', projectId: A, role: extraRole.id, ...sent,
    } });
    assert.deepEqual(await create({ platformPrompt: 'An organisation edit.' }), [400, { error: 'Invalid request' }]);
    const [status, made] = await create();
    assert.equal(status, 201, JSON.stringify(made));
    assert.equal(made.seat.role, extraRole.id);
    assert.equal((await create({ name: 'second map seat' }))[0], 409, 'the catalogue limit applies');

    const kind = extraRole.requests[0];
    await raw.taskLabel.create({ data: { workspaceId: 'w', name: kind.label, color: '#123456' } });
    const source = await issue(devA);
    const { row } = await filed(devA, source, { role: kind.id });
    assert.deepEqual([row.agentRequestRole, row.assigneeId, row.labels[0]?.name], [kind.id, made.seat.userId, kind.label]);
    assert.deepEqual(await offered({ token: made.token.token }, row), ['assigned']);
    await assert.rejects(assignee.assertAssignable(prisma, { workspaceId: 'w', projectId: A, agentRequestRole: 'review' }, made.seat.userId),
      { code: 'role_mismatch', status: 422 });
  });

  await t.test("a seat with the organisation's own role takes the requests of its base role (CLB-626)", async () => {
    // Project C's only reviewer seat has the role "QA Reviewer", which behaves like a Reviewer.
    const qa = await raw.agentCustomRole.create({ data: { workspaceId: 'w', name: 'QA Reviewer', baseRole: 'reviewer', instructions: 'Run the app before you approve.' } });
    const tester = await seat('qa-c', C, 'reviewer');
    await raw.agentSeat.update({ where: { id: tester.id }, data: { customRoleId: qa.id } });
    const source = await issue(devA);
    const { row } = await filed(devA, source, { role: 'review', project: 'CC' });
    assert.deepEqual([row.projectId, row.assigneeId, row.agentRequestRole], [C, tester.userId, 'review']);
    assert.deepEqual(await offered(tester, row), ['assigned']);
    // And only those: a developer request finds no seat for it.
    await refused(file(devA, source, { role: 'developer', project: 'CC' }), 409, 'no_default_seat');
    await settle(C);
  });

  await t.test('a review request is done only with a structured verdict, and a token lists the verdicts of a commit (CLB-1306)', async () => {
    const start = async (by, target, generation) => (await call(runs.POST, by.token, { body: { issue: target.issueKey, generation, runner: 'test' } }))[1].run.id;
    const finish = (by, id, generation, sent) => call(one.PATCH, by.token, { params: { id }, body: { event: 'finish', generation, outcome: 'done', note, ...sent } });
    const timeline = async target => (await raw.issueActivity.findMany({ where: { itemId: target.id, action: { startsWith: 'REVIEW_' } }, orderBy: { createdAt: 'asc' } }))
      .map(row => [row.action, row.userId, row.projectId, JSON.parse(row.details)]);
    const verdictsRoute = route('runs/verdicts');
    const read = (by, query) => call(verdictsRoute.GET, by.token ?? by, { url: `https://collab.test/api/apps/auth/runs/verdicts?${new URLSearchParams(query)}` });
    const head = 'c'.repeat(40), pull = `acme/${A}#77`;
    env.COLLAB_VERDICT_FIELDS_REQUIRED = 'true';
    const secA = await seat('sec-a2', A, 'security'), secToken = secA.token;

    // Filing writes on the request which issue it is for, as a security request's filing does.
    const source = await issue(devA);
    const asked = await filed(devA, source, { role: 'review' });
    assert.equal(asked.row.assigneeId, reviewerA.userId);
    assert.deepEqual(await timeline(asked.row), [['REVIEW_REQUESTED', devA.userId, A, { forIssueId: source.id, forIssueKey: source.issueKey }]]);

    // Done needs approved or changes_requested, the pull request and the full commit; anything less is refused and changes nothing.
    const reviewing = await start(reviewerA, asked.row, 'r1');
    assert.deepEqual((await refused(finish(reviewerA, reviewing, 'r1'), 422, 'exit_state_required')).missing, ['verdict', 'pullRequest', 'headCommit']);
    assert.deepEqual((await refused(finish(reviewerA, reviewing, 'r1', { pullRequest: pull, headCommit: head }), 422, 'exit_state_required')).missing, ['verdict']);
    assert.deepEqual((await refused(finish(reviewerA, reviewing, 'r1', { verdict: 'approved' }), 422, 'exit_state_required')).missing, ['pullRequest', 'headCommit']);
    assert.deepEqual((await refused(finish(reviewerA, reviewing, 'r1', { verdict: 'approved', pullRequest: pull, headCommit: 'c'.repeat(12) }), 422, 'exit_note_required')).missing, ['headCommit']);
    await refused(finish(reviewerA, reviewing, 'r1', { verdict: 'passed', pullRequest: pull, headCommit: head }), 400, 'invalid_request');
    await refused(finish(reviewerA, reviewing, 'r1', { outcome: 'blocked', askedUser: person, verdict: 'approved', pullRequest: pull, headCommit: head }), 400, 'invalid_request');
    assert.equal((await raw.agentRun.findUniqueOrThrow({ where: { id: reviewing } })).endedAt, null);
    assert.equal((await finish(reviewerA, reviewing, 'r1', { verdict: 'changes_requested', pullRequest: pull, headCommit: head }))[0], 200);
    const judged = { verdict: 'changes_requested', pullRequest: pull, commit: head, reviewed: `${pull} at ${head}`, requestId: asked.row.id, requestKey: asked.row.issueKey,
      runId: reviewing, seatId: reviewerA.id };
    assert.deepEqual(await timeline(asked.row), [['REVIEW_REQUESTED', devA.userId, A, { forIssueId: source.id, forIssueKey: source.issueKey }],
      ['REVIEW_VERDICT', reviewerA.userId, A, { ...judged, forIssueKey: source.issueKey }]]);
    assert.deepEqual(await timeline(source), [['REVIEW_VERDICT', reviewerA.userId, A, judged]]);
    // The next session on the source reads it with the request.
    const context = await deps['@/lib/agent-runs'].runContext({ user: { id: devA.userId }, workspace: { id: 'w' } }, source.issueKey);
    assert.deepEqual([...context.requests].filter(request => request.issueKey === asked.row.issueKey).map(request => [request.requestRole, request.verdict, request.pullRequest, request.commit]),
      [['review', 'changes_requested', pull, head]]);

    // A second review approves; a security request on the same commit passes it, its verdict with the same fields.
    const again = await filed(devA, source, { role: 'review' });
    const second = await start(reviewerA, again.row, 'r2');
    assert.equal((await finish(reviewerA, second, 'r2', { verdict: 'approved', pullRequest: pull, headCommit: head }))[0], 200);
    const security = await filed(devA, source, { role: 'security' });
    // Whichever security seat it was placed on, the one whose token is at hand works it.
    await raw.issue.update({ where: { id: security.row.id }, data: { assigneeId: secA.userId } });
    const secId = (await call(runs.POST, secToken, { body: { issue: security.row.issueKey, generation: 's9', runner: 'test' } }))[1].run.id;
    assert.equal((await call(one.PATCH, secToken, { params: { id: secId }, body: { event: 'finish', generation: 's9', outcome: 'done', note, verdict: 'passed', pullRequest: pull, headCommit: head } }))[0], 200);

    // A seat of another project says it approved this commit of A's repository: its verdict is no verdict of A's.
    const reviewerB = await seat('rev-b', B, 'reviewer');
    const elsewhere = await filed(devB, await issue(devB), { role: 'review' });
    const stray = await start(reviewerB, elsewhere.row, 'b1');
    assert.equal((await finish(reviewerB, stray, 'b1', { verdict: 'approved', pullRequest: pull, headCommit: head }))[0], 200);

    // The route: every review and security verdict that names the commit, once each, oldest first, read with a seat's token.
    const expected = [[asked.row.issueKey, 'review', 'changes_requested'], [again.row.issueKey, 'review', 'approved'], [security.row.issueKey, 'security', 'passed']];
    const [status, reply] = await read(devA, { repository: `acme/${A}`, commit: head });
    assert.equal(status, 200, JSON.stringify(reply));
    assert.deepEqual(reply.verdicts.map(row => [row.requestKey, row.role, row.verdict]), expected);
    assert.deepEqual(reply.verdicts.map(row => [row.pullRequest, row.commit, row.forIssueKey, typeof row.givenAt]), expected.map(() => [pull, head, source.issueKey, 'string']));
    assert.ok(reply.verdicts.every((row, index, rows) => !Number.isNaN(Date.parse(row.givenAt)) && (index === 0 || row.givenAt >= rows[index - 1].givenAt)));
    // By pull request number instead of commit, and with the repository in other letter case; also with the release seat's token of the project.
    assert.deepEqual((await read(reviewerA, { repository: `ACME/${A.toUpperCase()}`, pullRequest: '77' }))[1].verdicts.map(row => row.requestKey), expected.map(([key]) => key));
    // Another commit, another pull request, or a repository with no such verdict: nothing.
    assert.deepEqual((await read(devA, { repository: `acme/${A}`, commit: 'e'.repeat(40) }))[1], { verdicts: [] });
    assert.deepEqual((await read(devA, { repository: `acme/${A}`, pullRequest: '78' }))[1], { verdicts: [] });
    assert.deepEqual((await read(devA, { repository: `acme/${B}`, commit: head }))[1], { verdicts: [] });
    assert.deepEqual((await read(devA, { repository: 'acme/nowhere', commit: head }))[1], { verdicts: [] });
    // A query that names neither or both, a short commit or a repository that is no owner/name is refused.
    for (const query of [{ repository: `acme/${A}` }, { repository: `acme/${A}`, commit: head, pullRequest: '77' }, { repository: `acme/${A}`, commit: 'c'.repeat(12) },
      { commit: head }, { repository: 'acme', commit: head }, { repository: `acme/${A}`, pullRequest: 'x' }]) {
      assert.equal((await read(devA, query))[0], 400, JSON.stringify(query));
    }
    // No token, no read.
    assert.equal((await read('not-a-token', { repository: `acme/${A}`, commit: head }))[0], 401);

    // With the setting off, as it is until runners pass the fields on, a review may finish done without a verdict, as
    // before; a review that gives one still gives the pull request and the commit with it.
    delete env.COLLAB_VERDICT_FIELDS_REQUIRED;
    const loose = await filed(devA, source, { role: 'review' }), looseRun = await start(reviewerA, loose.row, 'r3');
    assert.deepEqual((await refused(finish(reviewerA, looseRun, 'r3', { verdict: 'approved' }), 422, 'exit_state_required')).missing, ['pullRequest', 'headCommit']);
    assert.deepEqual((await refused(finish(reviewerA, looseRun, 'r3', { reviewed: 'PR 77' }), 422, 'exit_state_required')).missing, ['verdict', 'pullRequest', 'headCommit']);
    assert.equal((await finish(reviewerA, looseRun, 'r3'))[0], 200);
    assert.deepEqual((await timeline(loose.row)).map(([action]) => action), ['REVIEW_REQUESTED']);
    await settle(A); await settle(B);
  });

});

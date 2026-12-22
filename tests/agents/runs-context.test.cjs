const { test, after } = require('node:test');
const { readFileSync } = require('node:fs');
const assert = require('node:assert/strict');
const { Prisma } = require('@prisma/client');
const { load } = require('../security/helpers.cjs');
const { seatsDatabase } = require('./seats-db.cjs');

// Token-facing routes accept only cuid-shaped ids.
const owner = 'cowner00001', person = 'cperson0001';
const A = 'cprojecta001', B = 'cprojectb001';
const scopes = ['issues:read', 'issues:write', 'user:read'];
const ago = minutes => new Date(Date.now() - minutes * 60_000);

let db;
after(() => db?.stop());

test('run context: what a fresh session needs to work an issue, in one read', async t => {
  db = await seatsDatabase(async prisma => {
    // People sign in with an email; a seat's account has none.
    await prisma.user.createMany({ data: [owner, person].map(id => ({ id, name: id, email: `${id}@example.test` })) });
    await prisma.workspace.create({ data: { id: 'w', name: 'w', slug: 'w', ownerId: owner } });
    await prisma.workspace.create({ data: { id: 'x', name: 'x', slug: 'x', ownerId: owner } });
    await prisma.workspaceMember.create({ data: { workspaceId: 'w', userId: person } });
    for (const [id, workspaceId] of [[A, 'w'], [B, 'w'], ['cprojectx001', 'x']]) {
      await prisma.project.create({ data: { id, workspaceId, name: id, slug: id, issuePrefix: id.slice(8, 9).repeat(2).toUpperCase() } });
      await prisma.projectStatus.createMany({ data: ['to_do', 'in_review', 'done'].map((name, order) => ({ id: `${id}-${name}`, projectId: id, name, displayName: name, order, isFinal: name === 'done' })) });
    }
    for (const [id, slug] of [['agent-app', 'collab-agent'], ['person-app', 'collab-cli']]) {
      await prisma.app.create({ data: { id, name: slug, slug, publisherId: 'system', status: 'PUBLISHED', visibility: 'PRIVATE', isSystemApp: true,
        // Notes are read with context:read (CLB-1567); the person's token below is minted without it.
        scopes: { create: [...scopes, 'context:read'].map(scope => ({ scope })) } } });
    }
  });
  db.psql(readFileSync('prisma/migrations/20261222000100_note_body_words/migration.sql', 'utf8'));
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
  const seats = load('src/lib/agent-seats.ts', { '@/lib/prisma': { prisma }, '@/lib/agent-handoffs': handoffs, '@/lib/agent-tokens': tokens,
    '@/lib/issue-assignee': load('src/lib/issue-assignee.ts', { './agent-handoffs': handoffs }) }, { Date });
  const middleware = load('src/lib/apps/auth-middleware.ts', { crypto: require('node:crypto'), 'next/server': response,
    '@/lib/apps/crypto': crypto, '@/lib/oauth-scopes': load('src/lib/oauth-scopes.ts'), '@/lib/post-access': load('src/lib/post-access.ts'),
    '@/lib/auth-error-diagnostics': load('src/lib/auth-error-diagnostics.ts'), '@/lib/prisma': { prisma } }, globals);
  // The one search service, with no semantic provider configured: related Notes are a keyword lookup (CLB-1567).
  const searchDeps = { '@/lib/prisma': { prisma }, zod };
  const searchQuery = load('src/lib/agent-search-query.ts', searchDeps, { Buffer });
  const searchService = load('src/lib/agent-search.ts', { ...searchDeps, '@/lib/oauth-scopes': load('src/lib/oauth-scopes.ts'), '@/lib/html-sanitizer': load('src/lib/html-sanitizer.ts'),
    './agent-search-query': searchQuery, './agent-search-lexical': load('src/lib/agent-search-lexical.ts', searchDeps),
    './agent-search-vectors': load('src/lib/agent-search-vectors.ts', { '@qdrant/js-client-rest': {}, './embedding': {}, './qdrant-sync': {}, './agent-search-query': searchQuery },
      { process: { env: {} }, setTimeout, clearTimeout }) }, { Buffer, setTimeout, clearTimeout });
  const related = load('src/lib/agent-search-related.ts', { './agent-search': searchService, './agent-search-query': searchQuery });
  const runsWith = relatedModule => load('src/lib/agent-runs.ts', { zod, '@/lib/prisma': { prisma }, '@/lib/agent-seats': seats, '@/lib/permissions': {}, '@/lib/agent-tokens': tokens,
    '@/lib/agent-search-related': relatedModule }, { Date, setTimeout, clearTimeout });
  const runs = runsWith(related);
  const route = load('src/app/api/apps/auth/issues/[issueIdOrKey]/run-context/route.ts', { '@/lib/apps/auth-middleware': middleware,
    '@/lib/agent-handoff-http': load('src/lib/agent-handoff-http.ts', { zod, 'next/server': response, './agent-handoffs': handoffs }, globals), '@/lib/agent-runs': runs }, globals);

  const seat = async (name, projectId) => {
    const made = await seats.createSeat({ workspaceId: 'w', actorId: owner, projectId, role: 'developer', ownerId: person, name, expiresInDays: 30 });
    return { ...made.seat, token: made.token.token };
  };
  const devA = await seat('dev-a', A), devB = await seat('dev-b', B);
  const personToken = 'collab_person_token', readerToken = 'collab_reader_token';
  await raw.appToken.create({ data: { appId: 'person-app', workspaceId: 'w', userId: person, installationId: null,
    accessToken: Buffer.from(personToken).toString('base64'), scopes } });
  // The same person with a token that may read Notes.
  await raw.appToken.create({ data: { appId: 'person-app', workspaceId: 'w', userId: person, installationId: null,
    accessToken: Buffer.from(readerToken).toString('base64'), scopes: [...scopes, 'context:read'] } });

  const read = async (token, issueIdOrKey) => {
    const reply = await route.GET(new Request('https://collab.test/api', { headers: { Authorization: `Bearer ${token}` } }), { params: Promise.resolve({ issueIdOrKey }) });
    return [reply.status, await reply.json()];
  };
  const context = async target => { const [status, reply] = await read(devA.token, target.issueKey); assert.equal(status, 200, JSON.stringify(reply)); return reply; };
  let count = 0;
  const issue = (data = {}) => raw.issue.create({ data: { workspaceId: 'w', projectId: A, title: `Issue ${++count}`, issueKey: `K-${count}`, statusId: `${data.projectId ?? A}-to_do`, ...data } });
  /** A run on the issue that ended `ended` minutes ago. */
  const run = (target, ended, data) => raw.agentRun.create({ data: { workspaceId: 'w', issueId: target.id, seatId: devA.id, userId: devA.userId,
    runner: 'test', generation: 'g1', state: 'finished', outcome: 'in_review', startedAt: ago(ended + 30), endedAt: ago(ended), ...data } });
  const comment = (target, authorId, minutes, content) => raw.issueComment.create({ data: { issueId: target.id, authorId, content, createdAt: ago(minutes) } });
  const link = (source, relationType, target) => raw.issueRelation.create({ data: { sourceIssueId: source.id, targetIssueId: target.id, relationType } });
  const said = reply => reply.commentsSince.map(row => row.content);

  await t.test('the issue, the last exit note, and only the comments made after the run that left it', async () => {
    const target = await issue({ description: 'What to do', priority: 'high', assigneeId: devA.userId });
    await comment(target, owner, 90, 'first'); await comment(target, devA.userId, 40, 'second'); await comment(target, person, 10, 'third');

    // No run yet: everything that was said.
    const fresh = await context(target);
    assert.deepEqual(fresh.issue, { id: target.id, issueKey: target.issueKey, title: target.title, description: 'What to do', type: 'TASK', priority: 'high',
      projectId: A, status: 'to_do', category: 'todo', assigneeId: devA.userId, agentRequestRole: null });
    assert.deepEqual([fresh.lastExitNote, fresh.lastExitFacts], [null, null]);
    assert.deepEqual(said(fresh), ['first', 'second', 'third']);
    assert.deepEqual(fresh.commentsSince[2], { id: fresh.commentsSince[2].id, content: 'third', createdAt: fresh.commentsSince[2].createdAt, parentId: null, author: { id: person, name: person } });
    assert.deepEqual(fresh.commands, [`collab context get --project-id ${A}`, `collab comments list ${target.issueKey}`, `collab issues activity ${target.issueKey}`,
      `collab seat request --from-issue ${target.issueKey} --role review|release|security|developer --title TITLE --body-file FILE`,
      "collab run finish RUN_ID --generation GENERATION --outcome done|in_review|blocked --note-file FILE --next-step 'ONE LINE' [--pull-request OWNER/REPO#NUMBER --head-commit FULL_HASH]"]);
    assert.deepEqual([fresh.blockers, fresh.requests, fresh.requestFor], [[], [], []]);

    await run(target, 60, { note: 'The first note' });
    const second = await context(target);
    assert.equal(second.lastExitNote, 'The first note');
    // A run that finished before the facts were fields has none.
    assert.deepEqual(second.lastExitFacts, { pullRequest: null, headCommit: null, nextStep: null });
    assert.deepEqual(said(second), ['second', 'third']);

    // A later run that stopped without a note changes neither: the comments since the note are still what the next session lacks.
    await run(target, 20, { state: 'stopped', outcome: null });
    const resumed = await context(target);
    assert.deepEqual([resumed.lastExitNote, said(resumed)], ['The first note', ['second', 'third']]);
    // Nor does a run that is open now.
    await run(target, 0, { state: 'running', outcome: null, endedAt: null });
    assert.deepEqual(said(await context(target)), ['second', 'third']);
    await raw.agentRun.updateMany({ where: { issueId: target.id, endedAt: null }, data: { state: 'finished', outcome: 'done', note: 'The second note', endedAt: ago(5) } });
    const third = await context(target);
    assert.deepEqual([third.lastExitNote, said(third)], ['The second note', []]);
  });

  await t.test("declared stops: an answer written after the seat's question and before the finish is in the next run's context", async () => {
    /** An issue whose run started 90 minutes ago and finished blocked 60 minutes ago, naming the person when `named`. */
    const stopped = async named => {
      const target = await issue({ assigneeId: devA.userId });
      const made = await run(target, 60, { outcome: 'blocked', note: 'Asked which way to run the migration' });
      if (named) await raw.issueActivity.create({ data: { workspaceId: 'w', projectId: A, itemType: 'ISSUE', itemId: target.id, userId: devA.userId, action: 'AGENT_RUN_FINISHED',
        details: JSON.stringify({ runId: made.id, outcome: 'blocked', askedUser: person, nextStep: 'Run the migration the way the answer says' }) } });
      return target;
    };
    const question = "Run the migration in tonight's window, or split it? Reply `window` or `split`.";
    const asked = await stopped(true);
    // What a person wrote before the seat's question, also between two of the seat's comments, is not an answer to it.
    await comment(asked, person, 85, 'Is the backup done?');
    await comment(asked, devA.userId, 80, 'The backup is done.');
    await comment(asked, owner, 75, 'Thanks.');
    await comment(asked, devA.userId, 70, question);
    await comment(asked, person, 65, 'split');
    await comment(asked, person, 10, 'And keep the old column for one release.');
    assert.deepEqual(said(await context(asked)), ['split', 'And keep the old column for one release.']);
    // Before the finish only a person answers: what another seat wrote then is not an answer the next session is handed.
    const bySeat = await stopped(true);
    await comment(bySeat, devA.userId, 70, question);
    await comment(bySeat, devB.userId, 65, 'The review of this change passed.');
    await comment(bySeat, person, 10, 'window');
    assert.deepEqual(said(await context(bySeat)), ['window']);

    // A run that named no person, and one in which the seat wrote nothing: the finish is the boundary, as it was.
    const unnamed = await stopped(false);
    await comment(unnamed, devA.userId, 70, 'Filed the release request.');
    await comment(unnamed, person, 65, 'Seen.');
    await comment(unnamed, person, 10, 'It is released.');
    assert.deepEqual(said(await context(unnamed)), ['It is released.']);
    const silent = await stopped(true);
    await comment(silent, devA.userId, 100, question);
    await comment(silent, person, 65, 'Any news?');
    await comment(silent, person, 10, 'window');
    assert.deepEqual(said(await context(silent)), ['window']);
  });

  await t.test('what blocks the issue, and the requests filed for it', async () => {
    const target = await issue();
    const open = await issue(), settled = await issue({ statusId: `${A}-done` }), related = await issue(), blocked = await issue();
    const review = await issue({ agentRequestRole: 'review', reporterId: devA.userId, statusId: `${A}-in_review` });
    const elsewhere = await issue({ projectId: B, agentRequestRole: 'developer', reporterId: devA.userId });
    await link(open, 'BLOCKS', target); await link(target, 'BLOCKED_BY', settled); await link(related, 'RELATES_TO', target);
    // The issue blocks this one; that is not something it waits for.
    await link(target, 'BLOCKS', blocked);
    await link(review, 'RELATES_TO', target); await link(elsewhere, 'BLOCKS', target);

    const reply = await context(target);
    const ref = (row, status, category, role) => ({ id: row.id, issueKey: row.issueKey, title: row.title, projectId: row.projectId, status, category, ...(role && { requestRole: role }) });
    const byKey = rows => [...rows].sort((a, b) => a.id.localeCompare(b.id));
    assert.deepEqual(byKey(reply.blockers), byKey([ref(open, 'to_do', 'todo'), ref(settled, 'done', 'done'), ref(elsewhere, 'to_do', 'todo', 'developer')]));
    assert.deepEqual(byKey(reply.requests), byKey([ref(review, 'in_review', 'in_review', 'review'), ref(elsewhere, 'to_do', 'todo', 'developer')]));
    assert.deepEqual(reply.requestFor, []);

    // Read as the request, the same links say what it was filed for.
    const asRequest = await context(review);
    assert.deepEqual([asRequest.issue.agentRequestRole, asRequest.requestFor, asRequest.requests, asRequest.blockers], ['review', [ref(target, 'to_do', 'todo')], [], []]);
    assert.deepEqual((await context(elsewhere)).requestFor, [ref(target, 'to_do', 'todo')]);
    // What a request waits on, or is a child of, is not what it was filed for.
    await link(review, 'BLOCKED_BY', open); await link(review, 'PARENT', related);
    const waiting = await context(review);
    assert.deepEqual([waiting.requestFor, waiting.blockers], [[ref(target, 'to_do', 'todo')], [ref(open, 'to_do', 'todo')]]);
  });

  await t.test('security request context uses its own latest verdict, not a nested request verdict', async () => {
    const target = await issue(), request = await issue({ agentRequestRole: 'security' }), child = await issue({ agentRequestRole: 'security' });
    await link(request, 'BLOCKS', target); await link(child, 'BLOCKS', request);
    const verdict = (item, subject, result, reviewed, minutes) => raw.issueActivity.create({ data: {
      itemType: 'ISSUE', itemId: item.id, action: 'SECURITY_VERDICT', workspaceId: 'w', projectId: A, userId: person,
      details: JSON.stringify({ requestId: subject.id, verdict: result, reviewed }), createdAt: ago(minutes),
    } });
    await verdict(request, child, 'failed', 'child commit', 10);
    assert.equal((await context(target)).requests[0].verdict, undefined);
    await verdict(request, request, 'failed', 'old commit', 30);
    await verdict(request, request, 'passed', 'new commit', 20);
    const result = (await context(target)).requests[0];
    assert.deepEqual([result.verdict, result.reviewed], ['passed', 'new commit']);
  });

  await t.test('it is a read: any token of the workspace gets it, by key or by id, and nothing outside the workspace', async () => {
    const target = await issue();
    for (const [token, name] of [[devB.token, target.issueKey], [personToken, target.id]]) {
      const [status, reply] = await read(token, name);
      assert.deepEqual([status, reply.issue?.id], [200, target.id]);
    }
    const foreign = await raw.issue.create({ data: { workspaceId: 'x', projectId: 'cprojectx001', title: 'Elsewhere', issueKey: 'XX-1' } });
    for (const name of [foreign.id, foreign.issueKey, 'K-0']) {
      const [status, reply] = await read(devA.token, name);
      assert.deepEqual([status, reply.error], [404, 'not_found']);
    }
    const trashed = await issue({ deletedAt: new Date() });
    assert.equal((await read(devA.token, trashed.issueKey))[0], 404);
    assert.equal((await read('collab_at_unknown', target.issueKey))[0], 401);
  });

  await t.test('linked issues from another workspace never appear in context', async () => {
    const target = await issue({ agentRequestRole: 'review' });
    const foreign = data => raw.issue.create({ data: { workspaceId: 'x', projectId: 'cprojectx001', title: 'Private', ...data } });
    const outgoingBlocker = await foreign({}), incomingBlocker = await foreign({ agentRequestRole: 'developer' });
    const outgoingRequest = await foreign({ agentRequestRole: 'release' }), filedFor = await foreign({});
    await link(target, 'BLOCKED_BY', outgoingBlocker);
    await link(incomingBlocker, 'BLOCKS', target);
    await link(target, 'RELATES_TO', outgoingRequest);
    await link(target, 'RELATES_TO', filedFor);
    const reply = await context(target);
    assert.deepEqual([reply.blockers, reply.requests, reply.requestFor], [[], [], []]);
  });

  // A status of a project in a workspace these callers are not in: they may not read an issue that has it.
  const unreadable = { statusId: 'cprojectx001-to_do' };

  await t.test('a seat and a member read an issue as before, and of its children and related issues those they may read', async () => {
    const parent = await issue({ description: 'Assigned work', assigneeId: devA.userId });
    const child = await issue({ parentId: parent.id });
    await issue({ parentId: parent.id, ...unreadable });
    const blocker = await issue(), request = await issue({ agentRequestRole: 'review' });
    await link(blocker, 'BLOCKS', parent); await link(request, 'RELATES_TO', parent);
    await link(parent, 'BLOCKED_BY', await issue(unreadable)); await link(await issue({ agentRequestRole: 'review', ...unreadable }), 'RELATES_TO', parent);
    await run(parent, 30, { note: 'Where it stands' }); await comment(parent, person, 5, 'since');
    // The seat it is assigned to, another seat and a member.
    for (const token of [devA.token, devB.token, personToken]) {
      const [status, reply] = await read(token, parent.issueKey);
      assert.equal(status, 200, JSON.stringify(reply));
      assert.deepEqual([reply.issue.description, reply.lastExitNote, said(reply)], ['Assigned work', 'Where it stands', ['since']]);
      assert.deepEqual([reply.children.map(row => row.id), reply.blockers.map(row => row.id), reply.requests.map(row => row.id)], [[child.id], [blocker.id], [request.id]]);
    }
  });

  await t.test('an issue the caller may not read is answered as an issue that does not exist', async () => {
    const target = await issue({ description: 'Not for these callers', ...unreadable });
    await run(target, 30, { note: 'Its note' }); await comment(target, owner, 5, 'its comment');
    const missing = await read(devA.token, 'K-0');
    assert.deepEqual([missing[0], missing[1].error], [404, 'not_found']);
    for (const token of [devA.token, personToken]) for (const name of [target.id, target.issueKey]) assert.deepEqual(await read(token, name), missing);
  });

  await t.test('a membership that is not active reads no run context', async () => {
    const target = await issue({ description: 'For active members' }), inactive = 'cinactive01';
    await raw.user.create({ data: { id: inactive, name: inactive } });
    await raw.workspaceMember.create({ data: { workspaceId: 'w', userId: inactive, status: false } });
    await raw.appToken.create({ data: { appId: 'person-app', workspaceId: 'w', userId: inactive, installationId: null, accessToken: Buffer.from('collab_inactive_token').toString('base64'), scopes } });
    // The token is refused as everywhere in the app API, and the read itself finds no issue.
    assert.equal((await read('collab_inactive_token', target.issueKey))[0], 403);
    await assert.rejects(runs.runContext({ user: { id: inactive }, workspace: { id: 'w' } }, target.issueKey), { code: 'not_found', status: 404 });
  });

  await t.test('the instructions for the run, in three layers, for every role', async () => {
    const { ROLE_CATALOGUE } = load('src/lib/agent-role-catalogue.ts');
    const layers = reply => reply.instructions.map(layer => layer.layer);
    // The organisation's own text for developers here, and for reviewers in another workspace only.
    await raw.agentRoleInstructions.create({ data: { workspaceId: 'w', role: 'developer', text: 'We use British English.' } });
    await raw.agentRoleInstructions.create({ data: { workspaceId: 'x', role: 'reviewer', text: 'Not for w.' } });
    for (const role of ROLE_CATALOGUE.roles) {
      const worker = role.id === 'developer' ? devA : (await seats.createSeat({ workspaceId: 'w', actorId: owner, projectId: B, role: role.id, ownerId: person, name: `${role.id}-b`, expiresInDays: 30 })).seat;
      const target = await issue({ projectId: B, assigneeId: worker.userId, ...(role.requests[0] && { agentRequestRole: role.requests[0].id }) });
      const reply = await context(target);
      // Platform first, then the organisation's for the seat's role in this workspace, then the seat's; a layer with nothing saved is present and empty.
      assert.deepEqual(layers(reply), ['platform', 'organisation', 'seat'], role.id);
      assert.deepEqual(reply.instructions.slice(1).map(layer => layer.text), [role.id === 'developer' ? 'We use British English.' : '', ''], role.id);
      // The role's own prompt, with the seat owner as the person to ask.
      assert.equal(reply.instructions[0].text, role.platformPrompt.replaceAll('{{ownerId}}', person), role.id);
    }
    // An issue no seat works has no role: the three layers are there and empty.
    for (const data of [{}, { assigneeId: person }]) {
      const reply = await context(await issue(data));
      assert.deepEqual(reply.instructions, [{ layer: 'platform', text: '' }, { layer: 'organisation', text: '' }, { layer: 'seat', text: '' }]);
    }
    // A retired seat's issue gets none of its role's instructions.
    const gone = (await seats.createSeat({ workspaceId: 'w', actorId: owner, projectId: A, role: 'reviewer', ownerId: person, name: 'gone', expiresInDays: 30 })).seat;
    const left = await issue({ assigneeId: gone.userId, agentRequestRole: 'review' });
    await raw.agentSeat.update({ where: { id: gone.id }, data: { retiredAt: new Date() } });
    assert.equal((await context(left)).instructions[0].text, '');
  });

  await t.test("the text saved on a seat's page is the seat layer of its next run, and only of that seat's", async () => {
    const mine = await issue({ assigneeId: devA.userId });
    const theirs = await issue({ projectId: B, assigneeId: devB.userId });
    await raw.agentSeat.update({ where: { id: devA.id }, data: { instructions: 'You own the billing module.' } });
    assert.deepEqual((await context(mine)).instructions.map(layer => layer.layer), ['platform', 'organisation', 'seat']);
    assert.equal((await context(mine)).instructions[2].text, 'You own the billing module.');
    // Another seat of the same role and owner keeps its own, empty, layer.
    assert.equal((await context(theirs)).instructions[2].text, '');
    // Removed on the page, the next run gets an empty seat layer again.
    await raw.agentSeat.update({ where: { id: devA.id }, data: { instructions: null } });
    assert.equal((await context(mine)).instructions[2].text, '');
  });

  await t.test("a seat with the organisation's own role gets four layers: its base role's platform and organisation layers, the role's, the seat's (CLB-626)", async () => {
    const { ROLE_CATALOGUE } = load('src/lib/agent-role-catalogue.ts');
    const qa = await raw.agentCustomRole.create({ data: { workspaceId: 'w', name: 'QA Tester', baseRole: 'developer', instructions: 'Write the failing test first.' } });
    const tester = (await seats.createSeat({ workspaceId: 'w', actorId: owner, projectId: B, role: 'developer', ownerId: person, name: 'qa-b', expiresInDays: 30 })).seat;
    await raw.agentSeat.update({ where: { id: tester.id }, data: { customRoleId: qa.id, instructions: 'You own the test suite.' } });
    const target = await issue({ projectId: B, assigneeId: tester.userId });
    const organisation = (await raw.agentRoleInstructions.findUnique({ where: { workspaceId_role: { workspaceId: 'w', role: 'developer' } } }))?.text ?? '';
    assert.deepEqual((await context(target)).instructions, [
      { layer: 'platform', text: ROLE_CATALOGUE.getRole('developer').platformPrompt.replaceAll('{{ownerId}}', person) },
      { layer: 'organisation', text: organisation },
      { layer: 'role', text: 'Write the failing test first.' },
      { layer: 'seat', text: 'You own the test suite.' },
    ]);
    // A retired role is one no new seat takes: the seats that have it keep its layer.
    await raw.agentCustomRole.update({ where: { id: qa.id }, data: { retiredAt: new Date(), instructions: '' } });
    assert.deepEqual((await context(target)).instructions.map(layer => [layer.layer, layer.text]).slice(2), [['role', ''], ['seat', 'You own the test suite.']]);
    // A seat of a built-in role still gets three.
    assert.deepEqual((await context(await issue({ assigneeId: devA.userId }))).instructions.map(layer => layer.layer), ['platform', 'organisation', 'seat']);
  });

  await t.test("a system admin's edit of a role's platform prompt is the platform layer of the next run, in every workspace", async () => {
    const { ROLE_CATALOGUE } = load('src/lib/agent-role-catalogue.ts');
    const shipped = ROLE_CATALOGUE.getRole('developer').platformPrompt.replaceAll('{{ownerId}}', person);
    const platform = async target => (await context(target)).instructions[0].text;
    const target = await issue({ assigneeId: devA.userId });
    // With no edit, the repository's text exactly.
    assert.equal(await platform(target), shipped);
    // A run that started before the edit keeps what it received.
    await run(target, 0, { state: 'running', outcome: null, endedAt: null, startedAt: ago(10) });
    const edit = (version, text, minutes) => raw.agentPlatformPrompt.create({ data: { role: 'developer', version, text, reason: `Version ${version}`, shippedSha256: 'x', createdById: owner, createdAt: ago(minutes) } });
    await edit(1, 'Before the run. Ask {{ownerId}}.', 20);
    await edit(2, 'Edited during the run. Ask {{ownerId}}.', 5);
    assert.equal(await platform(target), `Before the run. Ask ${person}.`);
    // The next run gets the latest edit, with the seat owner named.
    await raw.agentRun.updateMany({ where: { issueId: target.id, endedAt: null }, data: { state: 'finished', outcome: 'done', endedAt: ago(1) } });
    assert.equal(await platform(target), `Edited during the run. Ask ${person}.`);
    // A seat of the role in another workspace gets it too; another role does not.
    const elsewhere = (await seats.createSeat({ workspaceId: 'x', actorId: owner, projectId: 'cprojectx001', role: 'developer', ownerId: owner, name: 'dev-x', expiresInDays: 30 })).seat;
    const foreign = await raw.issue.create({ data: { workspaceId: 'x', projectId: 'cprojectx001', title: 'There', issueKey: 'XX-9', assigneeId: elsewhere.userId } });
    // Read with a person's token of that workspace: the run context is the same whoever reads it.
    await raw.appToken.create({ data: { appId: 'person-app', workspaceId: 'x', userId: owner, installationId: null, accessToken: Buffer.from('collab_owner_x_token').toString('base64'), scopes } });
    const [status, reply] = await read('collab_owner_x_token', foreign.issueKey);
    assert.deepEqual([status, reply.instructions[0].text], [200, `Edited during the run. Ask ${owner}.`]);
    const reviewer = (await seats.createSeat({ workspaceId: 'w', actorId: owner, projectId: A, role: 'reviewer', ownerId: person, name: 'rev-a', expiresInDays: 30 })).seat;
    assert.equal(await platform(await issue({ assigneeId: reviewer.userId, agentRequestRole: 'review' })), ROLE_CATALOGUE.getRole('reviewer').platformPrompt.replaceAll('{{ownerId}}', person));
    // Back to the repository's text: runs receive the shipped text again.
    await edit(3, null, 0);
    assert.equal(await platform(target), shipped);
  });

  // CLB-1567: up to five Notes related to the issue, read with the caller's current Note access and its seat's project.
  const note = (id, projectId, title, content = '') => raw.note.create({ data: { id, title, content, authorId: owner, workspaceId: 'w', projectId,
    scope: projectId ? 'PROJECT' : 'WORKSPACE' } });
  const keyword = { mode: 'keyword', fallback: false, reason: null };
  const relatedOf = async (token, target) => { const [status, reply] = await read(token, target.issueKey); assert.equal(status, 200, JSON.stringify(reply)); return reply; };
  // Six Notes match the Orbit issue: two in its project A, three in B and one of the whole workspace. Those of B and
  // the workspace say Orbit twice, so they score higher; the current project still comes first.
  await note('cnoteorbita1', A, 'Orbit decision', 'Orbit rollout');
  await note('cnoteorbita2', A, 'Orbit decision');
  await note('cnoteorbitb1', B, 'Orbit decision', 'Orbit decision Orbit decision');
  await note('cnoteorbitb2', B, 'Orbit decision', 'Orbit decision Orbit decision');
  await note('cnoteorbitb3', B, 'Orbit decision', 'Orbit decision Orbit decision');
  await note('cnoteorbitw1', null, 'Orbit decision', 'Orbit decision Orbit decision');
  const orbit = await issue({ title: 'Orbit decision', description: '<p>Use the <strong>Orbit</strong> decision for this</p>', assigneeId: devA.userId });
  const url = id => `/w/notes/${id}`;

  await t.test('Given six relevant notes and duplicate hits, when starting a run, then return five distinct titles and links with current project preferred (1)', async () => {
    const reply = await relatedOf(readerToken, orbit);
    assert.equal(reply.relatedNotes.length, 5, JSON.stringify(reply.relatedNotes));
    for (const row of reply.relatedNotes) assert.deepEqual(Object.keys(row).sort(), ['title', 'url']);
    // The project’s Notes are listed once and first.
    assert.equal(new Set(reply.relatedNotes.map(row => row.url)).size, 5);
    assert.deepEqual(reply.relatedNotes.slice(0, 2).map(row => row.url).sort(), [url('cnoteorbita1'), url('cnoteorbita2')]);
    assert.deepEqual(reply.relatedNotes.map(row => row.title), Array(5).fill('Orbit decision'));
    // The rest of the handoff is there as before.
    assert.deepEqual([reply.issue.id, reply.instructions.length, reply.blockers], [orbit.id, 3, []]);
  });

  await t.test('Given no hits, when opening context, then return an empty list (2)', async () => {
    const reply = await relatedOf(readerToken, await issue({ title: 'Unfindablequasar', description: null }));
    assert.deepEqual([reply.relatedNotes, reply.relatedSearch], [[], keyword]);
  });

  await t.test('Given a restricted seat, when another project matches, then include only authorized projects (3)', async () => {
    // A seat of project A sees only A's Notes; a seat of B reading the same issue sees only B's.
    const mine = await relatedOf(devA.token, orbit);
    assert.deepEqual(mine.relatedNotes.map(row => row.url).sort(), [url('cnoteorbita1'), url('cnoteorbita2')]);
    const theirs = await relatedOf(devB.token, orbit);
    assert.deepEqual(theirs.relatedNotes.map(row => row.url).sort(), [url('cnoteorbitb1'), url('cnoteorbitb2'), url('cnoteorbitb3')]);
    // A token without context:read reads the handoff and no Note.
    const unscoped = await relatedOf(personToken, orbit);
    assert.deepEqual([unscoped.relatedNotes, unscoped.relatedSearch], [[], { mode: 'keyword', fallback: true, reason: 'insufficient_scope' }]);
    assert.equal(unscoped.issue.id, orbit.id);
  });

  await t.test('Given revoked issue or note access, when retrieving context, then disclose no related material (4)', async () => {
    // A Note made restricted is gone from the suggestions at the next read.
    await raw.note.update({ where: { id: 'cnoteorbita2' }, data: { isRestricted: true } });
    assert.deepEqual((await relatedOf(devA.token, orbit)).relatedNotes.map(row => row.url), [url('cnoteorbita1')]);
    await raw.note.update({ where: { id: 'cnoteorbita2' }, data: { isRestricted: false } });
    // An issue the caller may no longer read: not found, with nothing related.
    const gone = await issue({ title: 'Orbit decision' });
    await raw.issue.update({ where: { id: gone.id }, data: unreadable });
    const [status, reply] = await read(devA.token, gone.issueKey);
    assert.deepEqual([status, reply.relatedNotes, reply.relatedSearch], [404, undefined, undefined]);
    // A seat retired since its token was minted may still read the issue, and is given no Note.
    const retired = await seat('dev-retired', A);
    assert.equal((await relatedOf(retired.token, orbit)).relatedNotes.length, 2);
    await raw.agentSeat.update({ where: { id: retired.id }, data: { retiredAt: new Date() } });
    const after = await relatedOf(retired.token, orbit);
    assert.deepEqual([after.relatedNotes, after.relatedSearch], [[], { mode: 'keyword', fallback: true, reason: 'seat_retired' }]);
  });

  const caller = { user: { id: devA.userId }, workspace: { id: 'w', slug: 'w' }, token: { scopes: [...scopes, 'context:read'] } };
  // A direct read's answer, as the route would send it.
  const direct = async (module, target) => JSON.parse(JSON.stringify(await module.runContext(caller, target.issueKey)));
  const handoff = reply => ({ ...reply, relatedNotes: undefined, relatedSearch: undefined });

  await t.test('Given a timeout, when the lookup exceeds 250 ms, then preserve the handoff and explain missing suggestions (5)', async () => {
    await run(orbit, 10, { note: 'Where the Orbit work stands' });
    await comment(orbit, person, 5, 'Orbit is agreed');
    const full = await direct(runs, orbit);
    // A lookup that never answers is cut off at 250 ms: the handoff is the same, and says why it has no suggestions.
    const started = Date.now();
    const slow = await direct(runsWith({ relatedNoteCandidates: () => new Promise(() => {}) }), orbit);
    const took = Date.now() - started;
    assert.ok(took >= 240 && took < 2000, `run context with a stalled lookup took ${took} ms`);
    assert.deepEqual([slow.relatedNotes, slow.relatedSearch], [[], { mode: 'keyword', fallback: true, reason: 'timeout' }]);
    assert.deepEqual(handoff(slow), handoff(full));
    assert.deepEqual([slow.lastExitNote, slow.commentsSince.map(row => row.content)], ['Where the Orbit work stands', ['Orbit is agreed']]);
    // A lookup that fails is the same: the handoff, and the reason.
    const failed = await direct(runsWith({ relatedNoteCandidates: async () => { throw new Error('search is down'); } }), orbit);
    assert.deepEqual([failed.relatedNotes, failed.relatedSearch], [[], { mode: 'keyword', fallback: true, reason: 'unavailable' }]);
    assert.deepEqual(handoff(failed), handoff(full));
    // Deriving the words is inside the budget too: a description of unclosed markup does not hold the read up.
    const unclosed = await issue({ title: 'Orbit decision', description: '<'.repeat(200_000) });
    const asked = [];
    const begun = Date.now();
    await direct(runsWith({ relatedNoteCandidates: async (...args) => { asked.push(args[1]); return []; } }), unclosed);
    assert.ok(Date.now() - begun < 2000, `run context with unclosed markup took ${Date.now() - begun} ms`);
    assert.ok(asked.length > 0 && asked.every(text => /\borbit\b/.test(text)), JSON.stringify(asked));
  });

  await t.test('oversized terms cannot hide matching words or split a term at the search limit', async () => {
    const target = await issue({ title: 'This', description: 'x'.repeat(600) + ' Orbit decision' });
    const reply = await direct(runs, target);
    assert.ok(reply.relatedNotes.some(row => row.title === 'Orbit decision'));
    const words = Array.from({ length: 8 }, (_, i) => 'a'.repeat(63) + i);
    const crowded = await issue({ title: 'This', description: words.join(' ') + ' Orbit' });
    const asked = [];
    await direct(runsWith({ relatedNoteCandidates: async (_, text) => { asked.push(text); return []; } }), crowded);
    assert.deepEqual(asked, [[...words.slice(0, 7), 'orbit'].join(' or ')]);
  });

  await t.test('Given lexical suggestions, when viewing context, then label keyword mode and any fallback (6)', async () => {
    const reply = await relatedOf(devA.token, orbit);
    assert.ok(reply.relatedNotes.length > 0);
    assert.deepEqual(reply.relatedSearch, keyword);
    // The lookup asks for keyword Notes only, with the issue's words and the caller's own token.
    const asked = [];
    const started = Date.now();
    const spy = await direct(runsWith({ relatedNoteCandidates: async (...args) => { asked.push(JSON.parse(JSON.stringify(args))); return []; } }), orbit);
    assert.deepEqual(spy.relatedSearch, keyword);
    assert.equal(asked.length, 1, 'rank related Notes once per context read');
    const { deadline } = asked[0][2];
    assert.ok(deadline >= started + runs.RELATED_NOTES_MS && deadline <= Date.now() + runs.RELATED_NOTES_MS);
    for (const [who] of asked) assert.deepEqual(who, { kind: 'token', userId: devA.userId, workspaceId: 'w', scopes: caller.token.scopes });
    assert.ok(asked.every(([, text]) => /\borbit\b/i.test(text) && /\bdecision\b/i.test(text) && !/strong|<p>/i.test(text)), JSON.stringify(asked));
  });
});

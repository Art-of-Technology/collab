const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Prisma } = require('@prisma/client');
const { load } = require('../security/helpers.cjs');
const { seatsDatabase } = require('./seats-db.cjs');

const owner = 'cowner00001', admin = 'cadmin00001', member = 'cmember0001', stranger = 'cstranger01';
const A = 'cprojecta001', B = 'cprojectb001', C = 'cprojectc001';
// Noon UTC: today is 11 December, and anything before midnight is yesterday's.
const now = new Date('2026-12-11T12:00:00.000Z');
const at = minutes => new Date(now.getTime() + minutes * 60_000);
// What the loaded code returns was made in its own context: compared as data.
const plain = value => JSON.parse(JSON.stringify(value));

let db, today;
after(() => db?.stop());

before(async () => {
  db = await seatsDatabase(async prisma => {
    await prisma.user.createMany({ data: [owner, admin, member, stranger, 'cseatdev001', 'cseatrev001', 'cseatlead01', 'cseatelse01'].map(id => ({ id, name: id })) });
    await prisma.workspace.create({ data: { id: 'w', name: 'w', slug: 'team', ownerId: owner } });
    await prisma.workspaceMember.createMany({ data: [{ workspaceId: 'w', userId: admin, role: 'ADMIN' }, { workspaceId: 'w', userId: member }] });
    await prisma.workspace.create({ data: { id: 'w2', name: 'w2', slug: 'elsewhere', ownerId: stranger } });
    for (const [id, workspaceId, name] of [[A, 'w', 'Alpha'], [B, 'w', 'Beta'], [C, 'w2', 'Gamma']]) {
      await prisma.project.create({ data: { id, workspaceId, name, slug: id, issuePrefix: name.slice(0, 2).toUpperCase() } });
      await prisma.projectStatus.createMany({ data: ['to_do', 'done'].map((status, order) => ({ id: `${id}-${status}`, projectId: id, name: status, displayName: status, order, isFinal: status === 'done' })) });
    }
  });
  const raw = db.prisma;
  // The application's client, so Trash is hidden here as it is in production.
  const prisma = raw.$extends(load('src/lib/issue-visibility.ts').issueVisibilityExtension(Prisma.dmmf.datamodel.models));
  const finder = load('src/lib/issue-finder.ts', { '@/lib/prisma': { prisma } });
  const templates = load('src/lib/issue-templates.ts', { '@/lib/comment-html': load('src/lib/comment-html.ts', { 'isomorphic-dompurify': { default: require('isomorphic-dompurify') }, marked: require('marked') }) });
  const routines = load('src/lib/agent-routines.ts', { zod: require('zod'), 'next/server': { NextResponse: Response }, '@/lib/prisma': { prisma },
    '@/lib/request-session': { getServerSession: async () => null }, '@/lib/auth-options': { authOptions: {} }, '@/lib/permissions': {}, '@/lib/slug-resolvers': {},
    '@/lib/issue-finder': finder, '@/lib/issue-templates': templates, '@/lib/issue-template-store': {},
    // This page fires no routine, so nothing is announced.
    '@/lib/event-bus': {} }, { Date });
  const page = load('src/lib/agents-today.ts', { '@/lib/prisma': { prisma }, '@/lib/post-access': load('src/lib/post-access.ts'), '@/lib/issue-finder': finder,
    '@/lib/agent-routines': routines,
    // The real rule Project Burn uses for who sees spend (CLB-826).
    '@/lib/workspace-authority': load('src/lib/workspace-authority.ts', { './prisma': { prisma } }) }, { Date });
  today = async (userId, workspace = 'team') => plain(await page.readToday(userId, workspace, now));

  const seat = (id, userId, projectId, workspaceId = 'w', ownerId = null, role = 'developer') =>
    raw.agentSeat.create({ data: { id, workspaceId, projectId, role, userId, name: id, isDefault: projectId !== null, ownerId } });
  await seat('dev-a', 'cseatdev001', A, 'w', member);
  await seat('rev-a', 'cseatrev001', A, 'w', owner, 'reviewer');
  // A seat of the whole workspace (CLB-613) works on issues of several projects.
  await seat('lead-w', 'cseatlead01', null);
  await seat('dev-c', 'cseatelse01', C, 'w2');
  let count = 0;
  const issue = (projectId = A, data = {}) => raw.issue.create({ data: { workspaceId: projectId === C ? 'w2' : 'w', projectId, title: `Issue ${++count}`,
    issueKey: `AL-${count}`, statusId: `${projectId}-to_do`, ...data } });
  const run = async (seatId, startedAt, data = {}, issueData = {}, projectId = A) => {
    const { userId, workspaceId } = await raw.agentSeat.findUniqueOrThrow({ where: { id: seatId } });
    const { id: issueId } = await issue(projectId, issueData);
    return raw.agentRun.create({ data: { workspaceId, issueId, seatId, userId, runner: 'test', generation: 'g', startedAt, ...data } });
  };
  const finished = (outcome, usd) => ({ state: 'finished', outcome, endedAt: at(-10), ...(usd !== undefined && { usage: { estimatedUSD: usd } }) });
  const question = (id, text, answer = null) => ({ id, text, answer });

  await run('dev-a', at(-600), finished('done', 2));
  await run('dev-a', at(-500), finished('done', 0.5));
  await run('dev-a', at(-400), finished('in_review'));
  await run('dev-a', at(-300), finished('blocked'));
  // Lost: marked so, or its lease ran out before anything marked it.
  await run('dev-a', at(-200), { state: 'lost', leaseUntil: at(-150) });
  await run('lead-w', at(-100), { state: 'waiting', leaseUntil: at(-1), ask: [question('q-lapsed', 'Nobody waits for this one')] });
  // Still open: working, and waiting for an answer.
  await run('dev-c', at(-20), { state: 'running', leaseUntil: at(1) }, {}, C);
  const asked = await run('dev-a', at(-15), { state: 'waiting', leaseUntil: at(1), ask: [question('q-old', 'First?', { decision: 'approved', text: null, userId: member, at: at(-16).toISOString() }), question('q-dev', 'Ship the page?')] });
  // Ended without an outcome: its session was stopped, or a lost run was cleared.
  await run('dev-a', at(-50), { state: 'stopped', endedAt: at(-40) });
  // Started yesterday, or on an issue in the Trash: not today's, not shown.
  await run('dev-a', new Date('2026-12-10T23:59:00.000Z'), finished('done', 9));
  await run('dev-a', at(-60), finished('done', 7), { deletedAt: at(-5) });
  await run('rev-a', at(-90), finished('done', 1.25));
  // A question asked yesterday is still open today.
  const yesterday = await run('rev-a', new Date('2026-12-10T20:00:00.000Z'), { state: 'waiting', leaseUntil: at(1), ask: [question('q-rev', 'Which <b>branch</b>?')] });
  await run('lead-w', at(-30), finished('in_review'), {}, B);
  // Another workspace's seat is not this workspace's day.
  await run('dev-c', at(-30), finished('done', 5), {}, C);
  today.asked = asked;
  today.yesterday = yesterday;

  const routine = (id, seatId, title, data) => raw.agentRoutine.create({ data: { id, workspaceId: 'w', projectId: A, seatId, title, body: 'Body', everyMinutes: 60,
    nextDueAt: at(60), createdById: owner, ...data } });
  await routine('r-on', 'dev-a', 'Weekly sweep', {});
  await routine('r-paused', 'dev-a', 'Nightly triage', { enabled: false, pausedReason: 'Paused after three failed runs' });
  // Switched off by a person, with no reason: not a stopped routine.
  await routine('r-off', 'rev-a', 'Old digest', { enabled: false });
  await raw.agentRoutine.create({ data: { id: 'r-else', workspaceId: 'w2', projectId: C, seatId: 'dev-c', title: 'Elsewhere', body: 'Body', everyMinutes: 60,
    nextDueAt: at(60), createdById: stranger, enabled: false, pausedReason: 'Other workspace' } });
});

test("today's runs are counted per seat by outcome, with lost runs and open questions (criterion 1)", async () => {
  const view = await today(member);
  assert.deepEqual(view.workspace, { id: 'w', slug: 'team' });
  assert.equal(view.day, '2026-12-11');
  assert.deepEqual(view.seats.map(({ id, name, project, runs, outcomes }) => ({ id, name, project, runs, outcomes })), [
    { id: 'dev-a', name: 'dev-a', project: 'Alpha', runs: 7, outcomes: { done: 2, in_review: 1, blocked: 1, lost: 1, open: 1, stopped: 1 } },
    // A seat of the whole workspace has no project of its own.
    { id: 'lead-w', name: 'lead-w', project: null, runs: 2, outcomes: { done: 0, in_review: 1, blocked: 0, lost: 1, open: 0, stopped: 0 } },
    { id: 'rev-a', name: 'rev-a', project: 'Alpha', runs: 1, outcomes: { done: 1, in_review: 0, blocked: 0, lost: 0, open: 0, stopped: 0 } },
  ]);
  // The runs that wait for an answer now, whenever they started, each with its issue. A question's text is its seat owner's
  // to read, as on the issue's page; a run whose lease ran out is lost, not waiting.
  const ref = async ({ id, issueId }) => { const { issueKey, title } = await db.prisma.issue.findUniqueOrThrow({ where: { id: issueId } }); return { runId: id, issueId, issueKey, title }; };
  assert.deepEqual(view.questions.map(({ runId, issueId, issueKey, title, seat, question, since }) => ({ runId, issueId, issueKey, title, seat, question, since })), [
    { ...await ref(today.yesterday), seat: 'rev-a', question: null, since: '2026-12-10T20:00:00.000Z' },
    { ...await ref(today.asked), seat: 'dev-a', question: 'Ship the page?', since: at(-15).toISOString() },
  ]);
  assert.equal((await today(owner)).questions.find(row => row.seat === 'rev-a').question, 'Which <b>branch</b>?');
  assert.equal((await today(owner)).questions.find(row => row.seat === 'dev-a').question, null);
  // Not the person's workspace: nothing at all, by its slug or its ID.
  assert.equal(await today(stranger), null);
  assert.equal(await today(member, 'w2'), null);
  assert.deepEqual((await today(stranger, 'elsewhere')).seats.map(seat => [seat.id, seat.outcomes.done, seat.outcomes.open]), [['dev-c', 1, 1]]);
});

test('a member who is not an owner or admin gets no dollar figure in the reply (criterion 2)', async () => {
  const view = await today(member);
  assert.equal(view.costShown, false);
  // The flag that says no figure is given is the only word about cost in the reply.
  const { costShown: _flag, ...rest } = view;
  assert.doesNotMatch(JSON.stringify(rest), /usd|cost|spend|estimated|\$/i);
  for (const person of [owner, admin]) {
    const billed = await today(person);
    assert.equal(billed.costShown, true, person);
    // The day's cost per seat from what its runs reported; null where none of today's runs reported one.
    assert.deepEqual(billed.seats.map(seat => [seat.id, seat.costUSD]), [['dev-a', 2.5], ['lead-w', null], ['rev-a', 1.25]], person);
  }
});

test('the routines switched off with a reason are listed with that reason, for the projects the person may read', async () => {
  assert.deepEqual((await today(member)).routines, [{ id: 'r-paused', title: 'Nightly triage', seatId: 'dev-a', seat: 'dev-a', project: 'Alpha', reason: 'Paused after three failed runs' }]);
});

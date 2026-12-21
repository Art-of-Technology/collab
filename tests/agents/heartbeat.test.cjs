const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { Prisma } = require('@prisma/client');
const { load } = require('../security/helpers.cjs');
const { seatsDatabase } = require('./seats-db.cjs');

const now = new Date('2026-12-13T10:00:00Z');
const at = minutes => new Date(+now + minutes * 60_000);
let db, raw, modules;
before(async () => {
  db = await seatsDatabase();
  raw = db.prisma;
  await raw.user.createMany({ data: [{ id: 'owner', name: 'Owner', email: 'owner@example.test' }, { id: 'dev', name: 'Dev' }] });
  await raw.workspace.create({ data: { id: 'w', name: 'w', slug: 'w', ownerId: 'owner' } });
  await raw.workspaceMember.create({ data: { workspaceId: 'w', userId: 'dev' } });
  for (const id of ['p', 'other']) await raw.project.create({ data: { id, workspaceId: 'w', name: id, slug: id, issuePrefix: id, agentMode: 'seats' } });
  await raw.projectStatus.createMany({ data: ['blocked', 'done'].map((name, order) => ({
    id: name, name, displayName: name, projectId: 'p', category: name, order, isFinal: name === 'done',
  })) });
  await raw.agentSeat.create({ data: { id: 'seat', userId: 'dev', name: 'Dev', workspaceId: 'w', projectId: 'p', role: 'developer' } });
  await raw.user.create({ data: { id: 'dev2', name: 'Dev 2' } });
  await raw.workspace.create({ data: { id: 'x', name: 'x', slug: 'x', ownerId: 'owner' } });
  await raw.workspaceMember.create({ data: { workspaceId: 'x', userId: 'dev2' } });
  await raw.project.create({ data: { id: 'q', workspaceId: 'x', name: 'q', slug: 'q', issuePrefix: 'q', agentMode: 'seats' } });
  await raw.agentSeat.create({ data: { id: 'second', userId: 'dev2', name: 'Dev 2', workspaceId: 'x', projectId: 'q', role: 'developer' } });
  const prisma = raw.$extends(load('src/lib/issue-visibility.ts').issueVisibilityExtension(Prisma.dmmf.datamodel.models));
  const deps = { '@/lib/prisma': { prisma }, zod: require('zod'), '@/lib/permissions': {}, '@/lib/agent-tokens': {} };
  deps['@/lib/agent-seats'] = load('src/lib/agent-seats.ts', { ...deps, '@/lib/agent-handoffs': {}, '@/lib/issue-assignee': {} }, { Date });
  modules = { ...deps, '@/lib/agent-runs': load('src/lib/agent-runs.ts', deps, { Date }) };
});
beforeEach(async () => {
  await raw.issue.deleteMany();
  await raw.issueActivity.deleteMany();
  await raw.appAuditLog.deleteMany();
});
after(() => db?.stop());

function heartbeat(flag = 'enabled', globals = {}) {
  return load('src/lib/agent-heartbeat.ts', modules, { Date, process: { env: { COLLAB_HEARTBEAT: flag } }, ...globals });
}
const issue = (id, data = {}) => raw.issue.create({ data: { id, title: id, projectId: 'p', workspaceId: 'w', assigneeId: 'dev',
  createdAt: at(-300), updatedAt: at(-300), ...data } });
const run = (issueId, reason, start, data = {}) => raw.agentRun.create({ data: { issueId, workspaceId: 'w', userId: 'dev', seatId: 'seat',
  runner: 'test', generation: 'g', state: 'finished', outcome: 'blocked', startedAt: at(start), endedAt: at(start + 1), reason, ...data } });
const block = (sourceIssueId, targetIssueId, relationType = 'BLOCKED_BY') =>
  raw.issueRelation.create({ data: { sourceIssueId, targetIssueId, relationType } });
const wakes = async () => (await raw.agentWake.findMany({ orderBy: { issueId: 'asc' } })).map(row => row.issueId);

test('classify actual waits', async () => {
  const { waitsOn, sweepHeartbeat } = heartbeat();
  for (const [facts, kind] of [
    [{ running: true, askedUser: 'owner' }, 'running'],
    [{ askedUser: 'owner' }, 'person'],
    [{ askedUser: 'owner', answered: true }, 'nobody'],
    [{ openBlocker: true }, 'issue'],
    [{ openBlocker: true, openRequest: true }, 'seat'],
    [{ leadBlocked: true, heldChild: true }, 'issue'],
    [{ leadBlocked: true }, 'nobody'],
    [{ heldChild: true }, 'nobody'],
    [{}, 'nobody'],
  ]) assert.equal(waitsOn(facts).kind, kind);

  for (const id of ['active', 'ask', 'blocked', 'review']) await issue(id);
  await run('active', 'assigned', -150, { state: 'running', outcome: null, endedAt: null });
  const stop = await run('ask', 'assigned', -150);
  await raw.issueActivity.create({ data: { workspaceId: 'w', projectId: 'p', userId: 'dev', itemId: 'ask',
    action: 'AGENT_RUN_FINISHED', details: JSON.stringify({ runId: stop.id, askedUser: 'owner' }) } });
  await issue('dependency', { assigneeId: 'owner' });
  await block('dependency', 'blocked', 'BLOCKS');
  await issue('request', { agentRequestRole: 'review', reporterId: 'dev' });
  await block('review', 'request', 'RELATES_TO');
  await raw.agentSeat.update({ where: { id: 'seat' }, data: { role: 'lead' } });
  try {
    await issue('epic', { type: 'EPIC' });
    await run('epic', 'assigned', -150);
    await issue('child', { parentId: 'epic', assigneeId: 'owner' });
    await sweepHeartbeat(now);
    assert.deepEqual(await wakes(), ['request']);
    await raw.issue.update({ where: { id: 'child' }, data: { assigneeId: null } });
    await sweepHeartbeat(at(10));
    assert.deepEqual(await wakes(), ['epic', 'request']);
  } finally {
    await raw.agentSeat.update({ where: { id: 'seat' }, data: { role: 'developer' } });
  }
});

test('one wake after an hour', async () => {
  const { sweepHeartbeat } = heartbeat();
  await issue('quiet', { lastProgressAt: at(-60), statusId: 'blocked' });
  await sweepHeartbeat(at(-1));
  assert.deepEqual(await wakes(), []);
  await Promise.all([sweepHeartbeat(now), heartbeat().sweepHeartbeat(now)]);
  const wake = await raw.agentWake.findFirstOrThrow();
  assert.deepEqual([wake.issueId, wake.userId, wake.workspaceId, wake.reason, wake.runId], ['quiet', 'dev', 'w', 'stalled', null]);
  await issue('later');
  await sweepHeartbeat(at(5));
  assert.deepEqual(await wakes(), ['quiet'], 'this interval was already claimed');
  await sweepHeartbeat(at(10));
  assert.deepEqual(await wakes(), ['later', 'quiet']);
  const consumed = await run('quiet', 'stalled', 11);
  await raw.agentWake.update({ where: { id: wake.id }, data: { runId: consumed.id } });
  await raw.issue.update({ where: { id: 'quiet' }, data: { lastProgressAt: consumed.endedAt, updatedAt: at(13) } });
  await sweepHeartbeat(at(90));
  assert.deepEqual(await wakes(), ['later', 'quiet'], 'continued silence goes to Home');
  await raw.issue.update({ where: { id: 'quiet' }, data: { lastProgressAt: at(91) } });
  await sweepHeartbeat(at(160));
  assert.deepEqual(await wakes(), ['later', 'quiet', 'quiet']);
});

test('disabled and model free', async () => {
  await issue('eligible');
  const disabled = heartbeat('off');
  assert.equal(disabled.startHeartbeat(), undefined);
  await disabled.sweepHeartbeat(now);
  assert.deepEqual(await wakes(), []);
  await issue('wrong-project', { projectId: 'other' });
  await issue('done', { statusId: 'done' });
  await issue('trash', { deletedAt: at(-100) });
  await issue('recent');
  await raw.issueComment.create({ data: { issueId: 'recent', authorId: 'owner', content: 'news', createdAt: at(-1) } });
  // The loader exposes no model clients and a network attempt fails the test.
  let calls = 0;
  const enabled = heartbeat('enabled', { fetch: () => { calls++; throw Error('unexpected network'); } });
  await enabled.sweepHeartbeat(now);
  assert.deepEqual(await wakes(), ['eligible']);
  await raw.project.update({ where: { id: 'p' }, data: { agentMode: 'handoffs' } });
  try {
    await enabled.sweepHeartbeat(at(120));
    assert.deepEqual(await wakes(), ['eligible']);
  } finally {
    await raw.project.update({ where: { id: 'p' }, data: { agentMode: 'seats' } });
  }
  await raw.workspaceMember.updateMany({ where: { userId: 'dev' }, data: { status: false } });
  try {
    await enabled.sweepHeartbeat(at(130));
    assert.deepEqual(await wakes(), ['eligible']);
  } finally {
    await raw.workspaceMember.updateMany({ where: { userId: 'dev' }, data: { status: true } });
  }
  assert.equal(calls, 0);

  let ticks = 0, timer;
  const prisma = { project: { findMany: async () => { ticks++; return []; } } };
  const scheduler = load('src/lib/agent-heartbeat.ts', { ...modules, '@/lib/prisma': { prisma } }, {
    process: { env: { COLLAB_HEARTBEAT: 'enabled' } },
    setInterval(callback, delay) { timer = { callback, delay }; return { unref() {} }; },
  });
  scheduler.startHeartbeat();
  assert.equal(ticks, 1);
  assert.equal(timer.delay, 600_000);
  timer.callback();
  assert.equal(ticks, 2);
});

test('completion and cap', async () => {
  const { sweepHeartbeat } = heartbeat();
  await issue('resolved');
  await run('resolved', 'assigned', -150);
  await issue('done', { assigneeId: 'owner', statusId: 'done', updatedAt: at(-80) });
  await block('resolved', 'done');
  await issue('capped');
  await issue('bypass');
  for (const [index, reason] of ['assigned', 'resume', 'reply'].entries()) {
    await run('capped', 'child_done', -1440 + 5 + index * 30);
    await run('bypass', reason, -200 + index * 30);
  }
  await sweepHeartbeat(now);
  assert.deepEqual(await wakes(), ['bypass']);
  const { items } = await modules['@/lib/agent-runs'].inboxOf('w', 'dev', { projectId: 'p', role: 'developer' });
  assert.equal(items.find(row => row.issueId === 'resolved').reason, 'blocker_resolved');
  await sweepHeartbeat(at(10));
  assert.deepEqual(await wakes(), ['bypass', 'capped']);
});

test('historical null reasons count toward the rolling cap until they expire', async () => {
  const { sweepHeartbeat } = heartbeat();
  for (const id of ['historical', 'mixed']) {
    await issue(id);
    await run(id, null, -1430);
    await run(id, null, -180);
    await run(id, id === 'mixed' ? 'child_done' : null, -120);
  }
  await sweepHeartbeat(now);
  assert.deepEqual(await wakes(), []);
  await sweepHeartbeat(at(10));
  assert.deepEqual(await wakes(), ['historical', 'mixed']);
});

test('a role changed before locking cannot wake a lead waiting on a child', async () => {
  await issue('epic', { type: 'EPIC' });
  await run('epic', 'assigned', -150);
  await issue('child', { parentId: 'epic', assigneeId: 'owner' });
  const prisma = modules['@/lib/prisma'].prisma.$extends({ query: { agentSeat: {
    async findMany({ args, query }) {
      const seats = await query(args);
      await raw.agentSeat.update({ where: { id: 'seat' }, data: { role: 'lead' } });
      return seats;
    },
  } } });
  const worker = load('src/lib/agent-heartbeat.ts', { ...modules, '@/lib/prisma': { prisma } },
    { Date, process: { env: { COLLAB_HEARTBEAT: 'enabled' } } });
  try {
    await worker.sweepHeartbeat(now);
    assert.equal((await raw.agentSeat.findUnique({ where: { id: 'seat' } })).role, 'lead');
    assert.deepEqual(await wakes(), []);
  } finally {
    await raw.agentSeat.update({ where: { id: 'seat' }, data: { role: 'developer' } });
  }
});

test('one insert for a backlog of quiet issues on a seat', async () => {
  await raw.issue.createMany({ data: Array.from({ length: 100 }, (_, i) => ({
    id: 'quiet-' + i, title: 'Quiet', workspaceId: 'w', projectId: 'p', assigneeId: 'dev', createdAt: at(-90), updatedAt: at(-90),
  })) });
  // Count statements at PostgreSQL, independently of which Prisma API performed the insert.
  db.psql(`CREATE TABLE wake_writes (stamp timestamp DEFAULT now());
    CREATE FUNCTION count_writes() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO wake_writes DEFAULT VALUES; RETURN NULL; END $$;
    CREATE TRIGGER count_writes AFTER INSERT ON "AgentWake" FOR EACH STATEMENT EXECUTE FUNCTION count_writes();`);
  const { sweepHeartbeat } = heartbeat();
  await sweepHeartbeat(now);
  await sweepHeartbeat(at(1));
  assert.equal(await raw.agentWake.count(), 100);
  const [writes] = await raw.$queryRaw`SELECT count(*)::int AS total FROM wake_writes`;
  assert.equal(writes.total, 1);
});

function measuredHeartbeat() {
  const inboxes = [];
  const sent = [];
  const globals = { Date, URL, console, process: { env: {
    COLLAB_HEARTBEAT: 'enabled', RESEND_API_KEY: 'fake', NEXT_PUBLIC_APP_URL: 'https://app.example.test',
  } } };
  const prisma = modules['@/lib/prisma'].prisma;
  const runs = load('src/lib/agent-runs.ts', { ...modules, '@/lib/agent-search-related': { relatedNoteCandidates: async () => [] } },
    { ...globals, setTimeout, clearTimeout });
  const deps = { ...modules, 'server-only': {}, '@/lib/agent-runs': runs,
    '@/lib/permissions': load('src/lib/permissions.ts', { './prisma': { prisma } }, { console }),
    '@/lib/github/access': load('src/lib/github/access.ts', { '@/lib/post-access': load('src/lib/post-access.ts') }),
    '@/lib/forge/reader': { readForgeBindings: async () => [] },
    '@/lib/email': { ...load('src/lib/email.ts', { 'server-only': {} }), sendEmail: async mail => {
      sent.push(mail.to);
      return { success: true };
    } },
    '@/lib/product-owners': load('src/lib/product-owners.ts'),
  };
  const summary = {};
  const worker = load('src/lib/agent-heartbeat.ts', { ...deps, '@/lib/agent-heartbeat-summary': summary,
    '@/lib/agent-runs': { ...runs, inboxOf(...args) {
      inboxes.push(args[1]);
      return runs.inboxOf(...args);
    } },
  }, globals);
  const home = load('src/lib/dashboard/needs-you.ts', { ...deps, '@/lib/agent-heartbeat': worker }, globals);
  Object.assign(summary, load('src/lib/agent-heartbeat-summary.ts', { ...deps, '@/lib/dashboard/needs-you': home }, globals));
  return { ...worker, inboxes, sent, runContext: runs.runContext };
}

test('startup and scheduled sweeps each cover both workspaces once', async () => {
  await issue('waiting');
  const stop = await run('waiting', 'assigned', -150);
  await raw.issueActivity.create({ data: { workspaceId: 'w', projectId: 'p', userId: 'dev', itemId: 'waiting',
    action: 'AGENT_RUN_FINISHED', details: JSON.stringify({ runId: stop.id, askedUser: 'owner' }) } });
  for (const [id, minutes] of [['first', -60], ['later', -50]]) {
    await issue(id, { workspaceId: 'x', projectId: 'q', assigneeId: 'dev2', lastProgressAt: at(minutes) });
  }
  const { sweepHeartbeat, inboxes } = measuredHeartbeat();
  for (const tick of [now, at(10)]) {
    await Promise.all([sweepHeartbeat(tick), sweepHeartbeat(tick)]);
    const claims = await raw.appAuditLog.findMany({ where: { action: 'agent.heartbeat', createdAt: tick } });
    assert.deepEqual(claims.map(row => row.workspaceId).sort(), ['w', 'x']);
    assert.deepEqual(await wakes(), tick === now ? ['first'] : ['first', 'later']);
  }
  assert.ok(!inboxes.includes('dev'), 'only rebuild the inbox of a seat with a possible wake');
});

test('busy sweeps preserve wake limits and leave room for concurrent reads', async t => {
  for (const [workspaceId, projectId, userId, seatId] of [['w', 'p', 'dev', 'seat'], ['x', 'q', 'dev2', 'second']]) {
    const issues = Array.from({ length: 67 }, (_, i) => ({
      id: workspaceId + i, title: 'Busy issue', projectId, workspaceId, assigneeId: userId, createdAt: at(-5000), updatedAt: at(-300),
    }));
    await raw.issue.createMany({ data: issues });
    // Both seats have capped issues and person waits. On the second, one issue is exempt and one drops below the cap at +10.
    const history = issues.flatMap(({ id }, i) => [-3000, -2000, id === 'x1' ? -1435 : -600, -300, -150].map(start => ({
      id: id + '-' + start, issueId: id, workspaceId, userId, seatId, runner: 'test', generation: 'g',
      state: 'finished', outcome: 'blocked', startedAt: at(start), endedAt: at(start + 1),
      reason: id === 'x0' || i >= 34 ? 'assigned' : i % 2 ? 'child_done' : null,
    })));
    await raw.agentRun.createMany({ data: history });
    await raw.issueActivity.createMany({ data: history.map(row => ({
      workspaceId, projectId, userId, itemId: row.issueId, createdAt: row.endedAt,
      action: 'AGENT_RUN_FINISHED', details: JSON.stringify({ runId: row.id, askedUser: Number(row.issueId.slice(1)) >= 34 ? 'owner' : undefined }),
    })) });
  }
  const { sweepHeartbeat, inboxes, sent, runContext } = measuredHeartbeat();
  const read = async (other = false) => {
    const start = Date.now();
    const workspace = other ? 'x' : 'w';
    const result = await runContext({ user: { id: other ? 'dev2' : 'dev' }, workspace: { id: workspace } }, workspace + '0');
    assert.equal(result.issue.id, workspace + '0');
    return Date.now() - start;
  };
  for (const tick of [now, at(10)]) {
    const baseline = await read();
    let sweeping = true;
    const during = [];
    await Promise.all([sweepHeartbeat(tick).finally(() => { sweeping = false; }), (async () => {
      do { during.push(await read(during.length % 2 === 1)); } while (sweeping);
    })()]);
    t.diagnostic(`${tick.toISOString()} read ms before ${baseline}, during ${during.join(', ')}`);
    assert.ok(Math.max(...during) < 5000);
    assert.equal(await raw.appAuditLog.count({ where: { action: 'agent.heartbeat', createdAt: tick } }), 2);
    assert.deepEqual(await wakes(), tick === now ? ['x0'] : ['x0', 'x1']);
  }
  assert.deepEqual(sent, ['owner@example.test']);
  assert.ok(!inboxes.includes('dev'), 'no inbox scans for a seat with only caps and person waits');
});

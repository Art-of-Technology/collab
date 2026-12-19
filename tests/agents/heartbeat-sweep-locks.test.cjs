const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { Prisma, PrismaClient } = require('@prisma/client');
const { load } = require('../security/helpers.cjs');
const { seatsDatabase } = require('./seats-db.cjs');

// CLB-1824: a heartbeat sweep must hold a seat row's lock only while it checks that one seat, so a runner's seat sync
// (which takes every one of its seats FOR UPDATE inside a five second transaction) never waits for a whole workspace.
const now = new Date('2026-12-13T10:00:00Z');
const at = minutes => new Date(+now + minutes * 60_000);
// 160 seats in three workspaces, each with one stalled issue. The first seats of each workspace are its runner's.
const sizes = [54, 53, 53];
const RUNNER_SEATS = 5;
const workspaces = sizes.map((count, k) => ({ id: `w${k}`, project: `p${k}`, credential: `collab_rc_test_${k}`,
  seats: Array.from({ length: count }, (_, i) => {
    // Padded, so the ids sort in the order the seats were made.
    const n = String(i).padStart(3, '0');
    return { id: `seat-${k}-${n}`, userId: `s-${k}-${n}`, issue: `i-${k}-${n}` };
  }) }));
const all = workspaces.flatMap(workspace => workspace.seats);
const GATE = workspaces[0].seats.at(-1);

let db, raw, deps, sweepDeps, runners;
before(async () => {
  db = await seatsDatabase();
  raw = db.prisma;
  await raw.user.createMany({ data: [{ id: 'owner', name: 'Owner', email: 'owner@example.test' },
    ...all.map(seat => ({ id: seat.userId, name: seat.userId }))] });
  for (const [k, workspace] of workspaces.entries()) {
    await raw.workspace.create({ data: { id: workspace.id, name: workspace.id, slug: workspace.id, ownerId: 'owner' } });
    await raw.workspaceMember.createMany({ data: workspace.seats.map(seat => ({ workspaceId: workspace.id, userId: seat.userId })) });
    await raw.project.create({ data: { id: workspace.project, workspaceId: workspace.id, name: workspace.project,
      slug: workspace.project, issuePrefix: `P${k}`, agentMode: 'seats' } });
    // The sweep below reads the seats in id order, so the runner's seats come first and GATE last in its workspace.
    for (const [i, seat] of workspace.seats.entries()) {
      await raw.agentSeat.create({ data: { id: seat.id, userId: seat.userId, name: seat.userId, workspaceId: workspace.id,
        projectId: workspace.project, role: 'developer', ownerId: 'owner', byRunner: i < RUNNER_SEATS } });
    }
    await raw.agentRunner.create({ data: { workspaceId: workspace.id, ownerId: 'owner', kind: 'person', name: `runner-${k}`,
      credentialHash: createHash('sha256').update(workspace.credential).digest('hex'), admittedAt: at(-600), state: 'working' } });
  }
  const prisma = raw.$extends(load('src/lib/issue-visibility.ts').issueVisibilityExtension(Prisma.dmmf.datamodel.models));
  deps = { '@/lib/prisma': { prisma }, zod: require('zod'), '@/lib/permissions': {}, '@/lib/agent-tokens': {} };
  const handoffs = load('src/lib/agent-handoffs.ts', { 'node:crypto': require('node:crypto'), 'node:buffer': require('node:buffer'), zod: require('zod'),
    '@/lib/prisma': { prisma }, '@/lib/issue-finder': load('src/lib/issue-finder.ts', { '@/lib/prisma': { prisma } }), '@/lib/oauth-scopes': load('src/lib/oauth-scopes.ts') }, { Date });
  deps['@/lib/agent-seats'] = load('src/lib/agent-seats.ts', { ...deps, '@/lib/agent-handoffs': handoffs, '@/lib/issue-assignee': {} }, { Date });
  deps['@/lib/agent-runs'] = load('src/lib/agent-runs.ts', deps, { Date });
  // The sweep takes the seats in the order PostgreSQL returns them; here that order is fixed, so the tests do not rest on how rows lie on disk.
  sweepDeps = { ...deps, '@/lib/prisma': { prisma: prisma.$extends({ query: { agentSeat: {
    findMany: ({ args, query }) => query({ ...args, orderBy: args.orderBy ?? { id: 'asc' } }),
  } } }) } };
  // Tokens are not under test: every mint answers that it made none, and the sync goes on to the report.
  const tokens = { createAgentToken: async () => ({ error: 'not_in_this_test' }) };
  runners = load('src/lib/agent-runners.ts', { '@/lib/agent-seats': deps['@/lib/agent-seats'], crypto: require('node:crypto'),
    '@/lib/prisma': { prisma }, '@/lib/agent-handoffs': handoffs, '@/lib/agent-tokens': tokens }, { Date });
});
beforeEach(async () => {
  await raw.agentWake.deleteMany();
  await raw.issue.deleteMany();
  await raw.appAuditLog.deleteMany();
  for (const workspace of workspaces) {
    await raw.issue.createMany({ data: workspace.seats.map(seat => ({ id: seat.issue, title: seat.issue, projectId: workspace.project,
      workspaceId: workspace.id, assigneeId: seat.userId, createdAt: at(-300), updatedAt: at(-300) })) });
  }
  db.psql('DROP TRIGGER IF EXISTS wake_hook ON "AgentWake"; DROP FUNCTION IF EXISTS wake_hook();');
});
after(() => db?.stop());

const heartbeat = () => load('src/lib/agent-heartbeat.ts', sweepDeps, { Date, process: { env: { COLLAB_HEARTBEAT: 'enabled' } } });
/** A body run by PostgreSQL before each wake row is written. */
const onWake = body => db.psql(`CREATE FUNCTION wake_hook() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} RETURN NEW; END $$;
  CREATE TRIGGER wake_hook BEFORE INSERT ON "AgentWake" FOR EACH ROW EXECUTE FUNCTION wake_hook();`);
/** A runner's seat sync that reports a room figure for each of its seats; resolves to its time in milliseconds. */
async function sync(workspace) {
  const started = Date.now();
  await runners.fetchSeats(workspace.credential, [], {
    rooms: workspace.seats.slice(0, RUNNER_SEATS).map(seat => ({ seat: seat.id, room: 50, program: 'claude' })) });
  return Date.now() - started;
}
const settle = promise => promise.then(value => ({ value }), error => ({ error }));
const openWakes = async () => (await raw.agentWake.findMany({ where: { reason: 'stalled', runId: null }, orderBy: { issueId: 'asc' } }))
  .map(row => row.issueId);
const issues = ids => ids.map(seat => seat.issue).sort();

test('a seat sync that reports rooms finishes while a sweep is mid-way through its seats', async () => {
  // The sweep stops at the last seat of the runner's workspace, after it has checked the runner's seats.
  onWake(`IF NEW."userId" = '${GATE.userId}' THEN PERFORM pg_advisory_xact_lock_shared(1824); END IF;`);
  const holder = new PrismaClient({ datasources: { db: { url: db.url } } });
  let release, holding;
  const locked = new Promise(resolve => { holding = resolve; });
  const gate = holder.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1824)`;
    holding();
    await new Promise(resolve => { release = resolve; });
  }, { timeout: 60_000 });
  try {
    // A gate that fails to start rejects here instead of leaving the test waiting.
    await Promise.race([locked, gate]);
    let open = true;
    const sweep = heartbeat().sweepHeartbeat(now).finally(() => { open = false; });
    const swept = settle(sweep);
    let waiting = false;
    for (let attempt = 0; attempt < 500 && !waiting; attempt++) {
      waiting = (await raw.$queryRaw`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND wait_event = 'advisory'`).length > 0;
      if (!waiting) await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(waiting, 'the sweep reached the held seat');
    // A sync blocked by the sweep would wait until the gate opens; open it after eight seconds in any case.
    const timer = setTimeout(() => release(), 8_000);
    const result = await settle(sync(workspaces[0]));
    const stillOpen = open;
    clearTimeout(timer);
    release();
    const done = await swept;
    assert.equal(result.error, undefined, `the sync failed: ${result.error?.code ?? ''} ${result.error?.message?.split('\n').at(-1) ?? ''}`);
    assert.ok(stillOpen, 'the sync returned while the sweep was still open');
    assert.equal(done.error, undefined);
    assert.deepEqual(await openWakes(), issues(all));
  } finally {
    release?.();
    await gate.catch(() => {});
    await holder.$disconnect();
  }
});

test('every seat sync finishes in under 1 second while a sweep runs over 160 seats in three workspaces', async () => {
  // Each seat's check takes a little time, so a sweep of 160 seats takes several seconds.
  onWake('PERFORM pg_sleep(0.04);');
  let open = true;
  const sweep = settle(heartbeat().sweepHeartbeat(now).finally(() => { open = false; }));
  const times = [];
  await Promise.all(workspaces.map(async workspace => {
    while (open) {
      times.push(await sync(workspace));
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }));
  assert.equal((await sweep).error, undefined);
  assert.ok(times.length >= 30, `syncs were sent throughout the sweep (${times.length})`);
  assert.ok(Math.max(...times) < 1_000, `slowest sync ${Math.max(...times)} ms of ${times.length}`);
  // A seat a sync held at that moment is skipped, as busy work is, and checked at the next interval.
  const runnerSeats = new Set(workspaces.flatMap(workspace => workspace.seats.slice(0, RUNNER_SEATS)));
  const woken = new Set(await openWakes());
  assert.deepEqual(issues(all.filter(seat => !woken.has(seat.issue) && !runnerSeats.has(seat))), []);
  await heartbeat().sweepHeartbeat(at(10));
  assert.deepEqual(await openWakes(), issues(all));
});

test("one seat's failing check leaves the other seats' wakes in place and that seat is checked again at the next interval", async () => {
  const failing = workspaces[1].seats[20];
  onWake(`IF NEW."userId" = '${failing.userId}' THEN RAISE EXCEPTION 'check failed'; END IF;`);
  const result = await settle(heartbeat().sweepHeartbeat(now));
  // The module runs in its own realm, so its AggregateError is told by name.
  assert.equal(result.error?.name, 'AggregateError', 'the sweep reports the error');
  assert.match(String(result.error.errors[0]?.message), /check failed/);
  assert.deepEqual(await openWakes(), issues(all.filter(seat => seat !== failing)));
  db.psql('DROP TRIGGER wake_hook ON "AgentWake";');
  await heartbeat().sweepHeartbeat(at(5));
  assert.deepEqual(await openWakes(), issues(all.filter(seat => seat !== failing)), 'this interval was already claimed');
  await heartbeat().sweepHeartbeat(at(10));
  assert.deepEqual(await openWakes(), issues(all));
});

test('two sweeps of one interval make one wake per stalled issue', async () => {
  onWake('PERFORM pg_sleep(0.005);');
  const results = await Promise.all([settle(heartbeat().sweepHeartbeat(now)), settle(heartbeat().sweepHeartbeat(at(1)))]);
  assert.deepEqual(results.map(result => result.error), [undefined, undefined]);
  assert.deepEqual(await openWakes(), issues(all));
  assert.equal(await raw.agentWake.count(), all.length);
});

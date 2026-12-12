const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('../security/helpers.cjs');
const { seatsDatabase } = require('./seats-db.cjs');

// The owner and the assigner may assign issues in w; the member may not; the stranger is in another workspace;
// seatAccount is a seat's own account, made an admin of w so only being a seat refuses it.
const owner = 'cowner00001', assigner = 'cassigner01', member = 'cmember0001', stranger = 'cstranger01', seatAccount = 'cseatuser01';
const dev = 'cseatdev001', otherProject = 'cseatother1', retired = 'cseatretir1', wide = 'cseatwide01', strangerSeat = 'cseatx00001';
// A body with every section the standard Task template requires.
const body = '## What\nTidy the stale branches.\n\n## Why\nThey hide real work.\n\n## Done when\nNo branch older than 30 days is left.';

let db;
after(() => db?.stop());

test('routines: save, list, change and switch off, with the template check', async t => {
  db = await seatsDatabase(async prisma => {
    await prisma.user.createMany({ data: [owner, assigner, member, stranger, seatAccount, dev, otherProject, retired, wide, strangerSeat].map(id => ({ id, name: id })) });
    await prisma.workspace.create({ data: { id: 'w', name: 'w', slug: 'w-slug', ownerId: owner } });
    await prisma.workspace.create({ data: { id: 'x', name: 'x', slug: 'x', ownerId: stranger } });
    await prisma.workspaceMember.createMany({ data: [
      { workspaceId: 'w', userId: assigner, role: 'ADMIN' }, { workspaceId: 'w', userId: member }, { workspaceId: 'w', userId: seatAccount, role: 'ADMIN' }] });
    await prisma.rolePermission.create({ data: { workspaceId: 'w', role: 'ADMIN', permission: 'ASSIGN_TASK' } });
    await prisma.project.createMany({ data: [
      { id: 'p', workspaceId: 'w', name: 'P', slug: 'p', issuePrefix: 'P' },
      { id: 'q', workspaceId: 'w', name: 'Q', slug: 'q', issuePrefix: 'Q' },
      { id: 'xp', workspaceId: 'x', name: 'XP', slug: 'p', issuePrefix: 'XP' }] });
  });
  const { prisma } = db;
  await prisma.project.updateMany({ where: { workspaceId: 'w' }, data: { agentMode: 'seats' } });
  await prisma.agentSeat.createMany({ data: [
    { id: 'seat-dev', workspaceId: 'w', projectId: 'p', role: 'developer', userId: dev, name: 'Dev' },
    { id: 'seat-self', workspaceId: 'w', projectId: 'p', role: 'developer', userId: seatAccount, name: 'Self' },
    { id: 'seat-q', workspaceId: 'w', projectId: 'q', role: 'developer', userId: otherProject, name: 'Q dev' },
    { id: 'seat-retired', workspaceId: 'w', projectId: 'p', role: 'developer', userId: retired, name: 'Gone', retiredAt: new Date() },
    { id: 'seat-wide', workspaceId: 'w', projectId: null, role: 'reviewer', userId: wide, name: 'Wide' },
    { id: 'seat-x', workspaceId: 'x', projectId: 'xp', role: 'developer', userId: strangerSeat, name: 'X dev' }] });

  // The routines library gets a client whose transactions can be held between the seat check and the routine's write:
  // a test that sets `between` runs it there, while the transaction holds what it locked.
  let between = null;
  const hold = async () => { const step = between; between = null; if (step) await step(); };
  const gatedTx = tx => new Proxy(tx, { get: (target, key) => {
    const value = target[key];
    if (key !== 'agentRoutine') return typeof value === 'function' ? value.bind(target) : value;
    return new Proxy(value, { get: (model, op) => ['create', 'update'].includes(op) ? async args => { await hold(); return model[op](args); }
      : typeof model[op] === 'function' ? model[op].bind(model) : model[op] });
  } });
  const gated = new Proxy(prisma, { get: (target, key) => key === '$transaction' ? (work, options) => target.$transaction(tx => work(gatedTx(tx)), options)
    : typeof target[key] === 'function' ? target[key].bind(target) : target[key] });

  let user = owner;
  const plain = value => JSON.parse(JSON.stringify(value));
  const templates = load('src/lib/issue-templates.ts', { '@/lib/comment-html': load('src/lib/comment-html.ts', { 'isomorphic-dompurify': { default: require('isomorphic-dompurify') }, marked: require('marked') }) });
  const deps = { zod: require('zod'), 'next/server': { NextResponse: Response }, '@/lib/prisma': { prisma: gated }, '@/lib/event-bus': { emitIssueCreated: async () => {} },
    '@/lib/request-session': { getServerSession: async () => user ? { user: { id: user } } : null }, '@/lib/auth-options': { authOptions: {} },
    '@/lib/permissions': load('src/lib/permissions.ts', { './prisma': { prisma } }),
    '@/lib/slug-resolvers': load('src/lib/slug-resolvers.ts', { '@/lib/prisma': { prisma }, '@/lib/url-utils': load('src/lib/url-utils.ts') }),
    '@/lib/issue-finder': load('src/lib/issue-finder.ts', { '@/lib/prisma': { prisma } }),
    '@/lib/issue-templates': templates,
    '@/lib/issue-template-store': load('src/lib/issue-template-store.ts', { '@/lib/prisma': { prisma }, '@/lib/issue-templates': templates }) };
  const routines = deps['@/lib/agent-routines'] = load('src/lib/agent-routines.ts', deps, { Date, URL, process: { env: { NEXTAUTH_URL: 'https://collab.test' } } });
  const list = load('src/app/api/workspaces/[workspaceId]/projects/[projectSlug]/routines/route.ts', deps);
  const one = load('src/app/api/workspaces/[workspaceId]/projects/[projectSlug]/routines/[routineId]/route.ts', deps);

  /** Calls a route as the signed-in person `as`, from Collab's own page unless `headers` say otherwise: the status and the body. */
  const fromCollab = { origin: 'https://collab.test', 'content-type': 'application/json' };
  const call = async (as, handler, method, input, params, headers = fromCollab) => {
    user = as;
    const request = new Request('https://collab.test/api', { method, headers, ...(input !== undefined && { body: JSON.stringify(input) }) });
    const reply = await handler(request, { params: Promise.resolve({ workspaceId: 'w-slug', projectSlug: 'p', ...params }) });
    return [reply.status, await reply.json()];
  };
  const save = (as, input, params) => call(as, list.POST, 'POST', input, params);
  const read = (as, params) => call(as, list.GET, 'GET', undefined, params);
  const change = (as, routineId, input) => call(as, one.PATCH, 'PATCH', input, { routineId });
  const remove = (as, routineId) => call(as, one.DELETE, 'DELETE', undefined, { routineId });
  const stored = () => prisma.agentRoutine.findMany({ orderBy: { createdAt: 'asc' } });
  const routine = { seatId: 'seat-dev', title: 'Tidy branches', body, everyMinutes: 1440 };
  const fields = ['id', 'seatId', 'title', 'body', 'everyMinutes', 'dailyCap', 'spendCapUSD', 'nextDueAt', 'enabled', 'pausedReason'];

  await t.test('a routine whose body lacks the sections the issue template requires is refused when saved', async () => {
    const [status, reply] = await save(owner, { ...routine, body: '## What\nTidy the stale branches.\n\n## Why\n\n## Notes\nnone' });
    assert.equal(status, 422);
    assert.equal(reply.error, 'template_required');
    assert.deepEqual(reply.missingSections, ['Why', 'Done when']);
    assert.deepEqual(await stored(), []);
    // The workspace's own Task template is the one that counts.
    await prisma.issueTemplate.create({ data: { workspaceId: 'w', issueType: 'TASK', version: 2, requiredFields: [],
      sections: [{ title: 'Goal', required: true, guidance: 'g' }, { title: 'Checks', required: true, guidance: 'c' }] } });
    const [again, refused] = await save(owner, routine);
    assert.deepEqual([again, refused.error, refused.missingSections], [422, 'template_required', ['Goal', 'Checks']]);
    const [saved] = await save(owner, { ...routine, body: '## Goal\nNo stale branches.\n\n## Checks\nNone older than 30 days.' });
    assert.equal(saved, 201);
    // A change of the body is checked the same way, and changes nothing when refused.
    const [first] = await stored();
    const [changed, why] = await change(owner, first.id, { body: '## Goal\nOnly a goal.' });
    assert.deepEqual([changed, why.error, why.missingSections], [422, 'template_required', ['Checks']]);
    assert.equal((await stored())[0].body, first.body);
    await prisma.issueTemplate.deleteMany({});
    await prisma.agentRoutine.deleteMany({});
  });

  await t.test('only a person who may assign issues in the project saves a routine, and only for a seat of that project', async () => {
    // A member without the assign permission, a seat's own account, someone outside the workspace, nobody signed in.
    assert.equal((await save(member, routine))[0], 403);
    assert.equal((await save(seatAccount, routine))[0], 403);
    assert.equal((await save(stranger, routine))[0], 404);
    assert.equal((await save(null, routine))[0], 401);
    // A retired seat, another project's seat, a workspace-wide seat, another workspace's seat, a seat that does not exist.
    for (const seatId of ['seat-retired', 'seat-q', 'seat-wide', 'seat-x', 'seat-none']) {
      const [status, reply] = await save(owner, { ...routine, seatId });
      assert.deepEqual([status, reply.error], [422, 'seat_unavailable'], seatId);
    }
    assert.deepEqual(await stored(), []);

    // A person who may assign saves it: enabled, the daily cap 3 when left out, due one interval from now.
    const before = Date.now();
    const [status, reply] = await save(assigner, routine);
    assert.equal(status, 201);
    assert.deepEqual(Object.keys(reply.routine).sort(), [...fields].sort());
    assert.deepEqual(plain({ ...reply.routine, id: undefined, nextDueAt: undefined }),
      { seatId: 'seat-dev', title: 'Tidy branches', body, everyMinutes: 1440, dailyCap: 3, spendCapUSD: null, enabled: true, pausedReason: null });
    const due = Date.parse(reply.routine.nextDueAt);
    assert.ok(due >= before + 1440 * 60_000 && due <= Date.now() + 1440 * 60_000);
    const [row] = await stored();
    assert.deepEqual([row.workspaceId, row.projectId, row.createdById], ['w', 'p', assigner]);

    // Nobody else changes or deletes it, and a project's routine is not reached through another project.
    for (const [as, code] of [[member, 403], [seatAccount, 403], [stranger, 404], [null, 401]]) {
      assert.equal((await change(as, row.id, { enabled: false }))[0], code);
      assert.equal((await remove(as, row.id))[0], code);
    }
    user = owner;
    assert.equal((await one.PATCH(new Request('https://collab.test/api', { method: 'PATCH', headers: fromCollab, body: '{"enabled":false}' }),
      { params: Promise.resolve({ workspaceId: 'w-slug', projectSlug: 'q', routineId: row.id }) })).status, 404);
    // Nor is it moved to a seat outside the project.
    assert.deepEqual((await change(owner, row.id, { seatId: 'seat-q' }))[1].error, 'seat_unavailable');
    assert.deepEqual(plain(await stored()), plain([row]));
  });

  await t.test("a routine is saved, changed and deleted only from Collab's own page", async () => {
    const [row] = await stored();
    // A page elsewhere can send the person's session with a form or plain text, but not this origin with JSON.
    for (const headers of [{}, { 'content-type': 'application/json' }, { origin: 'https://elsewhere.test', 'content-type': 'application/json' },
      { origin: 'null', 'content-type': 'application/json' }, { origin: 'https://collab.test' }, { origin: 'https://collab.test', 'content-type': 'text/plain' },
      { origin: 'https://collab.test', 'content-type': 'application/x-www-form-urlencoded' }]) {
      const label = JSON.stringify(headers);
      assert.deepEqual((await call(owner, list.POST, 'POST', routine, {}, headers)).map((part, index) => index ? part.error : part), [403, 'same_origin'], label);
      assert.deepEqual((await call(owner, one.PATCH, 'PATCH', { enabled: false }, { routineId: row.id }, headers)).map((part, index) => index ? part.error : part),
        [403, 'same_origin'], label);
    }
    // A delete carries no body: only its origin counts.
    for (const headers of [{}, { origin: 'https://elsewhere.test' }]) {
      assert.deepEqual((await call(owner, one.DELETE, 'DELETE', undefined, { routineId: row.id }, headers)).map((part, index) => index ? part.error : part),
        [403, 'same_origin'], JSON.stringify(headers));
    }
    assert.deepEqual(plain(await stored()), plain([row]));
    // Reading stays open to the page and to a link alike.
    assert.equal((await call(member, list.GET, 'GET', undefined, {}, {}))[0], 200);
    assert.equal((await call(owner, list.POST, 'POST', routine, {}, { origin: 'https://collab.test', 'content-type': 'application/json; charset=utf-8' }))[0], 201);
    await prisma.agentRoutine.deleteMany({ where: { id: { not: row.id } } });
  });

  await t.test('the interval has a minimum, and a malformed body is refused', async () => {
    assert.equal(routines.ROUTINE_MIN_MINUTES, 60);
    for (const input of [{ ...routine, everyMinutes: 59 }, { ...routine, everyMinutes: 60.5 }, { ...routine, dailyCap: 0 }, { ...routine, spendCapUSD: -1 },
      { ...routine, title: '  ' }, { ...routine, enabled: false }, { ...routine, nextDueAt: new Date().toISOString() }, { title: 'x' }]) {
      assert.equal((await save(owner, input))[0], 400, JSON.stringify(input));
    }
    assert.equal((await stored()).length, 1);
    const [status, reply] = await save(owner, { ...routine, everyMinutes: 60, dailyCap: 5, spendCapUSD: 2.5 });
    assert.equal(status, 201);
    assert.deepEqual([reply.routine.everyMinutes, reply.routine.dailyCap, reply.routine.spendCapUSD], [60, 5, 2.5]);
    assert.equal((await change(owner, reply.routine.id, { everyMinutes: 30 }))[0], 400);
  });

  await t.test("a project's members list its routines; a person who may assign changes, switches off and on, and deletes one", async () => {
    const [first, second] = await stored();
    const [status, reply] = await read(member);
    assert.equal(status, 200);
    assert.deepEqual(reply.routines.map(entry => entry.id), [first.id, second.id]);
    assert.deepEqual(Object.keys(reply.routines[0]).sort(), [...fields].sort());
    assert.equal((await read(stranger))[0], 404);
    assert.equal((await read(null))[0], 401);
    assert.deepEqual((await read(owner, { projectSlug: 'q' }))[1], { routines: [] });

    // A changed interval is due one new interval from now.
    const before = Date.now();
    const [changed, now] = await change(owner, first.id, { title: 'Prune branches', everyMinutes: 120, dailyCap: 2, spendCapUSD: 1.25 });
    assert.equal(changed, 200);
    assert.deepEqual([now.routine.title, now.routine.everyMinutes, now.routine.dailyCap, now.routine.spendCapUSD], ['Prune branches', 120, 2, 1.25]);
    assert.ok(Date.parse(now.routine.nextDueAt) >= before + 120 * 60_000);
    assert.equal((await change(owner, first.id, { spendCapUSD: null }))[1].routine.spendCapUSD, null);

    // Switched off, then, after something paused it with a reason, on again: switching on clears the reason.
    assert.equal((await change(owner, first.id, { enabled: false }))[1].routine.enabled, false);
    await prisma.agentRoutine.update({ where: { id: first.id }, data: { pausedReason: 'Spend cap reached' } });
    const [, on] = await change(assigner, first.id, { enabled: true });
    assert.deepEqual([on.routine.enabled, on.routine.pausedReason], [true, null]);

    // A routine whose seat was retired is not switched on again until it names a seat of the project.
    await prisma.agentRoutine.update({ where: { id: first.id }, data: { enabled: false } });
    await prisma.agentSeat.update({ where: { id: 'seat-dev' }, data: { retiredAt: new Date() } });
    assert.equal((await change(owner, first.id, { enabled: true }))[1].error, 'seat_unavailable');
    // A routine that is off names no seat outside the project either.
    for (const seatId of ['seat-q', 'seat-x', 'seat-retired']) assert.equal((await change(owner, first.id, { seatId }))[1].error, 'seat_unavailable', seatId);
    assert.equal((await stored()).find(row => row.id === first.id).seatId, 'seat-dev');
    assert.equal((await change(owner, first.id, { enabled: true, seatId: 'seat-self' }))[1].routine.seatId, 'seat-self');

    assert.equal((await change(owner, 'nope', { enabled: false }))[0], 404);
    assert.deepEqual(await remove(owner, first.id), [200, { id: first.id }]);
    assert.equal((await remove(owner, first.id))[0], 404);
    assert.deepEqual((await stored()).map(row => row.id), [second.id]);
  });

  await t.test('routine details follow the edit policy while read-only access keeps the list', async t => {
    const [row] = await stored();
    const summary = [{ id: row.id, title: row.title, body: null }];
    const readSummary = async as => {
      const [status, reply] = await read(as);
      assert.equal(status, 200);
      assert.deepEqual(reply.routines.map(({ id, title, body }) => ({ id, title, body })), summary, as);
    };
    t.after(() => prisma.project.update({ where: { id: 'p' }, data: { isArchived: false, agentMode: 'seats' } }));

    for (const as of [owner, assigner]) {
      const [status, reply] = await read(as);
      assert.equal(status, 200);
      assert.equal(reply.routines[0].body, row.body);
    }

    await t.test('a read-only member receives the routine summary', () => readSummary(member));
    await t.test('a seat account receives the routine summary', () => readSummary(seatAccount));

    for (const [label, project] of [
      ['archived', { isArchived: true, agentMode: 'seats' }],
      ['handoffs mode', { isArchived: false, agentMode: 'handoffs' }],
    ]) {
      await t.test(`a person can stop a routine in ${label} and other mutations are refused`, async t => {
        await prisma.project.update({ where: { id: 'p' }, data: { isArchived: false, agentMode: 'seats' } });
        const [created, disposable] = await save(owner, { ...routine, seatId: 'seat-self' });
        assert.equal(created, 201);
        t.after(() => prisma.agentRoutine.deleteMany({ where: { id: disposable.routine.id } }));
        await prisma.project.update({ where: { id: 'p' }, data: project });
        const [status, reply] = await read(owner);
        assert.equal(status, 200);
        assert.equal(reply.routines.find(entry => entry.id === row.id).body, null);
        assert.equal((await save(owner, routine))[0], 403);
        assert.equal((await change(owner, disposable.routine.id, { enabled: false, title: 'New title' }))[0], 403);
        assert.equal((await change(member, disposable.routine.id, { enabled: false }))[0], 403);
        const [disabled, stopped] = await change(owner, disposable.routine.id, { enabled: false });
        assert.equal(disabled, 200);
        assert.deepEqual([stopped.routine.enabled, stopped.routine.body], [false, null]);
        assert.equal((await change(owner, disposable.routine.id, { enabled: true }))[0], 403);
        const [removed, refusal] = await remove(owner, disposable.routine.id);
        assert.deepEqual([removed, refusal.error], [403, 'forbidden']);
        const saved = await prisma.agentRoutine.findUnique({ where: { id: disposable.routine.id } });
        assert.equal(saved.enabled, false);
      });
    }
  });

  await t.test('a retirement and a save are decided one after the other, and a save that fails leaves nothing', async () => {
    await prisma.agentSeat.update({ where: { id: 'seat-dev' }, data: { retiredAt: null } });
    // The routines the earlier steps left stay as they are; this step looks only at the ones it saves.
    const kept = (await stored()).map(row => row.id);
    const mine = async () => (await stored()).filter(row => !kept.includes(row.id));
    // Resolves when a statement of another transaction waits for a row lock: the order is then decided by the database.
    const lockWaiter = async () => {
      for (let tries = 0; tries < 200; tries++) {
        const [{ waiting }] = await prisma.$queryRaw`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE "wait_event_type" = 'Lock'`;
        if (waiting) return true;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      return false;
    };
    const settled = async promise => { let done = false; promise.finally(() => { done = true; }).catch(() => {}); await new Promise(resolve => setTimeout(resolve, 50)); return done; };
    /** A retirement of the seat that is under way, holding the seat's row until `end` commits it or rolls it back. */
    const retiring = seatId => {
      let started, end;
      const ready = new Promise(resolve => { started = resolve; });
      const finished = new Promise(resolve => { end = resolve; });
      const done = prisma.$transaction(async tx => {
        await tx.agentSeat.update({ where: { id: seatId }, data: { retiredAt: new Date() } });
        started();
        if (await finished === 'rollback') throw new Error('rolled back');
      }, { timeout: 20_000 }).catch(error => error.message);
      return { ready, done, commit: () => end('commit'), rollback: () => end('rollback') };
    };

    // A retirement under way: a save waits for it, and is refused once it commits.
    let retirement = retiring('seat-dev');
    await retirement.ready;
    let saving = save(owner, routine);
    assert.equal(await lockWaiter(), true, 'the save waits for the retirement');
    assert.equal(await settled(saving), false);
    retirement.commit();
    await retirement.done;
    assert.deepEqual((await saving).map((part, index) => index ? part.error : part), [422, 'seat_unavailable']);
    assert.deepEqual(await mine(), []);
    // One that rolls back leaves the seat as it was, and the save that waited for it goes through.
    await prisma.agentSeat.update({ where: { id: 'seat-dev' }, data: { retiredAt: null } });
    retirement = retiring('seat-dev');
    await retirement.ready;
    saving = save(owner, routine);
    assert.equal(await lockWaiter(), true);
    retirement.rollback();
    assert.equal(await retirement.done, 'rolled back');
    const [created, { routine: saved }] = await saving;
    assert.equal(created, 201);

    // A save under way, past its seat check: a retirement waits for it to be written. A change that switches a routine
    // on is held the same way.
    await prisma.agentRoutine.update({ where: { id: saved.id }, data: { enabled: false } });
    for (const [write, status] of [[() => save(owner, routine), 201], [() => change(owner, saved.id, { enabled: true }), 200]]) {
      let release, reached;
      const checked = new Promise(resolve => { reached = resolve; });
      between = () => { reached(); return new Promise(resolve => { release = resolve; }); };
      const writing = write();
      await checked;
      // A Prisma query runs only once it is awaited or chained: `then` sends it now.
      const retire = prisma.agentSeat.update({ where: { id: 'seat-dev' }, data: { retiredAt: new Date() } }).then(row => row);
      assert.equal(await lockWaiter(), true, 'the retirement waits for the save');
      assert.equal(await settled(retire), false);
      release();
      assert.equal((await writing)[0], status);
      assert.ok((await retire).retiredAt);
      await prisma.agentSeat.update({ where: { id: 'seat-dev' }, data: { retiredAt: null } });
    }

    // A save whose write fails after the seat check leaves no routine and no lock: the transaction is rolled back.
    const before = plain(await mine());
    between = async () => { throw new Error('write failed'); };
    await assert.rejects(save(owner, routine), /write failed/);
    between = async () => { throw new Error('write failed'); };
    await assert.rejects(change(owner, saved.id, { title: 'Never saved', seatId: 'seat-self' }), /write failed/);
    assert.deepEqual(plain(await mine()), before);
    const retired = await prisma.agentSeat.update({ where: { id: 'seat-dev' }, data: { retiredAt: new Date() } });
    assert.ok(retired.retiredAt);
    await prisma.agentSeat.update({ where: { id: 'seat-dev' }, data: { retiredAt: null } });

    await prisma.agentRoutine.deleteMany({ where: { id: { notIn: kept } } });
  });

  await t.test('two changes of one routine are decided one after the other, and a delete waits for a change or a change for it', async () => {
    const kept = (await stored()).map(row => row.id);
    const lockWaiter = async () => {
      for (let tries = 0; tries < 200; tries++) {
        const [{ waiting }] = await prisma.$queryRaw`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE "wait_event_type" = 'Lock'`;
        if (waiting) return true;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      return false;
    };
    const holdNext = () => {
      let release, reached;
      const checked = new Promise(resolve => { reached = resolve; });
      between = () => { reached(); return new Promise(resolve => { release = resolve; }); };
      return { checked, release: () => release() };
    };
    const outcome = reply => reply.map((part, index) => index ? part.error : part);
    const [, { routine: saved }] = await save(owner, routine);
    await prisma.agentRoutine.update({ where: { id: saved.id }, data: { enabled: false } });

    // A change switching the routine on is past its check of the seat it read. A change moving it to another seat
    // waits for it, and then checks the seat it names: that seat was retired meanwhile, so the move is refused, and
    // the routine stays on with a seat that is not retired.
    let held = holdNext();
    const enabling = change(owner, saved.id, { enabled: true });
    await held.checked;
    const moving = change(owner, saved.id, { seatId: 'seat-self' });
    assert.equal(await lockWaiter(), true, 'a change waits for the other change of the same routine');
    await prisma.agentSeat.update({ where: { id: 'seat-self' }, data: { retiredAt: new Date() } });
    held.release();
    assert.equal((await enabling)[0], 200);
    assert.deepEqual(outcome(await moving), [422, 'seat_unavailable']);
    const row = await prisma.agentRoutine.findUnique({ where: { id: saved.id }, include: { seat: true } });
    assert.deepEqual([row.enabled, row.seatId, row.seat.retiredAt], [true, 'seat-dev', null]);
    await prisma.agentSeat.update({ where: { id: 'seat-self' }, data: { retiredAt: null } });

    // A delete while a change is under way waits for it, then deletes the changed routine.
    held = holdNext();
    const renaming = change(owner, saved.id, { title: 'Renamed' });
    await held.checked;
    const removing = remove(owner, saved.id);
    assert.equal(await lockWaiter(), true, 'the delete waits for the change');
    held.release();
    assert.equal((await renaming)[1].routine.title, 'Renamed');
    assert.deepEqual(await removing, [200, { id: saved.id }]);

    // A change while a delete is under way waits for it, then finds no routine: a 404 rather than a failure.
    const [, { routine: other }] = await save(owner, routine);
    let end;
    const deleting = prisma.$transaction(async tx => {
      await tx.agentRoutine.delete({ where: { id: other.id } });
      await new Promise(resolve => { end = resolve; });
    }, { timeout: 20_000 });
    while (!end) await new Promise(resolve => setTimeout(resolve, 10));
    const late = change(owner, other.id, { title: 'Too late' });
    assert.equal(await lockWaiter(), true, 'the change waits for the delete');
    end();
    await deleting;
    assert.deepEqual(outcome(await late), [404, 'not_found']);
    assert.deepEqual((await stored()).map(entry => entry.id), kept);
  });

  await t.test('the library lists the routines of a set of projects', async () => {
    const [left] = await stored();
    await prisma.agentSeat.update({ where: { id: 'seat-dev' }, data: { retiredAt: null } });
    const [, q] = await save(owner, { ...routine, seatId: 'seat-q' }, { projectSlug: 'q' });
    const listed = await routines.listRoutines(prisma, ['p', 'q']);
    assert.deepEqual(plain(listed.map(entry => [entry.id, entry.projectId])), [[left.id, 'p'], [q.routine.id, 'q']]);
    assert.deepEqual(plain(await routines.listRoutines(prisma, ['q'])).map(entry => entry.id), [q.routine.id]);
    assert.deepEqual(plain(await routines.listRoutines(prisma, [])), []);
  });
});

let firing;
after(() => firing?.stop());

test('a due routine files its issue once, and the daily cap stops it', async t => {
  const { Prisma } = require('@prisma/client');
  const A = 'cprojecta001', person = 'cperson0001';
  const scopes = ['issues:read', 'issues:write', 'user:read'];
  const ago = minutes => new Date(Date.now() - minutes * 60_000);
  firing = await seatsDatabase(async prisma => {
    await prisma.user.createMany({ data: [owner, person].map(id => ({ id, name: id, email: `${id}@example.test` })) });
    await prisma.workspace.create({ data: { id: 'w', name: 'w', slug: 'w', ownerId: owner } });
    await prisma.workspaceMember.create({ data: { workspaceId: 'w', userId: person } });
    await prisma.project.create({ data: { id: A, workspaceId: 'w', name: A, slug: A, issuePrefix: 'AA' } });
    await prisma.projectStatus.createMany({ data: ['to_do', 'in_progress', 'done'].map((name, order) => ({ id: `${A}-${name}`, projectId: A, name, displayName: name,
      order, isDefault: !order, isFinal: name === 'done' })) });
    for (const [id, slug] of [['agent-app', 'collab-agent'], ['person-app', 'collab-cli']]) {
      await prisma.app.create({ data: { id, name: slug, slug, publisherId: 'system', status: 'PUBLISHED', visibility: 'PRIVATE', isSystemApp: true,
        scopes: { create: scopes.map(scope => ({ scope })) } } });
    }
  });
  // The application's client, so Trash is hidden here as it is in production.
  const raw = firing.prisma;
  const prisma = raw.$extends(load('src/lib/issue-visibility.ts').issueVisibilityExtension(Prisma.dmmf.datamodel.models));

  const crypto = { encryptToken: async value => Buffer.from(value), decryptToken: async data => Buffer.from(data).toString(), getEncryptionKey: () => {} };
  const zod = require('zod');
  const response = { NextResponse: Response };
  const globals = { console, URL, Date, Buffer, process: { env: { NEXTAUTH_URL: 'https://collab.test' } } };
  const finder = load('src/lib/issue-finder.ts', { '@/lib/prisma': { prisma } });
  const handoffs = load('src/lib/agent-handoffs.ts', { 'node:crypto': require('node:crypto'), 'node:buffer': require('node:buffer'), zod,
    '@/lib/prisma': { prisma }, '@/lib/issue-finder': finder, '@/lib/oauth-scopes': load('src/lib/oauth-scopes.ts') }, { Date });
  const tokens = load('src/lib/agent-tokens.ts', { crypto: require('node:crypto'), '@/lib/prisma': { prisma }, '@/lib/apps/crypto': crypto }, { Buffer, Date });
  const assignee = load('src/lib/issue-assignee.ts', { './agent-handoffs': handoffs });
  const seats = load('src/lib/agent-seats.ts', { '@/lib/prisma': { prisma }, '@/lib/agent-handoffs': handoffs, '@/lib/agent-tokens': tokens, '@/lib/issue-assignee': assignee }, { Date });
  const runners = load('src/lib/agent-runners.ts', { crypto: require('node:crypto'), '@/lib/prisma': { prisma }, '@/lib/agent-handoffs': handoffs, '@/lib/agent-tokens': tokens,
    '@/lib/agent-seats': seats }, { Date });
  const middleware = load('src/lib/apps/auth-middleware.ts', { crypto: require('node:crypto'), 'next/server': response,
    '@/lib/apps/crypto': crypto, '@/lib/oauth-scopes': load('src/lib/oauth-scopes.ts'), '@/lib/post-access': load('src/lib/post-access.ts'),
    '@/lib/auth-error-diagnostics': load('src/lib/auth-error-diagnostics.ts'), '@/lib/prisma': { prisma } }, globals);
  const permissions = load('src/lib/permissions.ts', { './prisma': { prisma } });
  const created = [];
  const deps = { zod, '@/lib/event-bus': { emitIssueCreated: async (issue, context) => { created.push([issue.id, context.workspaceSlug, context.source]); } }, 'next/server': response, '@/lib/prisma': { prisma, issueTrashPrisma: raw }, '@/lib/issue-finder': finder, '@/lib/issue-assignee': assignee,
    '@/lib/agent-seats': seats, '@/lib/agent-tokens': tokens, '@/lib/agent-handoffs': handoffs, '@/lib/apps/auth-middleware': middleware, '@/lib/permissions': permissions,
    '@/lib/agent-handoff-http': load('src/lib/agent-handoff-http.ts', { zod, 'next/server': response, './agent-handoffs': handoffs }, globals),
    '@/lib/request-session': { getServerSession: async () => null }, '@/lib/auth-options': { authOptions: {} },
    '@/lib/slug-resolvers': load('src/lib/slug-resolvers.ts', { '@/lib/prisma': { prisma }, '@/lib/url-utils': load('src/lib/url-utils.ts') }) };
  const routines = deps['@/lib/agent-routines'] = load('src/lib/agent-routines.ts', deps, globals);
  deps['@/lib/agent-runs'] = load('src/lib/agent-runs.ts', deps, { Date });
  const inboxRoute = load('src/app/api/apps/auth/seats/me/inbox/route.ts', deps, globals);
  const page = load('src/lib/agents-page.ts', { '@/lib/prisma': { prisma }, '@/lib/post-access': load('src/lib/post-access.ts'), '@/lib/issue-finder': finder,
    '@/lib/agent-runs': deps['@/lib/agent-runs'], '@/lib/agent-runners': runners, '@/lib/agent-seats': seats, '@/lib/permissions': permissions }, { Date });

  const made = await seats.createSeat({ workspaceId: 'w', actorId: owner, projectId: A, role: 'developer', ownerId: person, name: 'dev', expiresInDays: 30 });
  const seat = { ...made.seat, token: made.token.token };
  /** The seat reads its own inbox, as `GET seats/me/inbox` and the `seat_inbox` tool do. */
  const read = async () => {
    const reply = await inboxRoute.GET(new Request('https://collab.test/api', { headers: { Authorization: `Bearer ${seat.token}` } }), { params: Promise.resolve({}) });
    return { status: reply.status, body: await reply.json() };
  };
  const filed = () => raw.issue.findMany({ where: { projectId: A }, orderBy: { createdAt: 'asc' } });
  const routine = await raw.agentRoutine.create({ data: { workspaceId: 'w', projectId: A, seatId: seat.id, title: 'Tidy branches', body,
    everyMinutes: 60, dailyCap: 2, nextDueAt: ago(1), createdById: owner } });

  await t.test('ten inbox reads at the same moment on a due routine create exactly one issue, assigned to its seat, with an AGENT_ROUTINE_CREATED activity', async () => {
    const replies = await Promise.all(Array.from({ length: 10 }, read));
    assert.deepEqual(replies.map(reply => reply.status), Array(10).fill(200));
    const issues = await filed();
    assert.equal(issues.length, 1);
    const [issue] = issues;
    assert.deepEqual([issue.type, issue.title, issue.description, issue.assigneeId, issue.reporterId, issue.statusId, issue.agentRequestRole],
      ['TASK', 'Tidy branches', body, seat.userId, owner, `${A}-to_do`, null]);
    assert.equal(issue.issueKey, 'AA-1');
    const activities = await raw.issueActivity.findMany({ where: { action: 'AGENT_ROUTINE_CREATED' } });
    assert.equal(activities.length, 1);
    assert.equal(activities[0].itemId, issue.id);
    assert.equal(JSON.parse(activities[0].details).routineId, routine.id);
    // Announced once, as every new issue is: that is what makes it searchable.
    assert.deepEqual(created, [[issue.id, 'w', 'agent-routine']]);
    // The read that filed it, and every read that waited for it, lists the new issue.
    for (const reply of replies) assert.deepEqual(reply.body.items.map(item => [item.issueKey, item.reason]), [['AA-1', 'assigned']]);
    // The routine is due one interval after it was, and the next read files nothing.
    const after = await raw.agentRoutine.findUniqueOrThrow({ where: { id: routine.id } });
    assert.equal(after.nextDueAt.getTime(), routine.nextDueAt.getTime() + 60 * 60_000);
    await read();
    assert.equal((await filed()).length, 1);
  });

  await t.test('after dailyCap issues in one UTC day no more are created', async () => {
    const due = () => raw.agentRoutine.update({ where: { id: routine.id }, data: { nextDueAt: ago(1) } });
    await due();
    await read();
    assert.equal((await filed()).length, 2);
    // The cap of 2 is reached: the routine is due again later, but files nothing more today.
    await due();
    await read();
    assert.equal((await filed()).length, 2);
    assert.ok((await raw.agentRoutine.findUniqueOrThrow({ where: { id: routine.id } })).nextDueAt > new Date(), 'the routine still moves on');
    // An issue it filed on an earlier UTC day does not count today.
    const [first] = await raw.issueActivity.findMany({ where: { action: 'AGENT_ROUTINE_CREATED' }, orderBy: { createdAt: 'asc' } });
    await raw.issueActivity.update({ where: { id: first.id }, data: { createdAt: ago(25 * 60) } });
    await due();
    await read();
    assert.equal((await filed()).length, 3);
  });

  await t.test('a routine due several times while nobody read files one issue; one switched off or of a retired seat files none', async () => {
    await raw.issueActivity.updateMany({ where: { action: 'AGENT_ROUTINE_CREATED' }, data: { createdAt: ago(25 * 60) } });
    const missed = ago(3 * 60 + 1);
    await raw.agentRoutine.update({ where: { id: routine.id }, data: { nextDueAt: missed } });
    await read();
    assert.equal((await filed()).length, 4);
    const next = (await raw.agentRoutine.findUniqueOrThrow({ where: { id: routine.id } })).nextDueAt;
    assert.ok(next > new Date(), 'due again only in the future');
    assert.equal((next.getTime() - missed.getTime()) % (60 * 60_000), 0, 'at the same minute of the hour as before');

    await raw.agentRoutine.update({ where: { id: routine.id }, data: { nextDueAt: ago(1), enabled: false } });
    await read();
    assert.equal((await filed()).length, 4);
    await raw.agentRoutine.update({ where: { id: routine.id }, data: { enabled: true } });
    await raw.agentSeat.update({ where: { id: seat.id }, data: { retiredAt: new Date() } });
    await routines.fireDueRoutines({ user: { id: seat.userId }, workspace: { id: 'w', name: 'w', slug: 'w' } });
    assert.equal((await filed()).length, 4);
  });

  await t.test("a routine that fails to file does not stop the seat's other due routines", async () => {
    await raw.agentSeat.update({ where: { id: seat.id }, data: { retiredAt: null } });
    await raw.issueActivity.updateMany({ where: { action: 'AGENT_ROUTINE_CREATED' }, data: { createdAt: ago(25 * 60) } });
    await raw.agentRoutine.update({ where: { id: routine.id }, data: { nextDueAt: ago(1), enabled: true } });
    // Due first, and its issue cannot be written: the database refuses it, as an unexpected failure would.
    const broken = await raw.agentRoutine.create({ data: { workspaceId: 'w', projectId: A, seatId: seat.id, title: 'Refused', body,
      everyMinutes: 60, dailyCap: 2, nextDueAt: ago(2), createdById: owner } });
    await raw.$executeRawUnsafe(`CREATE FUNCTION refuse_issue() RETURNS trigger AS $$ BEGIN
      IF NEW.title = 'Refused' THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await raw.$executeRawUnsafe('CREATE TRIGGER refuse_issue BEFORE INSERT ON "Issue" FOR EACH ROW EXECUTE FUNCTION refuse_issue()');
    const before = (await filed()).length;
    const errors = console.error;
    console.error = () => {};
    try {
      const reply = await read();
      assert.equal(reply.status, 200);
      const issues = await filed();
      assert.deepEqual(issues.slice(before).map(issue => issue.title), ['Tidy branches'], 'the other routine still files its issue');
      // The refused one files nothing and stays due, so a later read tries it again.
      assert.equal((await raw.agentRoutine.findUniqueOrThrow({ where: { id: broken.id } })).nextDueAt.getTime() < Date.now(), true);
    } finally {
      console.error = errors;
      await raw.$executeRawUnsafe('DROP TRIGGER refuse_issue ON "Issue"');
      await raw.$executeRawUnsafe('DROP FUNCTION refuse_issue()');
      await raw.agentRoutine.delete({ where: { id: broken.id } });
    }
  });

  await t.test("a person's view of the Agents page creates nothing", async () => {
    // A due routine of a seat that is not retired, under its cap: the seat's own read would file it.
    await raw.agentSeat.update({ where: { id: seat.id }, data: { retiredAt: null } });
    await raw.issueActivity.updateMany({ where: { action: 'AGENT_ROUTINE_CREATED' }, data: { createdAt: ago(25 * 60) } });
    const due = ago(1);
    await raw.agentRoutine.update({ where: { id: routine.id }, data: { nextDueAt: due, enabled: true } });
    const before = (await filed()).length;
    const activities = () => raw.issueActivity.count({ where: { action: 'AGENT_ROUTINE_CREATED' } });
    const marked = await activities();

    // The owner's view of the Agents page reads every seat's inbox, this one's too, and files nothing.
    const view = await page.readSeats(owner, 'w');
    assert.ok(view, 'the owner sees the Agents page');
    assert.ok(view.seats.some(entry => entry.id === seat.id), "the page shows the routine's seat");
    assert.equal((await filed()).length, before);
    assert.equal((await raw.agentRoutine.findUniqueOrThrow({ where: { id: routine.id } })).nextDueAt.getTime(), due.getTime(), 'the routine is still due');
    assert.equal(await activities(), marked);

    // Only the seat's own read is the clock: at the same moment, it files the routine's issue.
    const reply = await read();
    assert.equal(reply.status, 200);
    const issues = await filed();
    assert.equal(issues.length, before + 1, "the seat's own read files the routine that the page left due");
    assert.equal(issues.at(-1).assigneeId, seat.userId);
    assert.equal(await activities(), marked + 1);
  });

  /** A finished run of the seat on an issue, with this usage record or none. */
  const run = (issueId, estimatedUSD) => raw.agentRun.create({ data: { workspaceId: 'w', issueId, seatId: seat.id, userId: seat.userId, runner: 'runner',
    generation: 'g', state: 'finished', outcome: 'done', endedAt: new Date(),
    // Only estimatedUSD counts, as on Project Burn: the other amounts are far above any cap here.
    ...(estimatedUSD !== undefined && { usage: { day: new Date().toISOString().slice(0, 10), chargedUSD: 100, reservedUSD: 100, estimatedUSD, unknownUSD: 100,
      restarts: 0, starts: 1, totalStarts: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } }) } });
  const capped = async (title, spendCapUSD = 5) => {
    await raw.agentRoutine.updateMany({ where: { seatId: seat.id }, data: { enabled: false } });
    const made = await raw.agentRoutine.create({ data: { workspaceId: 'w', projectId: A, seatId: seat.id, title, body,
      everyMinutes: 60, dailyCap: 24, spendCapUSD, nextDueAt: ago(1), createdById: owner } });
    return {
      due: () => raw.agentRoutine.update({ where: { id: made.id }, data: { nextDueAt: ago(1) } }),
      issues: () => raw.issue.findMany({ where: { projectId: A, title }, orderBy: { createdAt: 'asc' } }),
      state: () => raw.agentRoutine.findUniqueOrThrow({ where: { id: made.id }, select: { enabled: true, pausedReason: true } }),
    };
  };

  await t.test("when the day's recorded spend of the routine's issues passes spendCapUSD the routine is switched off with a pausedReason", async () => {
    const routine = await capped('Capped');
    await read();
    const [first] = await routine.issues();
    assert.ok(first, 'nothing is spent yet: the routine files');
    await run(first.id, 3);
    await routine.due();
    await read();
    const [, second] = await routine.issues();
    assert.ok(second, '$3 of a $5 cap: the routine files again');
    // $5 is the cap, not above it: the routine still files.
    await run(second.id, 2);
    await routine.due();
    await read();
    const third = (await routine.issues())[2];
    assert.ok(third, 'exactly the cap: the routine files again');
    assert.deepEqual(await routine.state(), { enabled: true, pausedReason: null });

    // $5.50 is above the cap: the routine is switched off, says why, and files nothing.
    await run(third.id, 0.5);
    await routine.due();
    await read();
    assert.equal((await routine.issues()).length, 3);
    assert.deepEqual(await routine.state(), { enabled: false,
      pausedReason: 'Spend cap reached: the issues this routine filed today cost $5.50, above its cap of $5.00.' });
    // It stays off: the next read files nothing either.
    await routine.due();
    await read();
    assert.equal((await routine.issues()).length, 3);
  });

  await t.test('a run with no usage record counts as zero and switches nothing off', async () => {
    const routine = await capped('Unbilled');
    await read();
    const [first] = await routine.issues();
    assert.ok(first);
    await run(first.id);
    await run(first.id);
    await routine.due();
    await read();
    const issues = await routine.issues();
    assert.equal(issues.length, 2, 'runs with no usage record cost nothing: the routine files');
    assert.deepEqual(await routine.state(), { enabled: true, pausedReason: null });
    // The cap is in force for this routine: a run with a record above it does switch it off.
    await run(issues[1].id, 6);
    await routine.due();
    await read();
    assert.equal((await routine.issues()).length, 2);
    assert.equal((await routine.state()).enabled, false);
  });

  /** The routine files once, its issue's runs cost `estimates`, and the routine is due again and read. */
  const spendAgainst = async (title, spendCapUSD, estimates) => {
    const routine = await capped(title, spendCapUSD);
    await read();
    const [first] = await routine.issues();
    assert.ok(first, 'nothing is spent yet: the routine files');
    for (const estimatedUSD of estimates) await run(first.id, estimatedUSD);
    await routine.due();
    await read();
    return routine;
  };

  await t.test('a spend above the cap by less than a cent switches the routine off, and the reason shows the difference', async () => {
    const routine = await spendAgainst('Over by a fraction', 5, [5.004]);
    assert.equal((await routine.issues()).length, 1);
    assert.deepEqual(await routine.state(), { enabled: false,
      pausedReason: 'Spend cap reached: the issues this routine filed today cost $5.004, above its cap of $5.000.' });
  });

  await t.test('a cap below a whole cent is not rounded up to it', async () => {
    const routine = await spendAgainst('Cap of a fraction', 4.996, [5]);
    assert.equal((await routine.issues()).length, 1);
    assert.deepEqual(await routine.state(), { enabled: false,
      pausedReason: 'Spend cap reached: the issues this routine filed today cost $5.000, above its cap of $4.996.' });
  });

  await t.test('a spend above the cap by less than a billionth switches the routine off, and the reason shows the difference', async () => {
    const routine = await spendAgainst('Over by a sliver', 5, [5.0000000004]);
    assert.equal((await routine.issues()).length, 1);
    assert.deepEqual(await routine.state(), { enabled: false,
      pausedReason: 'Spend cap reached: the issues this routine filed today cost $5.0000000004, above its cap of $5.0000000000.' });
  });

  await t.test('a cap with more places than a billionth keeps all of them', async () => {
    // The column holds any number of places: this cap is stored as written, below $5 by less than a billionth.
    const routine = await spendAgainst('Cap of a sliver', '4.9999999996', [5]);
    assert.equal((await routine.issues()).length, 1);
    assert.deepEqual(await routine.state(), { enabled: false,
      pausedReason: 'Spend cap reached: the issues this routine filed today cost $5.0000000000, above its cap of $4.9999999996.' });
  });

  await t.test('amounts that add up to exactly the cap are not above it', async () => {
    // 0.1 + 0.2 is 0.30000000000000004 in floating point: the sum must not pass a $0.30 cap.
    const routine = await spendAgainst('Exactly the cap', 0.3, [0.1, 0.2]);
    assert.equal((await routine.issues()).length, 2);
    assert.deepEqual(await routine.state(), { enabled: true, pausedReason: null });
  });
});

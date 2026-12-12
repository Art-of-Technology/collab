const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('../security/helpers.cjs');
const { seatsDatabase } = require('./seats-db.cjs');

// The seat rules and the write they decide, in one transaction (CLB-957): what a person changes in the same instant
// either lands first and is seen by the check, or waits for the write. Token-facing routes accept only cuid-shaped ids.
const owner = 'cowner00001', person = 'cperson0001';
const A = 'cprojecta001', B = 'cprojectb001';
const scopes = ['issues:read', 'issues:write', 'projects:read', 'projects:write', 'workspace:read', 'workspace:write', 'user:read', 'context:write'];

let db;
after(() => db?.stop());

test('seat write windows', async t => {
  db = await seatsDatabase(async prisma => {
    await prisma.user.createMany({ data: [owner, person].map(id => ({ id, name: id })) });
    await prisma.workspace.create({ data: { id: 'w', name: 'w', slug: 'w', ownerId: owner } });
    await prisma.workspaceMember.create({ data: { workspaceId: 'w', userId: person } });
    for (const id of [A, B]) {
      await prisma.project.create({ data: { id, workspaceId: 'w', name: id, slug: id, issuePrefix: id === A ? 'AA' : 'BB' } });
      await prisma.projectStatus.createMany({ data: [
        { projectId: id, name: 'to_do', displayName: 'To Do', order: 0, isDefault: true },
        { projectId: id, name: 'done', displayName: 'Done', order: 1, isFinal: true },
      ] });
    }
    for (const [id, slug] of [['agent-app', 'collab-agent'], ['person-app', 'collab-cli']]) {
      await prisma.app.create({ data: { id, name: slug, slug, publisherId: 'system', status: 'PUBLISHED', visibility: 'PRIVATE', isSystemApp: true,
        scopes: { create: scopes.map(scope => ({ scope })) } } });
    }
  });
  const { prisma } = db;

  const crypto = { encryptToken: async value => Buffer.from(value), decryptToken: async data => Buffer.from(data).toString(), getEncryptionKey: () => {} };
  const zod = require('zod');
  const finder = load('src/lib/issue-finder.ts', { '@/lib/prisma': { prisma } });
  const handoffs = load('src/lib/agent-handoffs.ts', { 'node:crypto': require('node:crypto'), 'node:buffer': require('node:buffer'), zod,
    '@/lib/prisma': { prisma }, '@/lib/issue-finder': finder, '@/lib/oauth-scopes': load('src/lib/oauth-scopes.ts') }, { Date });
  const tokens = load('src/lib/agent-tokens.ts', { crypto: require('node:crypto'), '@/lib/prisma': { prisma }, '@/lib/apps/crypto': crypto }, { Buffer, Date });
  const assignee = load('src/lib/issue-assignee.ts', { './agent-handoffs': handoffs });
  const seats = load('src/lib/agent-seats.ts', { '@/lib/prisma': { prisma }, '@/lib/agent-handoffs': handoffs, '@/lib/agent-tokens': tokens, '@/lib/issue-assignee': assignee }, { Date });
  const globals = { console, URL, Date, Buffer };
  const middleware = load('src/lib/apps/auth-middleware.ts', { crypto: require('node:crypto'), 'next/server': { NextResponse: Response },
    '@/lib/apps/crypto': crypto, '@/lib/oauth-scopes': load('src/lib/oauth-scopes.ts'), '@/lib/post-access': load('src/lib/post-access.ts'),
    '@/lib/auth-error-diagnostics': load('src/lib/auth-error-diagnostics.ts'), '@/lib/prisma': { prisma } }, globals);
  // The issue routes call the Forge write guard after their first seat check and before their transaction: a test that
  // sets `between` runs it there, in the gap a request had between its check and its write.
  let between = null;
  const forgeGuard = { assertLegacyProjectWriteAllowed: async () => {}, assertLegacyIssueDeleteAllowed: async () => {}, ForgeProjectWriteError: class extends Error {},
    assertLegacyIssueWriteAllowed: async () => { const step = between; between = null; if (step) await step(); } };
  const deps = {
    zod, '@prisma/client': require('@prisma/client'), 'next/server': { NextResponse: Response },
    '@/lib/prisma': { prisma, issueTrashPrisma: prisma }, '@/lib/issue-finder': finder, '@/lib/issue-assignee': assignee, '@/lib/agent-seats': seats,
    '@/lib/agent-handoffs': handoffs,
    '@/lib/permissions': { Permission: {}, canActOnOwnContent: () => true, checkUserPermission: async () => ({ hasPermission: true }),
      checkUserPermissions: async () => ({ undefined: { hasPermission: true } }) },
    '@/utils/html-normalizer': { normalizeDescriptionHTML: value => value },
    '@/lib/forge/legacy-write-guard': forgeGuard,
    '@/lib/apps/auth-middleware': middleware,
    '@/lib/event-bus': { emitIssueCreated: async () => {}, emitIssueUpdated: async () => {}, emitIssueDeleted: async () => {} },
    '@/lib/redis': { publishEvent: async () => {} },
    // An attachment is stored by the Context file code, tested on its own: here its transaction runs the route's lock and is recorded.
    '@/lib/issue-attachments': { attachToIssue: async (userId, issue, input, lock) => {
      await prisma.$transaction(async tx => attached.push((await lock(tx)).id));
      return { file: { id: 'file' }, markdown: '' };
    } },
    '@/lib/agent-context-folders': { agentContextFailure: error => ({ status: 500, body: { error: String(error) } }) },
    '@/lib/rate-limit': { withRateLimit: handler => handler, mediaUploadRateLimit: {} },
  };
  const attached = [];
  const route = path => load(`src/app/api/apps/auth/${path}/route.ts`, deps, globals);
  const issues = route('issues'), item = route('issues/[issueIdOrKey]'), assign = route('issues/[issueIdOrKey]/assign');
  const comments = route('issues/[issueIdOrKey]/comments'), relations = route('issues/[issueIdOrKey]/relations'),
    relation = route('issues/[issueIdOrKey]/relations/[relationId]'), restore = route('issues/[issueIdOrKey]/restore'),
    workLogs = route('issues/[issueIdOrKey]/work-logs'), workLog = route('issues/[issueIdOrKey]/work-logs/[workLogId]'),
    attachments = route('issues/[issueIdOrKey]/attachments');

  const send = async (handler, token, method, { body, params = {}, query = '' } = {}) => {
    const response = await handler(new Request(`https://collab.test/api${query}`, { method, headers: { Authorization: `Bearer ${token}` },
      ...(body && { body: JSON.stringify(body) }) }), { params: Promise.resolve(params) });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const seat = async (name, projectId, role) => {
    const made = await seats.createSeat({ workspaceId: 'w', actorId: owner, projectId, role, ownerId: person, name, expiresInDays: 30 });
    return { ...made.seat, token: made.token.token };
  };
  let count = 0;
  const issue = async (projectId, data = {}) => prisma.issue.create({ data: { workspaceId: 'w', projectId, title: `Issue ${++count}`, issueKey: `FIX-${count}`, ...data } });
  const personToken = 'collab_person_token';
  await prisma.appToken.create({ data: { appId: 'person-app', workspaceId: 'w', userId: person, installationId: null,
    accessToken: Buffer.from(personToken).toString('base64'), scopes } });

  /** A transaction the test holds open after `work`, until the returned `release` is called; `done` settles when it has ended. */
  const hold = async work => {
    let release, ready;
    const held = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { ready = resolve; });
    const done = prisma.$transaction(async tx => { await work(tx); ready(); await held; }, { timeout: 20000 });
    await Promise.race([started, done]);
    return { release, done };
  };
  /** True once another session waits for a row lock in a statement that matches `pattern`. */
  const waits = async (pattern, ms = 3000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const rows = await prisma.$queryRaw`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE ${pattern} AND pid <> pg_backend_pid()`;
      if (rows.length) return true;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    return false;
  };

  await t.test('project note edit filter follows committed sharing decisions', async () => {
    const { projectNoteEditWhere } = load('src/lib/secrets/access.ts', deps, globals);
    const note = await prisma.note.create({ data: {
      title: 'Plan', content: '', scope: 'PROJECT', projectId: A, workspaceId: 'w', authorId: owner, isRestricted: true,
    } });
    const share = await prisma.noteShare.create({ data: {
      noteId: note.id, userId: person, sharedBy: owner, permission: 'EDIT',
    } });
    const editable = tx => tx.note.count({ where: { id: note.id, AND: [projectNoteEditWhere(person)] } });
    await prisma.$transaction(async tx => {
      assert.equal(await editable(tx), 1);
      await prisma.noteShare.update({ where: { id: share.id }, data: { permission: 'READ' } });
      const changed = await tx.note.updateMany({
        where: { id: note.id, AND: [projectNoteEditWhere(person)] },
        data: { content: 'edited' },
      });
      assert.equal(changed.count, 0);
      assert.equal((await tx.note.findUniqueOrThrow({ where: { id: note.id } })).content, '');
    });
  });

  const devA = await seat('dev-a', A, 'developer');

  await t.test("a seat's edit waits for a person's move of the issue to another project and is then refused", async () => {
    // The move lands between the seat's first check and its write: the write reads the issue again, in project B, and is refused.
    const landed = await issue(A);
    between = () => prisma.issue.update({ where: { id: landed.id }, data: { projectId: B } });
    const edit = await send(item.PATCH, devA.token, 'PATCH', { params: { issueIdOrKey: landed.id }, body: { title: 'seat edit' } });
    assert.equal(edit.status, 403, JSON.stringify(edit.body));
    assert.equal(edit.body.error, 'wrong_project');
    assert.deepEqual(await prisma.issue.findUniqueOrThrow({ where: { id: landed.id }, select: { title: true, projectId: true } }), { title: landed.title, projectId: B });

    // The move is still under way when the seat writes: the write waits for it, and then does not land on the moved issue.
    const moving = await issue(A);
    const move = await hold(tx => tx.issue.update({ where: { id: moving.id }, data: { projectId: B } }));
    let pending;
    try {
      pending = send(item.PATCH, devA.token, 'PATCH', { params: { issueIdOrKey: moving.id }, body: { title: 'seat edit' } });
      assert.ok(await waits('%Issue%'), "the seat's edit waits for the person's move");
    } finally {
      move.release();
      await move.done;
    }
    const late = await pending;
    assert.equal(late.status, 409, JSON.stringify(late.body));
    assert.equal(late.body.error, 'issue_conflict');
    assert.deepEqual(await prisma.issue.findUniqueOrThrow({ where: { id: moving.id }, select: { title: true, projectId: true } }), { title: moving.title, projectId: B });
    // Asked again, the edit is refused for the project the issue is in now.
    const again = await send(item.PATCH, devA.token, 'PATCH', { params: { issueIdOrKey: moving.id }, body: { title: 'seat edit' } });
    assert.equal(again.status, 403);
    assert.equal(again.body.error, 'wrong_project');
  });

  /** A seat's write sent while a person's move of `target` to project B is under way: it must wait for the move. */
  const duringMove = async (target, request) => {
    const move = await hold(tx => tx.issue.update({ where: { id: target.id }, data: { projectId: B } }));
    let pending;
    try {
      pending = request();
      assert.ok(await waits('%Issue%'), "the seat's write waits for the person's move");
    } finally {
      move.release();
      await move.done;
    }
    return pending;
  };

  await t.test("a seat's comment waits for a person's move of the issue to another project and is then refused", async () => {
    const target = await issue(A);
    const late = await duringMove(target, () => send(comments.POST, devA.token, 'POST', { params: { issueIdOrKey: target.id }, body: { content: 'seat comment' } }));
    assert.equal(late.status, 403, JSON.stringify(late.body));
    assert.equal(late.body.error, 'wrong_project');
    assert.equal(await prisma.issueComment.count({ where: { issueId: target.id } }), 0);
    // Nothing else changes in what is allowed: a request the seat filed in another project still takes its comment.
    const filed = await issue(B, { reporterId: devA.userId, agentRequestRole: 'review' });
    const reply = await send(comments.POST, devA.token, 'POST', { params: { issueIdOrKey: filed.id }, body: { content: 'on my request' } });
    assert.equal(reply.status, 201, JSON.stringify(reply.body));
  });

  await t.test('the same for a relation, a restore, a work log and an attachment', async st => {
    const other = await issue(A);
    const spent = async target => (await prisma.issue.findUniqueOrThrow({ where: { id: target.id } })).timeSpentMinutes;
    const ways = {
      'relation add': {
        request: target => send(relations.POST, devA.token, 'POST', { params: { issueIdOrKey: target.id }, body: { targetIssueId: other.id, relationType: 'RELATES_TO' } }),
        unchanged: async target => assert.equal(await prisma.issueRelation.count({ where: { OR: [{ sourceIssueId: target.id }, { targetIssueId: target.id }] } }), 0),
      },
      'relation delete': {
        setup: target => prisma.issueRelation.create({ data: { sourceIssueId: target.id, targetIssueId: other.id, relationType: 'RELATES_TO', createdBy: owner } }),
        request: (target, made) => send(relation.DELETE, devA.token, 'DELETE', { params: { issueIdOrKey: target.id, relationId: made.id } }),
        unchanged: async (target, made) => assert.ok(await prisma.issueRelation.findUnique({ where: { id: made.id } })),
      },
      restore: {
        data: { deletedAt: new Date(), deletedById: person },
        request: target => send(restore.POST, devA.token, 'POST', { params: { issueIdOrKey: target.id }, query: `?projectId=${A}` }),
        // A restore runs in a serializable transaction, so the move it waited for is a conflict to reload, as for a delete.
        refused: [409, 'issue_conflict'],
        unchanged: async target => assert.notEqual((await prisma.issue.findUniqueOrThrow({ where: { id: target.id } })).deletedAt, null),
      },
      'work log add': {
        request: target => send(workLogs.POST, devA.token, 'POST', { params: { issueIdOrKey: target.id }, body: { timeSpent: 15 } }),
        unchanged: async target => {
          assert.equal(await prisma.workLog.count({ where: { issueId: target.id } }), 0);
          assert.equal(await spent(target), 0);
        },
      },
      'work log change': {
        data: { timeSpentMinutes: 30 },
        setup: target => prisma.workLog.create({ data: { issueId: target.id, userId: devA.userId, workspaceId: 'w', timeSpent: 30 } }),
        request: (target, made) => send(workLog.PATCH, devA.token, 'PATCH', { params: { issueIdOrKey: target.id, workLogId: made.id }, body: { timeSpent: 45 } }),
        unchanged: async (target, made) => {
          assert.equal((await prisma.workLog.findUniqueOrThrow({ where: { id: made.id } })).timeSpent, 30);
          assert.equal(await spent(target), 30);
        },
      },
      'work log delete': {
        data: { timeSpentMinutes: 30 },
        setup: target => prisma.workLog.create({ data: { issueId: target.id, userId: devA.userId, workspaceId: 'w', timeSpent: 30 } }),
        request: (target, made) => send(workLog.DELETE, devA.token, 'DELETE', { params: { issueIdOrKey: target.id, workLogId: made.id } }),
        unchanged: async (target, made) => {
          assert.ok(await prisma.workLog.findUnique({ where: { id: made.id } }));
          assert.equal(await spent(target), 30);
        },
      },
      attachment: {
        request: target => send(attachments.POST, devA.token, 'POST', { params: { issueIdOrKey: target.id }, body: { name: 'note.txt', contentBase64: 'aGk=' } }),
        unchanged: async target => assert.ok(!attached.includes(target.id)),
      },
    };
    for (const [way, { data, setup, request, refused = [403, 'wrong_project'], unchanged }] of Object.entries(ways)) await st.test(way, async () => {
      const target = await issue(A, data);
      const made = await setup?.(target);
      const late = await duringMove(target, () => request(target, made));
      assert.equal(late.status, refused[0], `${way}: ${JSON.stringify(late.body)}`);
      assert.equal(late.body.error, refused[1], way);
      await unchanged(target, made);
    });
  });

  await t.test('retiring a seat waits for an assignment to it, and the issue ends unassigned', async () => {
    const ways = {
      // Each way of giving an issue to a seat, held after its seat check by a lock the test holds on the next row it writes.
      assign: async worker => {
        const target = await issue(A);
        return { lock: tx => tx.$queryRaw`SELECT "id" FROM "Issue" WHERE "id" = ${target.id} FOR UPDATE`, pattern: '%Issue%',
          request: () => send(assign.POST, personToken, 'POST', { params: { issueIdOrKey: target.id }, body: { assigneeId: worker.userId } }), id: () => target.id };
      },
      update: async worker => {
        const target = await issue(A);
        return { lock: tx => tx.$queryRaw`SELECT "id" FROM "Issue" WHERE "id" = ${target.id} FOR UPDATE`, pattern: '%Issue%',
          request: () => send(item.PATCH, personToken, 'PATCH', { params: { issueIdOrKey: target.id }, body: { assigneeId: worker.userId } }), id: () => target.id };
      },
      create: async worker => {
        let made = null;
        return { lock: tx => tx.$queryRaw`SELECT "id" FROM "Project" WHERE "id" = ${A} FOR UPDATE`, pattern: '%Project%',
          request: async () => { const response = await send(issues.POST, personToken, 'POST', { body: { projectId: A, title: 'for a seat', assigneeId: worker.userId } }); made = response.body?.id; return response; },
          id: () => made };
      },
    };
    for (const [way, setup] of Object.entries(ways)) {
      const worker = await seat(`dev-retire-${way}`, A, 'developer');
      const { lock, pattern, request, id } = await setup(worker);
      const holder = await hold(lock);
      let assigning, retiring;
      try {
        assigning = request();
        assert.ok(await waits(pattern), `${way}: the assignment is under way`);
        retiring = seats.retireSeat({ workspaceId: 'w', actorId: owner, seatId: worker.id });
        retiring.catch(() => {});
        assert.ok(await waits('%AgentSeat%FOR UPDATE%'), `${way}: retiring the seat waits for the assignment to it`);
      } finally {
        holder.release();
        await holder.done;
      }
      const assigned = await assigning;
      assert.ok([200, 201].includes(assigned.status), `${way}: ${JSON.stringify(assigned.body)}`);
      const retired = await retiring;
      const row = await prisma.issue.findUniqueOrThrow({ where: { id: id() } });
      assert.deepEqual(retired.unassigned, [row.issueKey], way);
      assert.equal(row.assigneeId, null, way);
      assert.equal(await prisma.issueAssignee.count({ where: { issueId: row.id, userId: worker.userId } }), 0, way);
      const [entry] = await prisma.issueActivity.findMany({ where: { itemId: row.id, action: 'UNASSIGNED', fieldName: 'assignee', oldValue: worker.userId } });
      assert.equal(JSON.parse(entry.details).reason, 'seat_retired', way);
    }
  });

  await t.test('retiring a seat waits for a web assignment to it, and the issue ends unassigned', async () => {
    // The paths a person's browser and the assistant take (CLB-965), signed in as the person.
    const web = { ...deps, '@/lib/agent-label-triggers': load('src/lib/agent-label-triggers.ts', { 'node:crypto': require('node:crypto') }),
      '@/lib/request-session': { getServerSession: async () => ({ user: { id: person } }) }, '@/lib/auth-options': {},
      '@/lib/session': { getCurrentUser: async () => ({ id: person }) },
      '@/lib/board-item-activity-service': { trackCreation: async () => {} }, '@/utils/mentions': { extractMentionUserIds: () => [] },
      '@/lib/notification-service': { NotificationService: { notifyUsers: async () => {} }, NotificationType: {} }, '@/utils/issueRelations': {} };
    web['@/lib/issue-mutation'] = load('src/lib/issue-mutation.ts', web);
    const webIssues = load('src/app/api/issues/route.ts', web, globals), assistant = load('src/app/api/ai/action/route.ts', web, globals);
    const post = (handler, body) => handler(new Request('https://collab.test/api', { method: 'POST', body: JSON.stringify(body) }));
    const created = async (title, response) => {
      const made = await prisma.issue.findFirst({ where: { title } });
      return { status: response.status, body: made ? { id: made.id } : await response.json().catch(() => null), made };
    };
    const ways = {
      'web create': async worker => {
        const title = `web for ${worker.name}`;
        let made = null;
        return { lock: tx => tx.$queryRaw`SELECT "id" FROM "Project" WHERE "id" = ${A} FOR UPDATE`, pattern: '%Project%',
          request: async () => { const result = await created(title, await post(webIssues.POST, { title, workspaceId: 'w', projectId: A, assigneeId: worker.userId })); made = result.made?.id; return result; },
          id: () => made };
      },
      'web update': async worker => {
        const target = await issue(A);
        return { lock: tx => tx.$queryRaw`SELECT "id" FROM "Issue" WHERE "id" = ${target.id} FOR UPDATE`, pattern: '%Issue%',
          request: async () => { const result = await web['@/lib/issue-mutation'].updateIssue(person, target.id, { assigneeId: worker.userId }, 'w');
            return { status: result.status ?? 200, body: result }; },
          id: () => target.id };
      },
      'assistant create': async worker => {
        const title = `assistant for ${worker.name}`;
        let made = null;
        return { lock: tx => tx.$queryRaw`SELECT "id" FROM "Project" WHERE "id" = ${A} FOR UPDATE`, pattern: '%Project%',
          request: async () => { const result = await created(title, await post(assistant.POST, { action: { type: 'create_issue', params: { title, projectId: A, assigneeId: worker.userId } },
            context: { workspace: { id: 'w' } } })); made = result.made?.id; return result; },
          id: () => made };
      },
    };
    for (const [way, setup] of Object.entries(ways)) {
      const worker = await seat(`dev-retire-${way.replace(' ', '-')}`, A, 'developer');
      const { lock, pattern, request, id } = await setup(worker);
      const holder = await hold(lock);
      let assigning, retiring;
      try {
        assigning = request();
        assert.ok(await waits(pattern), `${way}: the assignment is under way`);
        retiring = seats.retireSeat({ workspaceId: 'w', actorId: owner, seatId: worker.id });
        retiring.catch(() => {});
        assert.ok(await waits('%AgentSeat%FOR UPDATE%'), `${way}: retiring the seat waits for the assignment to it`);
      } finally {
        holder.release();
        await holder.done;
      }
      const assigned = await assigning;
      assert.ok([200, 201].includes(assigned.status), `${way}: ${JSON.stringify(assigned.body)}`);
      const retired = await retiring;
      const row = await prisma.issue.findUniqueOrThrow({ where: { id: id() } });
      assert.deepEqual(retired.unassigned, [row.issueKey], way);
      assert.equal(row.assigneeId, null, way);
      assert.equal(await prisma.issueAssignee.count({ where: { issueId: row.id, userId: worker.userId } }), 0, way);
      const [entry] = await prisma.issueActivity.findMany({ where: { itemId: row.id, action: 'UNASSIGNED', fieldName: 'assignee', oldValue: worker.userId } });
      assert.equal(JSON.parse(entry.details).reason, 'seat_retired', way);
    }
  });
});

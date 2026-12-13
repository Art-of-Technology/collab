const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('../security/helpers.cjs');
const { seatsDatabase } = require('./seats-db.cjs');

// Token-facing routes accept only cuid-shaped ids.
const owner = 'cowner00001', active = 'cactive0001', switchedOff = 'cswitchedoff1', stranger = 'cstranger001';
const project = 'cprojectw001';

let db;
after(() => db?.stop());

test('who may be assigned an issue is one rule on every path that sets an assignee', async t => {
  db = await seatsDatabase(async prisma => {
    await prisma.user.createMany({ data: [owner, active, switchedOff, stranger].map(id => ({ id, name: id })) });
    await prisma.workspace.create({ data: { id: 'w', name: 'w', slug: 'w', ownerId: owner } });
    await prisma.workspaceMember.createMany({ data: [{ workspaceId: 'w', userId: active }, { workspaceId: 'w', userId: switchedOff, status: false }] });
    await prisma.project.create({ data: { id: project, workspaceId: 'w', name: 'w', slug: 'w', issuePrefix: 'w' } });
  });
  const { prisma } = db;
  const finder = load('src/lib/issue-finder.ts', { '@/lib/prisma': { prisma } });
  const handoffs = load('src/lib/agent-handoffs.ts', { 'node:crypto': require('node:crypto'), 'node:buffer': require('node:buffer'), zod: require('zod'),
    '@/lib/prisma': { prisma }, '@/lib/issue-finder': finder, '@/lib/oauth-scopes': load('src/lib/oauth-scopes.ts') }, { Date });
  const deps = { zod: require('zod'), '@prisma/client': require('@prisma/client'), 'next/server': { NextResponse: Response },
    '@/lib/prisma': { prisma }, '@/lib/issue-finder': finder,
    '@/lib/issue-assignee': load('src/lib/issue-assignee.ts', { './agent-handoffs': handoffs }),
    '@/lib/agent-label-triggers': load('src/lib/agent-label-triggers.ts', { 'node:crypto': require('node:crypto') }),
    '@/lib/permissions': { Permission: {}, canActOnOwnContent: () => true, checkUserPermission: async () => ({ hasPermission: true }),
      checkUserPermissions: async () => ({ undefined: { hasPermission: true } }) },
    '@/utils/html-normalizer': { normalizeDescriptionHTML: value => value },
    '@/lib/forge/legacy-write-guard': { assertLegacyProjectWriteAllowed: async () => {}, assertLegacyIssueWriteAllowed: async () => {}, ForgeProjectWriteError: class extends Error {} },
    '@/lib/apps/auth-middleware': { withAppAuth: handler => handler },
    '@/lib/event-bus': { emitIssueCreated: async () => {}, emitIssueUpdated: async () => {} },
    '@/lib/request-session': { getServerSession: async () => ({ user: { id: owner } }) }, '@/lib/auth-options': {},
    '@/lib/session': { getCurrentUser: async () => ({ id: owner }) },
    '@/lib/board-item-activity-service': { trackCreation: async () => {} }, '@/lib/redis': { publishEvent: async () => {} },
    '@/utils/mentions': { extractMentionUserIds: () => [] },
    '@/lib/notification-service': { NotificationService: { notifyUsers: async () => {} }, NotificationType: {} }, '@/utils/issueRelations': {},
  };
  // The real seat lock: the web and assistant paths check the assignee through it, in their transaction (CLB-965).
  const crypto = { encryptToken: async value => Buffer.from(value), decryptToken: async data => Buffer.from(data).toString(), getEncryptionKey: () => {} };
  const tokens = load('src/lib/agent-tokens.ts', { crypto: require('node:crypto'), '@/lib/prisma': { prisma }, '@/lib/apps/crypto': crypto }, { Buffer, Date });
  deps['@/lib/agent-seats'] = load('src/lib/agent-seats.ts', { '@/lib/prisma': { prisma }, '@/lib/agent-handoffs': handoffs, '@/lib/agent-tokens': tokens,
    '@/lib/issue-assignee': deps['@/lib/issue-assignee'], '@/lib/issue-finder': finder }, { Date });
  deps['@/lib/issue-mutation'] = load('src/lib/issue-mutation.ts', deps);
  const globals = { console, URL, Date };
  const web = load('src/app/api/issues/route.ts', deps, globals);
  const collection = load('src/app/api/apps/auth/issues/route.ts', deps, globals);
  const item = load('src/app/api/apps/auth/issues/[issueIdOrKey]/route.ts', deps, globals);
  const assignment = load('src/app/api/apps/auth/issues/[issueIdOrKey]/assign/route.ts', deps, globals);
  const assistant = load('src/app/api/ai/action/route.ts', deps, globals);

  const token = { user: { id: owner }, workspace: { id: 'w' }, app: { slug: 'collab-cli' }, token: { scopes: ['issues:read', 'issues:write'] } };
  const request = (method, body) => new Request('https://example.test/api', { method, body: JSON.stringify(body) });
  let count = 0;
  const existing = async () => (await prisma.issue.create({ data: { workspaceId: 'w', projectId: project, title: 'Existing', issueKey: `w-${++count}`, assigneeId: owner } })).id;
  const at = id => ({ params: Promise.resolve({ issueIdOrKey: id }) });
  const stored = async where => prisma.issue.findFirst({ where });
  const created = async (title, send) => [(await send(title)).status, await stored({ title })];
  const updated = async send => { const id = await existing(); return [(await send(id)).status, await stored({ id })]; };
  const paths = {
    'web create': userId => created(`web ${++count}`, title => web.POST(request('POST', { title, workspaceId: 'w', projectId: project, assigneeId: userId }))),
    'web update': userId => updated(async id => { const result = await deps['@/lib/issue-mutation'].updateIssue(owner, id, { assigneeId: userId }, 'w'); return { status: result.status ?? 200 }; }),
    'assistant create': userId => created(`assistant ${++count}`, title => assistant.POST(request('POST', { action: { type: 'create_issue', params: { title, projectId: project, assigneeId: userId } }, context: { workspace: { id: 'w' } } }))),
    'token create': userId => created(`token ${++count}`, title => collection.POST(request('POST', { title, projectId: project, assigneeId: userId }), token)),
    'token update': userId => updated(id => item.PATCH(request('PATCH', { assigneeId: userId }), token, at(id))),
    'token assign': userId => updated(id => assignment.POST(request('POST', { assigneeId: userId }), token, at(id))),
  };

  for (const [path, assign] of Object.entries(paths)) {
    await t.test(`${path}: refused for a switched-off membership and for a stranger, accepted for an active member and the owner`, async () => {
      for (const userId of [switchedOff, stranger]) {
        const [status, issue] = await assign(userId);
        assert.equal(status, 400, `${userId} got ${status}`);
        if (path.includes('create')) assert.equal(issue, null);
        else assert.equal(issue?.assigneeId, owner);
      }
      for (const userId of [active, owner]) {
        const started = new Date();
        const [status, issue] = await assign(userId);
        assert.ok(status >= 200 && status < 300, `${userId} got ${status}`);
        assert.equal(issue?.assigneeId, userId);
        if (path.includes('create') || userId === owner) continue;
        // A change of assignee records when: the seat inbox counts an issue's last run only if it ended after this.
        const row = await prisma.issueAssignee.findUnique({ where: { issueId_userId: { issueId: issue.id, userId } } });
        assert.ok(row?.approvedAt >= started, `${path} did not record when the issue was assigned`);
      }
    });
  }

  const planner = 'cplanner001', lead = 'clead000001', dev = 'cdeveloper1', otherLead = 'clead000002', other = 'cprojectw002';
  await prisma.project.create({ data: { id: other, workspaceId: 'w', name: 'other', slug: 'other', issuePrefix: 'other' } });
  for (const [userId, role, projectId] of [[planner, 'planner', null], [lead, 'lead', project], [dev, 'developer', project], [otherLead, 'lead', other]]) {
    await prisma.user.create({ data: { id: userId, name: userId } });
    await prisma.workspaceMember.create({ data: { userId, workspaceId: 'w' } });
    await prisma.agentSeat.create({ data: { userId, role, projectId, workspaceId: 'w', name: userId } });
  }
  const planIssue = (data = {}) => prisma.issue.create({ data: { workspaceId: 'w', projectId: project, title: 'Plan', issueKey: `w-${++count}`,
    type: 'EPIC', reporterId: planner, ...data } });
  // The workspace planner is working on a planning session in this project.
  await planIssue({ type: 'TASK', assigneeId: planner, reporterId: owner });
  const asPlanner = { ...token, user: { id: planner } };
  const give = (id, assigneeId, route = item) => route.PATCH(request('PATCH', { assigneeId }), asPlanner, at(id));

  await t.test('planner hands off its own epic', async () => {
    const epic = await planIssue();
    const child = await planIssue({ type: 'STORY', parentId: epic.id });
    const response = await give(epic.id, lead);
    assert.equal(response.status, 200, await response.text());
    assert.equal((await stored({ id: epic.id })).assigneeId, lead);
    assert.equal((await stored({ id: child.id })).assigneeId, null);
    assert.equal((await prisma.issueAssignee.findFirstOrThrow({ where: { issueId: epic.id, userId: lead } })).approvedBy, planner);
    const entries = await prisma.issueActivity.findMany({ where: { itemId: epic.id } });
    assert.deepEqual(entries.map(row => [row.userId, row.fieldName, row.newValue]), [[planner, 'assignee', lead]]);
  });

  for (const field of ['type', 'parentId']) {
    await t.test(`planner cannot change ${field} while handing off an epic`, async () => {
      const before = await planIssue();
      const change = field === 'type' ? 'TASK' : (await planIssue()).id;
      const response = await item.PATCH(request('PATCH', { assigneeId: lead, [field]: change }), asPlanner, at(before.id));
      assert.equal(response.status, 403, await response.text());
      assert.deepEqual(await stored({ id: before.id }), before);
      assert.equal(await prisma.issueAssignee.count({ where: { issueId: before.id } }), 0);
      assert.equal(await prisma.issueActivity.count({ where: { itemId: before.id } }), 0);
    });
  }

  await t.test('refuse other placements', async () => {
    const parent = await planIssue();
    for (const [data, target] of [
      [{ reporterId: owner }, lead], [{ type: 'STORY', parentId: parent.id }, lead], [{ parentId: parent.id }, lead],
      [{ type: 'TASK' }, lead], [{ projectId: other }, otherLead], [{}, otherLead], [{ assigneeId: owner }, lead],
      [{ assigneeId: lead }, lead], [{}, dev], [{}, owner], [{}, null],
    ]) {
      const before = await planIssue(data);
      const response = await give(before.id, target);
      assert.equal(response.status, 403, await response.text());
      assert.deepEqual(await stored({ id: before.id }), before);
      assert.equal(await prisma.issueAssignee.count({ where: { issueId: before.id } }), 0);
      assert.equal(await prisma.issueActivity.count({ where: { itemId: before.id } }), 0);
    }
    // The token check must reach the transaction, where a competing assignment wins.
    const epic = await planIssue();
    const race = async (intervene, status) => {
      const racing = new Proxy(prisma, { get(target, key) {
        if (key === '$transaction') return async (...args) => {
          await intervene();
          return target.$transaction(...args);
        };
        return target[key];
      } });
      const route = load('src/app/api/apps/auth/issues/[issueIdOrKey]/route.ts', { ...deps, '@/lib/prisma': { prisma: racing } }, globals);
      assert.equal((await give(epic.id, lead, route)).status, status);
      assert.equal(await prisma.issueAssignee.count({ where: { issueId: epic.id } }), 0);
      assert.equal(await prisma.issueActivity.count({ where: { itemId: epic.id } }), 0);
    };
    await race(() => prisma.issue.update({ where: { id: epic.id }, data: { assigneeId: active } }), 403);
    assert.equal((await stored({ id: epic.id })).assigneeId, active);
    await prisma.issue.update({ where: { id: epic.id }, data: { assigneeId: null } });
    for (const userId of [planner, lead]) {
      const retire = retiredAt => prisma.agentSeat.update({ where: { userId }, data: { retiredAt } });
      await race(() => retire(new Date()), userId === planner ? 403 : 400);
      await retire(null);
      assert.equal((await stored({ id: epic.id })).assigneeId, null);
    }
  });

  await t.test('token update stamps a reassignment after its initial read', async () => {
    const id = await existing();
    const stalePrisma = new Proxy(prisma, { get(target, key) {
      if (key === 'issue') return new Proxy(target.issue, { get(issue, property) {
        if (property === 'findFirst') return async (...args) => {
          const found = await issue.findFirst(...args);
          await prisma.issue.update({ where: { id }, data: { assigneeId: active } });
          return found;
        };
        return issue[property];
      } });
      return target[key];
    } });
    const staleItem = load('src/app/api/apps/auth/issues/[issueIdOrKey]/route.ts', { ...deps, '@/lib/prisma': { prisma: stalePrisma } }, globals);
    const started = new Date();
    const response = await staleItem.PATCH(request('PATCH', { assigneeId: owner }), token, at(id));
    assert.equal(response.status, 200);
    assert.equal((await stored({ id })).assigneeId, owner);
    const row = await prisma.issueAssignee.findUnique({ where: { issueId_userId: { issueId: id, userId: owner } } });
    assert.ok(row?.approvedAt >= started);
  });

  await t.test('web update stamps a reassignment after its initial read', async () => {
    const id = await existing();
    // Another update lands right after the initial read, in the same millisecond, so the issue's updatedAt reads as before.
    const staleFinder = { ...finder, findIssueByIdOrKey: async (...args) => {
      const found = await finder.findIssueByIdOrKey(...args);
      await prisma.issue.update({ where: { id }, data: { assigneeId: active, updatedAt: found.updatedAt } });
      return found;
    } };
    const staleMutation = load('src/lib/issue-mutation.ts', { ...deps, '@/lib/issue-finder': staleFinder });
    const started = new Date();
    const result = await staleMutation.updateIssue(owner, id, { assigneeId: owner }, 'w');
    assert.equal(result.error, undefined, result.error);
    assert.equal(result.assigneeChanged, true);
    assert.equal((await stored({ id })).assigneeId, owner);
    const row = await prisma.issueAssignee.findUnique({ where: { issueId_userId: { issueId: id, userId: owner } } });
    assert.ok(row?.approvedAt >= started, 'the reassignment back to the owner was not stamped');
  });

  await t.test('token assign rolls back the issue when the assignment stamp fails', async () => {
    const id = await existing();
    const failingPrisma = new Proxy(prisma, { get(target, key) {
      if (key === '$transaction') return callback => target.$transaction(tx => callback(new Proxy(tx, { get(inner, property) {
        if (property === 'issueAssignee') return { upsert: async () => { throw new Error('stamp failed'); } };
        return inner[property];
      } })));
      return target[key];
    } });
    const failingAssignment = load('src/app/api/apps/auth/issues/[issueIdOrKey]/assign/route.ts', { ...deps, '@/lib/prisma': { prisma: failingPrisma } }, globals);
    const response = await failingAssignment.POST(request('POST', { assigneeId: active }), token, at(id));
    assert.equal(response.status, 500);
    assert.equal((await stored({ id })).assigneeId, owner);
  });

  await t.test('token paths name the refusal', async () => {
    const response = await assignment.POST(request('POST', { assigneeId: switchedOff }), token, at(await existing()));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'assignee_not_found');
  });

  await t.test('web create rejects non-string assignees without creating an issue', async () => {
    for (const value of [false, 0, true, 1, {}, []]) {
      const title = `invalid ${++count}`;
      const response = await web.POST(request('POST', { title, workspaceId: 'w', projectId: project, assigneeId: value }));
      assert.equal(response.status, 400);
      assert.equal(await prisma.issue.count({ where: { title } }), 0);
    }
  });

  await t.test('web create with no assignee, or null as the assignee selector sends for Unassigned, creates an unassigned issue', async () => {
    for (const body of [{}, { assigneeId: null }]) {
      const title = `unassigned ${++count}`;
      const response = await web.POST(request('POST', { title, workspaceId: 'w', projectId: project, ...body }));
      assert.equal(response.status, 201, await response.clone().text());
      assert.equal((await prisma.issue.findFirstOrThrow({ where: { title } })).assigneeId, null);
    }
  });

  await t.test('onboarding checks the welcome assignee in its transaction', async () => {
    await prisma.statusTemplate.create({ data: { name: 'todo', displayName: 'To Do', order: 0, isDefault: true } });
    const rule = deps['@/lib/issue-assignee'];
    const onboarding = assignmentRule => load('src/lib/onboarding-helpers.ts', {
      '@/lib/prisma': { prisma }, '@/lib/seed-status-templates': { ensureDefaultStatusTemplates: async () => {} },
      '@/lib/issue-assignee': { assertAssignable: assignmentRule },
    });
    const result = await onboarding(rule.assertAssignable).createPersonalWorkspaceForUser(active, 'Active');
    assert.equal(result.welcomeIssue.assigneeId, active);
    await assert.rejects(onboarding(async (tx, issue, userId) => {
      await rule.assertAssignable(tx, issue, userId);
      throw new rule.HandoffError('assignee_not_found', 'Refused');
    }).createPersonalWorkspaceForUser(stranger, 'Stranger'), { code: 'assignee_not_found' });
    assert.equal(await prisma.workspace.count({ where: { ownerId: stranger } }), 0);
  });
});

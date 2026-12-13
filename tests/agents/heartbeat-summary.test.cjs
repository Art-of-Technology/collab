const { before, beforeEach, after } = require('node:test');
const { Prisma } = require('@prisma/client');
const { assert, test, load } = require('../security/helpers.cjs');
const { seatsDatabase } = require('./seats-db.cjs');

const now = new Date('2026-12-13T08:00:00Z');
const at = minutes => new Date(+now + minutes * 60_000);
const env = { NEXT_PUBLIC_APP_URL: 'https://app.example.test', RESEND_API_KEY: 'fake' };
const globals = { URL, Date, console, process: { env } };
const sent = [];
const homeReads = [];
let db, raw, sweep, afterRead, confirmed, permissionFailure, claimReads;

before(async () => {
  db = await seatsDatabase();
  raw = db.prisma;
  await raw.user.createMany({ data: ['owner', 'second', 'named', 'dev', 'outside'].map(id =>
    ({ id, name: id, email: id === 'dev' ? null : id + '@example.test' })) });
  for (const id of ['work', 'other', 'foreign']) {
    await raw.workspace.create({ data: { id, name: id, slug: id, ownerId: id === 'foreign' ? 'outside' : 'owner' } });
    await raw.project.create({ data: { id, workspaceId: id, name: id, slug: id, issuePrefix: id, agentMode: 'seats' } });
  }
  await raw.projectStatus.create({ data: { id: 'hidden', projectId: 'foreign', name: 'open', displayName: 'Open', order: 1 } });
  await raw.workspaceMember.createMany({ data: ['owner', 'second', 'named', 'dev'].map(userId =>
    ({ userId, workspaceId: 'work', role: 'MEMBER' })) });
  await raw.rolePermission.create({ data: { workspaceId: 'work', role: 'MEMBER', permission: 'VIEW_TASKS' } });
  await raw.agentSeat.create({ data: { id: 'seat', workspaceId: 'work', projectId: 'work', userId: 'dev', role: 'developer', name: 'Dev' } });

  const prisma = raw.$extends(load('src/lib/issue-visibility.ts').issueVisibilityExtension(Prisma.dmmf.datamodel.models))
    .$extends({ query: { appAuditLog: {
      async $allOperations({ operation, args, query }) {
        if (operation.startsWith('find')) claimReads++;
        return query(args);
      },
    } } });
  const deps = { '@/lib/prisma': { prisma }, zod: require('zod'), '@/lib/agent-tokens': {}, 'server-only': {},
    '@/lib/permissions': load('src/lib/permissions.ts', { './prisma': { prisma } }, { console }),
    '@/lib/product-owners': load('src/lib/product-owners.ts'),
    '@/lib/github/access': load('src/lib/github/access.ts', { '@/lib/post-access': load('src/lib/post-access.ts') }),
    '@/lib/forge/reader': { readForgeBindings: async () => [] },
    '@/lib/email': { ...load('src/lib/email.ts', { 'server-only': {} }), sendEmail: async mail => {
      sent.push(mail);
      return { success: confirmed };
    } },
  };
  deps['@/lib/agent-seats'] = load('src/lib/agent-seats.ts', { ...deps, '@/lib/agent-handoffs': {}, '@/lib/issue-assignee': {} }, globals);
  deps['@/lib/agent-runs'] = load('src/lib/agent-runs.ts', deps, globals);
  const summary = {};
  const heartbeat = load('src/lib/agent-heartbeat.ts', { ...deps, '@/lib/agent-heartbeat-summary': summary }, globals);
  const home = load('src/lib/dashboard/needs-you.ts', { ...deps, '@/lib/agent-heartbeat': heartbeat }, globals);
  deps['@/lib/dashboard/needs-you'] = { async loadNeedsYou(input) {
    homeReads.push([input.actorId, input.workspaceId]);
    const result = await home.loadNeedsYou(input);
    if (afterRead && result.kind === 'ready' && result.items.length) await afterRead(input.actorId);
    return result;
  } };
  const permissions = deps['@/lib/permissions'];
  deps['@/lib/permissions'] = { ...permissions, checkUserPermission: (user, workspace, permission) =>
    workspace === permissionFailure ? { hasPermission: false, reason: 'Internal error' }
      : permissions.checkUserPermission(user, workspace, permission) };
  Object.assign(summary, load('src/lib/agent-heartbeat-summary.ts', deps, globals));
  sweep = heartbeat.sweepHeartbeat;
});
after(() => db?.stop());
beforeEach(async () => {
  env.COLLAB_HEARTBEAT = 'enabled';
  sent.length = 0;
  homeReads.length = 0;
  afterRead = null;
  confirmed = true;
  permissionFailure = null;
  claimReads = 0;
  await raw.workspaceMember.updateMany({ data: { status: true } });
  await raw.notificationPreferences.deleteMany();
  await raw.projectProductOwner.deleteMany();
  await raw.issueActivity.deleteMany();
  await raw.issue.deleteMany();
  await raw.appAuditLog.deleteMany();
});

const issue = (id, assigneeId, workspaceId = 'work') => raw.issue.create({ data: {
  id, title: '<' + id + '>', issueKey: id, workspaceId, projectId: workspaceId, assigneeId,
  createdAt: at(-300), updatedAt: at(-150), dueDate: at(30),
} });
async function stop(id, askedUser) {
  await issue(id, 'dev');
  const run = await raw.agentRun.create({ data: { workspaceId: 'work', userId: 'dev', seatId: 'seat', issueId: id,
    runner: 'test', generation: 'g', state: 'finished', outcome: 'blocked', startedAt: at(-100), endedAt: at(-90), reason: 'stalled' } });
  if (askedUser) await raw.issueActivity.create({ data: { workspaceId: 'work', projectId: 'work', itemId: id, userId: 'dev',
    action: 'AGENT_RUN_FINISHED', details: JSON.stringify({ runId: run.id, askedUser }) } });
  else await raw.agentWake.create({ data: { workspaceId: 'work', issueId: id, userId: 'dev', reason: 'stalled', runId: run.id } });
}

test('one summary per person per UTC day', async () => {
  await raw.projectProductOwner.createMany({ data: ['owner', 'second'].map(userId => ({ projectId: 'work', userId, addedById: 'owner' })) });
  await stop('ASK-1', 'named');
  await stop('QUIET-2');
  await stop('CAP-4');
  for (const minutes of [-120, -110]) await raw.agentRun.create({ data: {
    workspaceId: 'work', userId: 'dev', seatId: 'seat', issueId: 'CAP-4', runner: 'test', generation: 'g',
    state: 'finished', outcome: 'blocked', startedAt: at(minutes), endedAt: at(minutes + 1), reason: 'stalled',
  } });
  await raw.agentWake.deleteMany({ where: { issueId: 'CAP-4' } });
  await issue('DUE-3', 'owner', 'other');
  await issue('OWN-5', 'owner');
  await raw.issue.update({ where: { id: 'OWN-5' }, data: { dueDate: null } });
  await raw.issueRelation.create({ data: { sourceIssueId: 'OWN-5', targetIssueId: 'ASK-1', relationType: 'BLOCKS' } });
  await sweep(at(-1));
  assert.equal(sent.length, 0);
  await Promise.all([sweep(now), sweep(now)]);
  await sweep(at(10));
  assert.deepEqual(sent.map(m => m.to).sort(), ['owner@example.test', 'second@example.test']);
  for (const mail of sent) {
    const paths = ['work/issues/ASK-1', 'work/issues/QUIET-2', 'work/issues/CAP-4'];
    if (mail.to === 'owner@example.test') paths.push('work/issues/OWN-5', 'other/issues/DUE-3');
    const expected = paths.map(path => new URL(path, env.NEXT_PUBLIC_APP_URL).href).sort();
    assert.deepEqual(mail.text.split('\n').filter(line => line.startsWith('https:')).sort(), expected);
    assert.deepEqual(Array.from(mail.html.matchAll(/href="([^"]+)"/g), match => match[1]).sort(), expected);
    assert.doesNotMatch(mail.html, /<ASK-1>/);
  }
  await raw.projectProductOwner.deleteMany();
  await sweep(at(1440));
  assert.deepEqual(sent.slice(2).map(m => m.to).sort(), ['named@example.test', 'owner@example.test']);
  assert.match(sent.find(m => m.to === 'named@example.test').text, /work\/issues\/ASK-1/);
});

test('a later sweep wins the daily claim while the first is composing', async () => {
  await issue('DUE-1', 'owner');
  let deliveriesBeforeResume;
  afterRead = async () => {
    afterRead = null;
    await sweep(at(10));
    deliveriesBeforeResume = sent.length;
  };
  await sweep(now);
  assert.equal(deliveriesBeforeResume, 1);
  assert.equal(sent.length, 1);
});

test('a named person with personal work gets no seat asks routed to product owners', async () => {
  await raw.projectProductOwner.create({ data: { projectId: 'work', userId: 'owner', addedById: 'owner' } });
  await stop('ASK-1', 'named');
  await issue('DUE-2', 'named');
  await sweep(now);
  assert.deepEqual(sent.map(m => m.to).sort(), ['named@example.test', 'owner@example.test']);
  assert.match(sent.find(m => m.to === 'owner@example.test').text, /work\/issues\/ASK-1/);
  const personal = sent.find(m => m.to === 'named@example.test');
  assert.match(personal.text, /work\/issues\/DUE-2/);
  assert.doesNotMatch(JSON.stringify(personal), /ASK-1/);
});

test('the summary counts visible issues and explains the daily email', async () => {
  await issue('ONE-1', 'owner');
  await issue('TWO-2', 'owner');
  await issue('THREE-3', 'second');
  await sweep(now);
  assert.deepEqual(sent.map(m => m.subject).sort(), [
    '1 issue in Collab is waiting for you',
    '2 issues in Collab are waiting for you',
  ]);
  const footer = 'You get this email once a day while you have issues waiting for you. To stop these emails, turn off email notifications in your Collab settings.';
  for (const mail of sent) {
    assert.ok(mail.text.endsWith(footer));
    assert.ok(mail.html.endsWith(`<p>${footer}</p>`));
  }
});

test('opening line says what the issues need', async () => {
  await issue('ONE-1', 'owner');
  await issue('TWO-2', 'owner');
  await issue('THREE-3', 'second');
  await sweep(now);
  for (const [to, opening] of [
    ['second@example.test', 'Open the issue below to see what it needs from you.'],
    ['owner@example.test', 'Open each issue below to see what it needs from you.'],
  ]) {
    const mail = sent.find(m => m.to === to);
    assert.equal(mail.text.split('\n')[0], opening);
    assert.ok(mail.html.startsWith(`<p>${opening}</p>`));
    assert.doesNotMatch(mail.text + mail.html, /answer, review or take action/);
  }
});

test('link label uses a colon', async () => {
  await issue('CLB-123', 'owner');
  await raw.issue.update({ where: { id: 'CLB-123' }, data: { title: 'Issue title' } });
  await sweep(now);
  assert.match(sent[0].text, /^CLB-123: Issue title$/m);
  assert.match(sent[0].html, />CLB-123: Issue title<\/a>/);
  assert.doesNotMatch(sent[0].text + sent[0].html, /—/);
});

test('empty disabled or opted out', async () => {
  await sweep(now);
  await issue('DUE-1', 'owner');
  await issue('DUE-2', 'second');
  env.COLLAB_HEARTBEAT = 'off';
  await sweep(at(10));
  env.COLLAB_HEARTBEAT = 'enabled';
  await raw.notificationPreferences.createMany({ data: [
    { userId: 'owner', workspaceId: null, emailNotificationsEnabled: false },
    { userId: 'second', workspaceId: 'work', emailNotificationsEnabled: false },
  ] });
  await sweep(at(20));
  assert.equal(sent.length, 0);
  await issue('DUE-3', 'named');
  await sweep(at(30));
  assert.deepEqual(sent.map(m => m.to), ['named@example.test']);
});

test('skip Home for opted-out people and workspaces until preferences change', async () => {
  await issue('ONE-1', 'owner');
  await issue('TWO-2', 'second');
  await raw.notificationPreferences.createMany({ data: [
    { userId: 'owner', workspaceId: null, emailNotificationsEnabled: false },
    { userId: 'second', workspaceId: 'work', emailNotificationsEnabled: false },
  ] });
  await sweep(now);
  await sweep(at(10));
  assert.deepEqual(homeReads, []);
  assert.equal(sent.length, 0);
  await raw.notificationPreferences.deleteMany();
  await sweep(at(20));
  assert.deepEqual(sent.map(m => m.to).sort(), ['owner@example.test', 'second@example.test']);
});

for (const kind of ['ask', 'stalled']) {
  test(`drop a superseded ${kind} row without consuming the daily claim`, async () => {
    if (kind === 'stalled') {
      await raw.projectProductOwner.create({ data: { projectId: 'work', userId: 'owner', addedById: 'owner' } });
    }
    await stop('WAIT-1', kind === 'ask' ? 'named' : null);
    let restarted = false;
    afterRead = async () => {
      afterRead = null;
      await raw.agentRun.create({ data: { workspaceId: 'work', userId: 'dev', seatId: 'seat', issueId: 'WAIT-1',
        runner: 'test', generation: 'g2', state: 'running', startedAt: at(-1), reason: 'stalled' } });
      restarted = true;
    };
    await sweep(now);
    assert.equal(restarted, true);
    assert.equal(sent.length, 0);
    assert.equal(await raw.appAuditLog.count({ where: { action: 'agent.heartbeat.summary' } }), 0);
  });
}

test('a global opt-out during composition suppresses all workspaces', async () => {
  await issue('ONE-1', 'owner');
  await issue('TWO-2', 'owner', 'other');
  afterRead = async userId => {
    afterRead = null;
    await raw.notificationPreferences.create({ data: { userId, workspaceId: null, emailNotificationsEnabled: false } });
  };
  await sweep(now);
  assert.equal(homeReads.length, 2);
  assert.equal(sent.length, 0);
});

test('recheck access', async () => {
  await issue('VISIBLE-1', 'owner');
  await issue('PRIVATE-2', 'owner');
  await issue('REVOKED-3', 'second');
  await issue('MUTED-4', 'named');
  afterRead = async actor => {
    if (actor === 'owner') await raw.issue.update({ where: { id: 'PRIVATE-2' }, data: { statusId: 'hidden' } });
    if (actor === 'second') await raw.workspaceMember.updateMany({ where: { userId: actor }, data: { status: false } });
    if (actor === 'named') await raw.notificationPreferences.create({ data: { userId: actor, workspaceId: 'work', emailNotificationsEnabled: false } });
  };
  await sweep(now);
  assert.deepEqual(sent.map(m => m.to), ['owner@example.test']);
  assert.match(sent[0].text, /work\/issues\/VISIBLE-1/);
  assert.doesNotMatch(JSON.stringify(sent), /PRIVATE|REVOKED|MUTED/);
});

test('do not retry an unconfirmed handoff', async () => {
  await issue('DUE-1', 'owner');
  confirmed = false;
  await sweep(now);
  await sweep(at(10));
  assert.equal(sent.length, 1);
});

test('drop a seat ask reassigned during composition', async () => {
  await stop('ASK-1', 'named');
  afterRead = async () => raw.issue.update({ where: { id: 'ASK-1' }, data: { assigneeId: 'second' } });
  await sweep(now);
  assert.equal(sent.length, 0);
});

test('defer the full summary on a transient permission error', async () => {
  await issue('ONE-1', 'owner');
  await issue('TWO-2', 'owner', 'other');
  permissionFailure = 'other';
  await sweep(now);
  assert.equal(sent.length, 0);
  permissionFailure = null;
  await sweep(at(10));
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /work\/issues\/ONE-1/);
  assert.match(sent[0].text, /other\/issues\/TWO-2/);
});

test('batch existing claims and still deliver to new recipients', async () => {
  await issue('ONE-1', 'owner');
  await issue('TWO-2', 'second');
  await sweep(now);
  assert.equal(sent.length, 2);
  await issue('THREE-3', 'named');
  claimReads = 0;
  await sweep(at(10));
  assert.equal(sent.length, 3);
  assert.equal(sent[2].to, 'named@example.test');
  assert.equal(claimReads, 1);
});

test('recheck workspace permission after loading Home', async () => {
  await issue('PRIVATE-1', 'second');
  let revoked = false;
  afterRead = async () => {
    await raw.rolePermission.deleteMany({ where: { workspaceId: 'work', permission: 'VIEW_TASKS' } });
    revoked = true;
  };
  await sweep(now);
  assert.equal(revoked, true);
  assert.equal(sent.length, 0);
});

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('../security/helpers.cjs');
const { Prisma } = require('@prisma/client');
const { seatsDatabase } = require('./seats-db.cjs');

test('the company trial allows one checkout on its selected seat', async t => {
  const db = await seatsDatabase(async prisma => {
    await prisma.user.createMany({ data: ['owner', 'member', 'dev', 'release'].map(id => ({ id, name: id })) });
    await prisma.workspace.create({ data: { id: 'w', name: 'w', slug: 'w', ownerId: 'owner' } });
    await prisma.workspaceMember.create({ data: { id: 'membership', workspaceId: 'w', userId: 'member' } });
    await prisma.workspaceMember.createMany({ data: ['dev', 'release'].map(id => ({ id, workspaceId: 'w', userId: id })) });
    await prisma.app.create({ data: { id: 'agent', name: 'agent', slug: 'collab-agent', publisherId: 'system',
      status: 'PUBLISHED', visibility: 'PRIVATE', isSystemApp: true } });
    await prisma.project.create({ data: { id: 'p', workspaceId: 'w', name: 'p', slug: 'p', issuePrefix: 'P' } });
    await prisma.projectStatus.createMany({ data: ['to_do', 'in_progress', 'done'].map((name, order) => ({
      id: name, name, displayName: name, projectId: 'p', order, isFinal: name === 'done',
    })) });
  });
  t.after(db.stop);
  const { prisma } = db;
  t.afterEach(() => prisma.agentRun.deleteMany());
  const tokens = { AGENT_APP_SLUG: 'collab-agent' };
  const zod = require('zod');
  // The production client filters runs on issues in Trash, even through a relation.
  const visible = prisma.$extends(load('src/lib/issue-visibility.ts').issueVisibilityExtension(Prisma.dmmf.datamodel.models));
  let hideAtBatch, hidden = 0;
  const database = { prisma: visible.$extends({ query: { agentRunner: {
    async findFirst({ args, query }) {
      if (!hideAtBatch) return query(args);
      const change = deletedAt => prisma.issue.update({ where: { id: hideAtBatch.issueId }, data: { deletedAt } });
      await change(new Date());
      try {
        assert.equal(await visible.agentRun.findFirst({ where: { id: hideAtBatch.id } }), null);
        hidden++;
        return await query(args);
      } finally { await change(null); }
    },
  } } }) };
  const handoffs = load('src/lib/agent-handoffs.ts', { 'node:crypto': require('node:crypto'), 'node:buffer': require('node:buffer'), zod,
    '@/lib/prisma': database, '@/lib/issue-finder': load('src/lib/issue-finder.ts', { '@/lib/prisma': database }), '@/lib/oauth-scopes': load('src/lib/oauth-scopes.ts') }, { Date });
  const seats = load('src/lib/agent-seats.ts', { '@/lib/prisma': database, '@/lib/agent-handoffs': handoffs, '@/lib/agent-tokens': tokens,
    '@/lib/issue-assignee': load('src/lib/issue-assignee.ts', { './agent-handoffs': handoffs }) }, { Date });
  const { checkout, actOnRun } = load('src/lib/agent-runs.ts', {
    zod, '@/lib/agent-seats': seats, '@/lib/agent-tokens': tokens, '@/lib/prisma': database,
    '@/lib/forge/legacy-write-guard': { assertLegacyIssueWriteAllowed: async () => {} },
    '@/lib/permissions': load('src/lib/permissions.ts', { './prisma': database }, { console }),
    '@/lib/notification-issue-events': { tellIssueEvent: () => {} }, '@/lib/issue-comment-acks': { recordCommentAcks: async () => {} },
  }, { Date, console });
  await prisma.agentSeat.createMany({ data: ['dev', 'release'].map(id => ({
    id, workspaceId: 'w', projectId: 'p', role: id === 'dev' ? 'developer' : 'release',
    userId: id, name: id, byRunner: true, ownerId: id === 'dev' ? 'member' : 'owner',
  })) });
  const future = new Date(Date.now() + 3_600_000);
  const trial = async (id, trialSeatId, tokenUserId = trialSeatId) => {
    await prisma.agentRunner.create({ data: {
      id, name: id, workspaceId: 'w', credentialHash: 'synthetic-' + id, admittedAt: new Date(), kind: 'company', trialSeatId,
    } });
    if (tokenUserId) await prisma.appToken.create({ data: {
      id, appId: 'agent', userId: tokenUserId, workspaceId: 'w', runnerId: id, accessToken: 'example-' + id, scopes: [], tokenExpiresAt: future,
    } });
  };
  const used = async id => (await prisma.agentRunner.findUniqueOrThrow({ where: { id } })).trialUsedAt;
  const caller = (id, runnerId) => ({ user: { id }, app: { id: 'agent', slug: 'collab-agent' }, workspace: { id: 'w' },
    installation: { id: 'system_' + runnerId }, token: { runnerId } });
  const issue = (id, assigneeId) => prisma.issue.create({ data: {
    id, title: id, workspaceId: 'w', projectId: 'p', assigneeId, statusId: 'to_do', issueKey: 'P-' + id,
  } });
  // The display name in the request is unrelated to the runner that authenticated it.
  const start = (who, id) => checkout(who, { issue: id, generation: 'g', runner: 'ordinary' });
  const act = (who, run, event, extra) => actOnRun(who, run.id, { event, generation: 'g', ...extra });
  const done = { outcome: 'done', note: ['Done', 'Decisions', 'Evidence', 'Next'].map(h => '## ' + h + '\nVerified').join('\n') };
  const scope = { code: 'runner_trial_scope', status: 403 };
  const spent = { code: 'runner_trial_used', status: 409 };

  await t.test('only the named seat can start', async () => {
    await trial('restricted', 'release', 'dev');
    await issue('1', 'dev');
    await assert.rejects(start(caller('dev', 'restricted'), '1'), scope);
    assert.equal(await used('restricted'), null);
    assert.equal(await prisma.agentRun.count({ where: { issueId: '1' } }), 0);
  });

  await t.test('the owner, runner, project and seat must still be eligible at checkout', async () => {
    await trial('revoked', 'dev');
    await issue('2', 'dev');
    const who = caller('dev', 'revoked');
    for (const [table, id, field, blocked, restored] of [
      ['workspaceMember', 'membership', 'status', false, true],
      ['project', 'p', 'isArchived', true, false],
      ['agentRunner', 'revoked', 'removedAt', new Date(), null],
      ['agentSeat', 'dev', 'byRunner', false, true],
      ['agentSeat', 'dev', 'retiredAt', new Date(), null],
    ]) {
      const change = value => prisma[table].update({ where: { id }, data: { [field]: value } });
      await change(blocked);
      try {
        await assert.rejects(start(who, '2'), field === 'retiredAt' ? { code: 'seat_scope' } : scope);
        assert.equal(await used('revoked'), null);
      } finally { await change(restored); }
    }
  });

  await t.test('checkout rechecks membership and the authorizing token after waits', async () => {
    await trial('checked', 'dev');
    await issue('20', 'dev');
    const regular = await prisma.appInstallation.create({ data: { appId: 'agent', workspaceId: 'w', installedById: 'dev', scopes: [] } });
    const who = caller('dev', 'checked');
    for (const installation of [undefined, { id: 'checked' }, { id: 'system_revoked' }]) {
      await assert.rejects(start({ ...who, installation }, '20'), scope);
    }
    for (const [table, id, field, invalid, restored] of [
      ['workspaceMember', 'dev', 'status', false, true],
      ['appToken', 'checked', 'installationId', regular.id, null],
      ['appToken', 'checked', 'isRevoked', true, false],
      ['appToken', 'checked', 'tokenExpiresAt', new Date(0), future],
    ]) {
      const change = value => prisma[table].update({ where: { id }, data: { [field]: value } });
      await change(invalid);
      try {
        await assert.rejects(start(who, '20'), scope);
        assert.equal(await used('checked'), null);
      } finally { await change(restored); }
    }
    assert.equal((await start(who, '20')).run.issueId, '20');
  });

  await t.test('one concurrent checkout commits and a failed transaction spends nothing', async () => {
    await trial('race', 'dev');
    const who = caller('dev', 'race');
    await issue('3', 'dev');
    await issue('4', 'dev');
    db.psql(`ALTER TABLE "AgentRun" ADD CONSTRAINT simulate_failure CHECK ("runnerId" <> 'race');`);
    try {
      await assert.rejects(start(who, '3'), /simulate_failure/);
      assert.equal(await used('race'), null);
    } finally { db.psql('ALTER TABLE "AgentRun" DROP CONSTRAINT simulate_failure;'); }
    const results = await Promise.allSettled(['3', '4'].map(id => start(who, id)));
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    const { run } = results.find(r => r.status === 'fulfilled').value;
    assert.equal(results.find(r => r.status === 'rejected').reason.code, 'runner_trial_used');
    assert.equal(await prisma.agentRun.count({ where: { runnerId: 'race' } }), 1);
    assert.ok(await used('race'));
    await act(who, run, 'close');
    await assert.rejects(start(who, '4'), spent);
  });

  await t.test('retries, batch finish and lease loss cannot start a second issue', async () => {
    await trial('one', 'release');
    await issue('5', 'release');
    await issue('6', 'release');
    const who = caller('release', 'one');
    const { run } = await start(who, '5');
    const first = await used('one');
    assert.ok(first);
    await assert.rejects(start(who, '5'), spent);
    await act(who, run, 'renew');
    await assert.rejects(act(who, run, 'finish', { ...done, alsoFinish: ['6'] }), scope);
    await trial('ordinary', null);
    await assert.rejects(act(caller('release', 'ordinary'), run, 'finish', { ...done, alsoFinish: ['6'] }), scope);
    await assert.rejects(act(caller('release', null), run, 'finish', { ...done, alsoFinish: ['6'] }), scope);
    assert.equal(await prisma.agentRun.count({ where: { issueId: '6' } }), 0);
    await act(who, run, 'finish', done);
    await assert.rejects(start(who, '6'), spent);
    assert.deepEqual(await used('one'), first);
    await trial('lost', 'release');
    const other = caller('release', 'lost');
    const active = (await start(other, '6')).run;
    await prisma.agentRun.update({ where: { id: active.id }, data: { leaseUntil: new Date(0) } });
    await issue('7', 'release');
    await assert.rejects(start(other, '7'), spent);
    assert.equal((await prisma.agentRun.findUniqueOrThrow({ where: { id: active.id } })).state, 'lost');
  });

  await t.test('a visibility change never clears the original trial restriction', async () => {
    await trial('scoped', 'release');
    await trial('regular', null);
    await issue('21', 'release');
    await issue('22', 'release');
    const who = caller('release', 'scoped'), other = caller('release', 'regular');
    const { run } = await start(who, '21');
    hideAtBatch = run;
    try {
      await assert.rejects(act(other, run, 'finish', { ...done, alsoFinish: ['22'] }), scope);
    } finally { hideAtBatch = null; }
    assert.equal(hidden, 1);
    assert.equal(await prisma.agentRun.count({ where: { issueId: '22' } }), 0);
    await act(who, run, 'finish', done);
  });

  await t.test('a trial cannot batch a run started by an ordinary company runner or an unlinked token', async () => {
    await trial('normal', null);
    await trial('unused', 'release');
    for (const [runnerId, first, extra] of [['normal', '8', '9'], [null, '10', '11']]) {
      await issue(first, 'release');
      await issue(extra, 'release');
      const ordinary = caller('release', runnerId);
      const { run } = await start(ordinary, first);
      const batch = { ...done, alsoFinish: [extra] };
      await assert.rejects(act(caller('release', 'unused'), run, 'finish', batch), scope);
      assert.equal(await used('unused'), null);
      await act(ordinary, run, 'finish', batch);
      assert.equal(await prisma.agentRun.count({ where: { issueId: extra, state: 'finished' } }), 1);
    }
  });
});

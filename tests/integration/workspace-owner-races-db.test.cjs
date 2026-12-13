const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir, userInfo } = require('node:os');
const { join, resolve } = require('node:path');
const { execFileSync } = require('node:child_process');
const { PrismaClient } = require('@prisma/client');
const { load } = require('../security/helpers.cjs');

// Socket-only temporary PostgreSQL; never an application DB. The unique key and the row lock in
// src/lib/workspace-membership.ts only mean something against real transactions.
test('workspace member writes', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'collab-owner-'));
  const bindir = execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim();
  let started = false, prisma;
  t.after(async () => {
    await prisma?.$disconnect();
    if (started) execFileSync(join(bindir, 'pg_ctl'), ['-D', join(directory, 'data'), '-m', 'immediate', '-w', 'stop'], { stdio: 'pipe' });
    rmSync(directory, { recursive: true, force: true });
  });
  execFileSync(join(bindir, 'initdb'), ['-D', join(directory, 'data'), '-A', 'trust', '--no-locale', '-E', 'UTF8'], { stdio: 'pipe' });
  execFileSync(join(bindir, 'pg_ctl'), ['-D', join(directory, 'data'), '-l', join(directory, 'server.log'), '-o', `-k ${directory} -c listen_addresses='' -c fsync=off -c max_connections=60`, '-w', 'start'], { stdio: 'pipe' });
  started = true;
  const url = `postgresql://${encodeURIComponent(userInfo().username)}@localhost/postgres?host=${encodeURIComponent(directory)}&connection_limit=20`;
  execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'db', 'push', '--skip-generate', '--schema', resolve('prisma/schema.prisma')], { env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' });
  prisma = new PrismaClient({ datasources: { db: { url } } });

  const roles = { alice: 'OWNER', bob: 'OWNER', carol: 'OWNER', admin: 'ADMIN', sam: 'MEMBER', agent: 'MEMBER' };
  await prisma.user.createMany({ data: [...Object.keys(roles), 'root', 'stranger'].map(id => ({
    id, name: id, email: id === 'agent' ? null : id + '@example.test', role: id === 'root' ? 'SYSTEM_ADMIN' : 'DEVELOPER',
  })) });
  const workspaceId = 'w';
  await prisma.workspace.create({ data: { id: workspaceId, slug: 'w', name: 'w', ownerId: 'alice' } });
  async function reset() {
    await prisma.workspace.update({ where: { id: workspaceId }, data: { ownerId: 'alice' } });
    await prisma.workspaceMember.deleteMany();
    await prisma.workspaceMember.createMany({ data: Object.entries(roles).map(([userId, role]) => ({
      id: 'm-' + userId, workspaceId, userId, role, status: userId !== 'agent',
    })) });
    await prisma.appAuditLog.deleteMany();
  }
  let actorId = 'alice';
  const deps = {
    '@/lib/prisma': { prisma }, '@/lib/post-access': load('src/lib/post-access.ts'),
    '@/lib/request-session': { getServerSession: async () => ({ user: { id: actorId } }) },
    '@/lib/session': { getCurrentUser: async () => ({ id: actorId }) },
    '@/lib/slug-resolvers': { resolveWorkspaceSlug: async id => id },
    '@/lib/auth-options': {}, '@/lib/utils': {}, '@/lib/issue-trash': {}, '@/lib/forge/legacy-write-guard': {},
    'next/server': { NextResponse: Response }, zod: require('zod'),
    '@/lib/permissions': load('src/lib/permissions.ts', { './prisma': { prisma } }, { console }),
    '@/lib/role-permission-defaults': load('src/lib/role-permission-defaults.ts', { '@/lib/prisma': { prisma } }),
  };
  const membership = deps['@/lib/workspace-membership'] = load('src/lib/workspace-membership.ts', deps);
  const actions = load('src/actions/workspace.ts', deps);
  const route = path => load('src/app/api/workspaces/[workspaceId]/members/' + path + '/route.ts', deps, { console });
  const { PATCH } = route('[memberId]');
  const { PUT } = route('by-user/[userId]');
  const role = route('[memberId]/role').PUT;
  const params = userId => ({ params: Promise.resolve({ workspaceId, userId, memberId: 'm-' + userId }) });
  const request = body => ({ json: async () => body });
  const patch = (id, status) => PATCH(request({ status }), params(id));
  const byUser = (id, active) => PUT(request({ active }), params(id));
  const action = (id, status) => actions.updateWorkspaceMemberStatus({ workspaceId, memberId: 'm-' + id, status });
  const remove = userId => actions.removeWorkspaceMember({ workspaceId, userId });
  const changeRole = id => role(request({ role: 'MEMBER' }), params(id));
  const read = (userId, db = prisma) => db.workspaceMember.findUnique({
    where: { id: 'm-' + userId }, select: { status: true, role: true },
  });

  // Let PostgreSQL report when the operation is waiting for the first transaction.
  // An unrelated lock must let the operation finish before the first transaction commits.
  async function pending(first, operation, expectWait = true) {
    let result;
    await prisma.$transaction(async tx => {
      await first(tx);
      let finished = false;
      result = operation().catch(error => error).finally(() => { finished = true; });
      const deadline = Date.now() + 3000;
      while (!finished) {
        const rows = await tx.$queryRaw`SELECT pid FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`;
        if (rows.length) break;
        assert.ok(Date.now() < deadline, 'expected a pending member write');
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(!finished, expectWait, 'member write waited for the first transaction');
    });
    return result;
  }
  async function transfer(tx) {
    await tx.workspaceMember.updateMany({ where: { userId: { in: ['alice', 'bob'] } }, data: { role: 'OWNER', status: true } });
    await tx.workspace.update({ where: { id: workspaceId }, data: { ownerId: 'bob' } });
  }
  const owner = { status: true, role: 'OWNER' };
  await t.test('pending switch cannot disable the new primary owner', async t => {
    for (const [name, run, expected] of [
      ['patch', () => patch('bob', false), 403],
      ['action', () => action('bob', false), 'You can only switch on or off members below your own level'],
      ['by-user', () => byUser('bob', false), 409],
      ['helper', () => membership.setWorkspaceMembership({ actorId, workspaceId, userId: 'bob', active: false }), 'owner'],
    ]) await t.test(name, async () => {
      await reset();
      const answer = await pending(transfer, run);
      assert.deepEqual(await read('bob'), owner);
      assert.equal(await prisma.appAuditLog.count(), 0);
      assert.equal(answer.status ?? answer.message ?? answer, expected);
    });
  });
  await t.test('pending removal or leave preserves the new primary owner', async t => {
    for (const id of ['alice', 'bob']) await t.test(id, async () => {
      await reset();
      actorId = id;
      const answer = await pending(transfer, () => remove('bob'));
      assert.deepEqual(await read('bob'), owner);
      assert.match(answer.message, id === 'bob' ? /primary owner cannot leave/ : /only remove members below/);
    });
  });
  await t.test('pending role change respects current ranks', async t => {
    actorId = 'alice';
    for (const id of ['bob', 'carol']) await t.test(id, async () => {
      await reset();
      const answer = await pending(transfer, () => changeRole(id));
      assert.equal(answer.status, 403);
      assert.deepEqual(await read(id), owner);
    });
  });
  await t.test('ordinary changes still work', async () => {
    await reset();
    actorId = 'alice';
    const lockWorkspace = tx => tx.$queryRaw`SELECT id FROM "Workspace" WHERE id = ${workspaceId} FOR UPDATE`;
    const answer = await pending(lockWorkspace, () => patch('bob', false), false);
    assert.equal(answer.status, 200);
    assert.equal((await changeRole('carol')).status, 200);
    await prisma.$transaction(async tx => {
      assert.deepEqual(await read('bob', tx), { role: 'OWNER', status: false });
      assert.deepEqual(await read('carol', tx), { role: 'MEMBER', status: true });
    });

    // A promotion that commits first also makes newly authorized changes possible.
    actorId = 'sam';
    const promote = tx => tx.workspaceMember.update({ where: { id: 'm-sam' }, data: { role: 'ADMIN' } });
    const switched = await pending(promote, () => patch('carol', false));
    assert.equal(switched.status, 200);
    await prisma.$transaction(async tx => {
      assert.deepEqual(await read('carol', tx), { role: 'MEMBER', status: false });
    });
  });
  await t.test('rank change stops stale writes', async t => {
    actorId = 'admin';
    const promote = tx => tx.workspaceMember.update({ where: { id: 'm-sam' }, data: { role: 'ADMIN' } });
    await t.test('switch', async () => {
      await reset();
      const answer = await pending(promote, () => patch('sam', false));
      assert.equal(answer.status, 403);
      assert.equal((await answer.json()).error, 'You can only switch on or off members below your own level');
      assert.deepEqual(await read('sam'), { role: 'ADMIN', status: true });
    });
    await t.test('remove', async () => {
      await reset();
      const answer = await pending(promote, () => remove('sam'));
      assert.equal(answer.message, 'You can only remove members below your own level');
      assert.deepEqual(await read('sam'), { role: 'ADMIN', status: true });
    });
    await t.test('actor loses rank', async () => {
      await reset();
      const demote = tx => tx.workspaceMember.update({ where: { id: 'm-admin' }, data: { role: 'MEMBER' } });
      const answer = await pending(demote, () => byUser('sam', false));
      assert.equal(answer.status, 403);
      assert.equal((await read('sam')).status, true);
      assert.equal(await prisma.appAuditLog.count(), 0);
    });
  });
  await t.test('a replacement membership is locked before the switch writes', async () => {
    await reset();
    actorId = 'admin';
    // Try to take the replacement row from a separate connection just before the write.
    let unlocked;
    const observed = prisma.$extends({ query: { workspaceMember: {
      async update({ args, query }) {
        unlocked = await prisma.$queryRaw`SELECT id FROM "WorkspaceMember" WHERE id = 'replacement' FOR UPDATE SKIP LOCKED`;
        return query(args);
      },
    } } });
    const service = load('src/lib/workspace-membership.ts', { ...deps, '@/lib/prisma': { prisma: observed } });
    const replace = async tx => {
      await tx.workspaceMember.delete({ where: { id: 'm-sam' } });
      await tx.workspaceMember.create({ data: { id: 'replacement', workspaceId, userId: 'sam' } });
    };
    const result = await pending(replace, () => service.setWorkspaceMembership({ workspaceId, actorId, userId: 'sam', active: false }));
    assert.equal(result, 'changed');
    assert.deepEqual(unlocked, []);
    assert.equal(await prisma.appAuditLog.count(), 1);
  });
  await t.test('nonshared and missing accounts match', async () => {
    await reset();
    await prisma.user.create({ data: { id: 'other-agent', name: 'Other agent', email: null } });
    actorId = 'admin';
    for (const active of [true, false]) {
      const missing = await byUser('missing', active);
      assert.equal(missing.status, 404);
      const body = await missing.json();
      for (const id of ['stranger', 'other-agent']) {
        const stranger = await byUser(id, active);
        assert.equal(stranger.status, 404);
        assert.deepEqual(await stranger.json(), body);
      }
    }
    actorId = 'root';
    for (const active of [true, false]) {
      const answer = await byUser('other-agent', active);
      assert.equal(answer.status, 409);
      assert.equal((await answer.json()).error, 'Agents are managed on the Agent tokens page');
    }
    assert.deepEqual(await (await byUser('stranger', false)).json(), { active: false, changed: false });
    assert.deepEqual(await (await byUser('stranger', true)).json(), { active: true, changed: true });
  });
  await t.test('agent status refusals agree', async () => {
    await reset();
    actorId = 'admin';
    const message = 'Agents are managed on the Agent tokens page';
    for (const handler of [byUser, patch]) {
      const answer = await handler('agent', true);
      assert.equal(answer.status, 409);
      assert.equal((await answer.json()).error, message);
    }
    await assert.rejects(action('agent', true), { message });
    assert.equal((await read('agent')).status, false);

    // Once the only shared membership is gone, none of the paths should identify an agent.
    await prisma.workspaceMember.delete({ where: { id: 'm-agent' } });
    for (const handler of [patch, byUser]) {
      assert.equal((await handler('agent', true)).status, 404);
    }
    await assert.rejects(action('agent', true), { message: 'Member not found' });
    assert.equal(await read('agent'), null);
    assert.equal(await prisma.appAuditLog.count(), 0);
  });
});

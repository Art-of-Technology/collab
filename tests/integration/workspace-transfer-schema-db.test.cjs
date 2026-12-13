const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, readdirSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir, userInfo } = require('node:os');
const { join, resolve } = require('node:path');
const { execFileSync } = require('node:child_process');
const { PrismaClient } = require('@prisma/client');

// Socket-only temporary PostgreSQL; never an application DB. The database starts with the current model minus the
// transfer history, which is the shape production has before the window, and then gets the migration as written.
const prismaCli = require.resolve('prisma/build/index.js');
const migrationName = readdirSync('prisma/migrations').find(name => name.endsWith('_workspace_transfer'));

test('workspace transfer history against a real database', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'collab-transfer-'));
  const bindir = execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim();
  const psql = sql => execFileSync(join(bindir, 'psql'), ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-h', directory, '-U', userInfo().username, '-d', 'postgres'],
    { input: sql, stdio: ['pipe', 'pipe', 'pipe'] });
  let started = false, prisma;
  t.after(async () => {
    await prisma?.$disconnect();
    if (started) execFileSync(join(bindir, 'pg_ctl'), ['-D', join(directory, 'data'), '-m', 'immediate', '-w', 'stop'], { stdio: 'pipe' });
    rmSync(directory, { recursive: true, force: true });
  });
  execFileSync(join(bindir, 'initdb'), ['-D', join(directory, 'data'), '-A', 'trust', '--no-locale', '-E', 'UTF8'], { stdio: 'pipe' });
  execFileSync(join(bindir, 'pg_ctl'), ['-D', join(directory, 'data'), '-l', join(directory, 'server.log'), '-o', `-k ${directory} -c listen_addresses='' -c fsync=off`, '-w', 'start'], { stdio: 'pipe' });
  started = true;
  const url = `postgresql://${encodeURIComponent(userInfo().username)}@localhost/postgres?host=${encodeURIComponent(directory)}`;
  psql(execFileSync(process.execPath, [prismaCli, 'migrate', 'diff', '--from-empty', '--to-schema-datamodel', resolve('prisma/schema.prisma'), '--script'], { stdio: 'pipe' }));
  psql('DROP TABLE IF EXISTS "WorkspaceTransfer"');
  prisma = new PrismaClient({ datasources: { db: { url } } });

  for (const id of ['alice', 'bob', 'carol', 'erin']) await prisma.user.create({ data: { id, name: id, email: `${id}@example.test` } });
  await prisma.workspace.create({ data: { id: 'acme', name: 'Acme', slug: 'acme', ownerId: 'alice' } });
  await prisma.workspaceMember.createMany({ data: [
    { userId: 'alice', workspaceId: 'acme', role: 'OWNER' },
    { userId: 'bob', workspaceId: 'acme', role: 'ADMIN' },
    { userId: 'erin', workspaceId: 'acme', role: 'MEMBER', status: false },
  ] });
  await prisma.notification.create({ data: { id: 'n1', type: 'MENTION', content: 'alice mentioned you', userId: 'bob', senderId: 'alice' } });
  const snapshot = async () => ({
    workspaces: await prisma.workspace.findMany({ orderBy: { id: 'asc' } }),
    members: await prisma.workspaceMember.findMany({ orderBy: { userId: 'asc' } }),
    notifications: await prisma.notification.findMany({ orderBy: { id: 'asc' } }),
  });

  await t.test('migration preserves Acme', async () => {
    assert.ok(migrationName, 'a prisma/migrations/*_workspace_transfer migration exists');
    const before = await snapshot();
    psql(readFileSync(join('prisma/migrations', migrationName, 'migration.sql'), 'utf8'));
    assert.deepEqual(await snapshot(), before, 'ownership, members and notices are untouched');
    assert.equal(await prisma.workspaceTransfer.count(), 0, 'history starts empty');
    // The hand-written SQL is exactly what the model describes, so later Prisma diffs stay empty.
    const drift = execFileSync(process.execPath, [prismaCli, 'migrate', 'diff', '--from-url', url, '--to-schema-datamodel', resolve('prisma/schema.prisma'), '--script'], { encoding: 'utf8', stdio: 'pipe' });
    assert.doesNotMatch(drift, /WorkspaceTransfer/);
  });

  await t.test('history is dated and scoped', async () => {
    await prisma.workspace.create({ data: { id: 'beta', name: 'Beta', slug: 'beta', ownerId: 'bob' } });
    const at = minute => new Date(Date.UTC(2026, 11, 13, 9, minute));
    await prisma.workspaceTransfer.createMany({ data: [
      { workspaceId: 'acme', previousOwnerId: 'erin', newOwnerId: 'alice', createdAt: at(0) },
      { workspaceId: 'acme', previousOwnerId: 'alice', newOwnerId: 'bob', createdAt: at(10) },
      { workspaceId: 'beta', previousOwnerId: 'bob', newOwnerId: 'carol', createdAt: at(15) },
      { workspaceId: 'acme', previousOwnerId: 'bob', newOwnerId: 'alice', createdAt: at(20) },
    ] });
    const acme = () => prisma.workspaceTransfer.findMany({ where: { workspaceId: 'acme' }, orderBy: { createdAt: 'desc' }, select: { workspaceId: true, previousOwnerId: true, newOwnerId: true, createdAt: true } });
    assert.deepEqual(await acme(), [
      { workspaceId: 'acme', previousOwnerId: 'bob', newOwnerId: 'alice', createdAt: at(20) },
      { workspaceId: 'acme', previousOwnerId: 'alice', newOwnerId: 'bob', createdAt: at(10) },
      { workspaceId: 'acme', previousOwnerId: 'erin', newOwnerId: 'alice', createdAt: at(0) },
    ]);
    const stamped = await prisma.workspaceTransfer.create({ data: { workspaceId: 'beta', previousOwnerId: 'carol', newOwnerId: 'bob' } });
    assert.ok(stamped.id && stamped.createdAt instanceof Date, 'each entry gets its own ID and time');

    await assert.rejects(prisma.workspaceTransfer.create({ data: { workspaceId: 'nowhere', previousOwnerId: 'alice', newOwnerId: 'bob' } }), { code: 'P2003' });

    // An account that appears in history can still be deleted, and history keeps its ID.
    await prisma.user.delete({ where: { id: 'erin' } });
    assert.deepEqual((await acme()).map(row => row.previousOwnerId), ['bob', 'alice', 'erin']);

    // Deleting a workspace still succeeds and takes only its own history with it.
    await prisma.workspace.delete({ where: { id: 'beta' } });
    assert.equal(await prisma.workspaceTransfer.count({ where: { workspaceId: 'beta' } }), 0);
    assert.equal((await acme()).length, 3);
  });
});

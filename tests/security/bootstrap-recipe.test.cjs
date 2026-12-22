const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { databaseFromSchema, seatsDatabase } = require('../agents/seats-db.cjs');
const root = path.resolve(__dirname, '../..');
const schemaSql = 'CREATE TABLE "GeneratedFixture" (id INTEGER);';

test('bootstrap contract matches the actual schema and complete migration history', () => {
  const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const contract = JSON.parse(fs.readFileSync(path.join(root, 'prisma/bootstrap-contract.json'), 'utf8'));
  assert.equal(contract.schemaSha256, sha(path.join(root, 'prisma/schema.prisma')));
  const names = fs.readdirSync(path.join(root, 'prisma/migrations'), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  assert.deepEqual(contract.migrations.map(migration => migration.name), names);
  for (const migration of contract.migrations) assert.equal(migration.sha256, sha(path.join(root, 'prisma/migrations', migration.name, 'migration.sql')));
});

test('the bootstrap recipe pins the new migration', () => {
  const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const contract = JSON.parse(fs.readFileSync(path.join(root, 'prisma/bootstrap-contract.json'), 'utf8'));
  for (const name of ['20261125000200_manage_agents_permission', '20261125000300_manage_agents_rows', '20261214000100_workspace_search', '20261221000100_hosted_pages', '20261222000100_note_body_words']) {
    assert.equal(contract.migrations.find(row => row.name === name)?.sha256, sha(path.join(root, 'prisma/migrations', name, 'migration.sql')), name);
  }
});

function fixture(t, generatedSql = schemaSql) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-bootstrap-recipe-'));
  for (const name of ['scripts', 'prisma/migrations']) fs.mkdirSync(path.join(dir, name), { recursive: true });
  fs.copyFileSync(path.join(root, 'scripts/bootstrap-empty-database.mjs'), path.join(dir, 'scripts/bootstrap-empty-database.mjs'));
  for (const name of ['schema.prisma', 'bootstrap-contract.json']) fs.copyFileSync(path.join(root, 'prisma', name), path.join(dir, 'prisma', name));
  const contract = JSON.parse(fs.readFileSync(path.join(dir, 'prisma/bootstrap-contract.json'), 'utf8'));
  for (const { name } of contract.migrations) fs.cpSync(path.join(root, 'prisma/migrations', name), path.join(dir, 'prisma/migrations', name), { recursive: true });
  const capture = path.join(dir, 'calls.json'), loader = path.join(dir, 'intercept.cjs');
  fs.writeFileSync(loader, `
const fs = require('node:fs'), Module = require('node:module'), child = require('node:child_process');
const calls = [], originalLoad = Module._load, originalResolve = Module._resolveFilename;
Module._load = function(name, ...args) { if (name === 'prisma/package.json') return { version: process.env.FIXTURE_VERSION || '6.19.3' }; return originalLoad.call(this, name, ...args); };
Module._resolveFilename = function(name, ...args) { if (name === 'prisma/build/index.js') return '/fixture/prisma-cli.cjs'; return originalResolve.call(this, name, ...args); };
child.spawnSync = (command, args, options) => {
  calls.push({ command, args, input: options.input, pg: Object.fromEntries(Object.entries(options.env).filter(([key]) => key.startsWith('PG'))) });
  fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify(calls));
  if (command === 'psql' && ['ENOENT', 'ETIMEDOUT'].includes(process.env.FIXTURE_PSQL)) return { status: null, stdout: null, stderr: null, error: { code: process.env.FIXTURE_PSQL } };
  if (command === 'psql') return { status: process.env.FIXTURE_PSQL === 'lost' ? 74 : process.env.FIXTURE_PSQL === 'nonempty' ? 1 : 0, stderr: process.env.FIXTURE_PSQL === 'nonempty' ? 'COLLAB_BOOTSTRAP_DATABASE_NOT_EMPTY' : '' };
  if (args[2] === 'diff') return { status: process.env.FIXTURE_DIFF === 'fail' ? 1 : 0, stdout: ${JSON.stringify(generatedSql)} };
  if (args[2] === 'resolve') return { status: process.env.FIXTURE_RESOLVE === 'fail' ? 1 : 0 };
  throw new Error('Unexpected process');
};
Module.syncBuiltinESMExports();
`);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = (env = {}, args = ['--empty-database-only']) => {
    fs.rmSync(capture, { force: true });
    const result = spawnSync(process.execPath, ['--require', loader, path.join(dir, 'scripts/bootstrap-empty-database.mjs'), ...args], {
      cwd: dir, encoding: 'utf8', timeout: 10000,
      env: { ...process.env, DATABASE_URL: 'postgresql://fixture:synthetic@127.0.0.1:5432/empty?schema=public&sslmode=require', PGHOSTADDR: 'wrong', PGDATABASE: 'wrong', ...env },
    });
    const calls = fs.existsSync(capture) ? JSON.parse(fs.readFileSync(capture, 'utf8')) : [];
    assert.ok(!result.stdout.includes('synthetic') && !result.stderr.includes('synthetic'), 'no credential output');
    assert.ok(calls.every(call => !JSON.stringify(call.args).includes('synthetic')), 'no credential arguments');
    return { ...result, calls };
  };
  return { dir, contract, run };
}

test('actual bootstrap CLI emits one guarded schema transaction then ordered native baselines', t => {
  const { contract, run } = fixture(t), result = run();
  assert.equal(result.status, 0, result.stderr); assert.equal(result.calls.length, contract.migrations.length + 2);
  assert.deepEqual(result.calls[0].args.slice(1, 4), ['migrate', 'diff', '--from-empty']);
  const apply = result.calls[1]; assert.equal(apply.command, 'psql');
  assert.match(apply.input, /CREATE INDEX wssearch_agentrun_fts/);
  assert.deepEqual(apply.args, ['-X', '-q', '-w', '-v', 'ON_ERROR_STOP=1', '--file=-']);
  assert.equal(apply.pg.PGHOST, '127.0.0.1'); assert.equal(apply.pg.PGDATABASE, 'empty'); assert.equal(apply.pg.PGHOSTADDR, undefined);
  assert.equal(apply.pg.PGSSLMODE, 'require');
  // The emitted psql input is the reviewed bootstrap protocol, not an implementation-text proxy.
  assert.match(apply.input, /^BEGIN;[\s\S]*SELECT pg_advisory_xact_lock\(19240924, 1\);/);
  assert.ok(apply.input.indexOf('COLLAB_BOOTSTRAP_DATABASE_NOT_EMPTY') < apply.input.indexOf(schemaSql));
  assert.match(apply.input, /COMMIT;\n$/);
  const expectedMigrations = [
    '20261114000100_handoff_claimed_once',
    '20261116000100_agent_seats', '20261116000200_app_token_hash', '20261116000300_repair_status_flags', '20261116000400_agent_runners', '20261117000100_context_folders', '20261117000200_agent_default_repository', '20261119000100_seat_room_and_repository', '20261120000100_project_milestones', '20261124000100_agent_role_instructions', '20261124000200_agent_platform_prompts', '20261124000300_workspace_role_normalise', '20261125000100_agent_custom_roles', '20261125000200_manage_agents_permission', '20261125000300_manage_agents_rows',
    '20261125000400_agent_routines', '20261126000100_seat_without_project', '20261126000200_workspace_seat_rule', '20261127000100_issue_notification_settings',
    '20261203000100_owned_seat_notifications',
    '20261212000100_project_default_status',
    '20261212000200_company_runners',
    '20261213000100_heartbeat',
    '20261213000200_workspace_transfer',
    '20261213000600_company_runner_trial',
    '20261214000100_workspace_search',
    '20261221000100_hosted_pages',
    '20261222000100_note_body_words',
    '20261222000200_search_index',
  ];
  assert.deepEqual(contract.migrations.slice(-expectedMigrations.length).map(row => row.name), expectedMigrations);
  // The seat rules Prisma cannot model reach a fresh database as the migration's own statements.
  const seats = fs.readFileSync(path.join(root, 'prisma/migrations/20261116000100_agent_seats/migration.sql'), 'utf8');
  for (const name of ['AgentRun_one_open', 'AgentSeat_one_release', 'AgentSeat_one_default']) {
    const statement = seats.split('\n').find(line => line.startsWith(`CREATE UNIQUE INDEX "${name}"`));
    assert.ok(statement?.includes(' WHERE ') && apply.input.includes(statement), `${name} is created at bootstrap`);
  }
  assert.ok(apply.input.includes('CREATE UNIQUE INDEX "ProjectStatus_one_default" ON "ProjectStatus" ("projectId") WHERE "isDefault";'));
  const workspaceSeats = fs.readFileSync(path.join(root, 'prisma/migrations/20261126000100_seat_without_project/migration.sql'), 'utf8');
  const workspaceDefault = workspaceSeats.split('\n').find(line => line.startsWith('CREATE UNIQUE INDEX "AgentSeat_one_workspace_default"'));
  assert.ok(workspaceDefault?.includes(' WHERE ') && apply.input.includes(workspaceDefault), 'AgentSeat_one_workspace_default is created at bootstrap');
  // So does the trigger that drops a replaced token's hash.
  const tokenHash = fs.readFileSync(path.join(root, 'prisma/migrations/20261116000200_app_token_hash/migration.sql'), 'utf8');
  const tokenHashGuard = tokenHash.slice(tokenHash.indexOf('CREATE FUNCTION "clear_replaced_token_hash"'), -'COMMIT;\n'.length);
  assert.ok(tokenHashGuard.includes('CREATE TRIGGER "clear_replaced_token_hash"') && apply.input.includes(tokenHashGuard), 'clear_replaced_token_hash is created at bootstrap');
  const milestones = fs.readFileSync(path.join(root, 'prisma/migrations/20261120000100_project_milestones/migration.sql'), 'utf8');
  const finishTracking = milestones.slice(milestones.indexOf('CREATE FUNCTION "track_issue_finish"'), -'COMMIT;\n'.length);
  assert.ok(finishTracking.includes('CREATE TRIGGER "track_issue_finish"') && apply.input.includes(finishTracking));
  assert.deepEqual(result.calls.slice(2).map(call => call.args.at(-1)), contract.migrations.map(row => row.name));
  assert.ok(result.calls.slice(2).every(call => call.args[2] === 'resolve' && call.args.at(-2) === '--applied'));
});

function freshRunnerDatabase(t) {
  return databaseFromSchema(({ schema, psql }) => {
    const result = fixture(t, schema).run();
    assert.equal(result.status, 0, result.stderr);
    const apply = result.calls[1];
    assert.equal(apply.command, 'psql');
    psql(apply.input);
  });
}

test('Empty database bootstrap includes the Note word migration', async t => {
  const fresh = await freshRunnerDatabase(t);
  t.after(fresh.stop);
  const migrated = await seatsDatabase();
  t.after(migrated.stop);
  const catalog = db => db.prisma.$queryRaw`
    SELECT indexdef, pg_get_functiondef('wssearch_note_words(text)'::regprocedure) AS tokenizer
    FROM pg_indexes WHERE tablename = 'Note' AND indexname = 'wssearch_note_body_words'`;
  const actual = await catalog(fresh);
  assert.equal(actual.length, 1);
  assert.match(actual[0].indexdef, /fastupdate=off/);
  migrated.psql(fs.readFileSync(path.join(root, 'prisma/migrations/20261222000100_note_body_words/migration.sql'), 'utf8'));
  assert.deepEqual(actual, await catalog(migrated));
});

test('Search index upgrade preserves existing rows and matches the empty bootstrap catalog', async t => {
  const { prisma, psql, stop } = await freshRunnerDatabase(t);
  t.after(stop);
  const catalog = () => prisma.$queryRaw`
    SELECT table_name::text AS name, column_name::text AS field, ordinal_position AS position,
      data_type AS type, character_maximum_length AS length, datetime_precision AS precision,
      is_nullable::text AS nullable, column_default AS definition
    FROM information_schema.columns WHERE table_schema = 'public' AND table_name LIKE 'Search%'
    UNION ALL
    SELECT tablename, indexname, NULL, 'index', NULL, NULL, NULL, indexdef
    FROM pg_indexes WHERE schemaname = 'public' AND tablename LIKE 'Search%'
    UNION ALL
    SELECT t.relname, c.conname, NULL, 'constraint', NULL, NULL, NULL, pg_get_constraintdef(c.oid)
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
    WHERE t.relnamespace = 'public'::regnamespace AND t.relname LIKE 'Search%'
    ORDER BY 1, 2, 4`;
  const fresh = await catalog();
  assert.equal(new Set(fresh.map(row => row.name)).size, 4);

  psql('DROP TABLE "SearchIndexItem", "SearchIndexWorkspace", "SearchIndexCollection", "SearchEmbeddingUsage";');
  await prisma.user.create({ data: { id: 'owner' } });
  await prisma.workspace.create({ data: { id: 'w', name: 'Workspace', slug: 'w', ownerId: 'owner' } });
  await prisma.project.create({ data: { id: 'p', workspaceId: 'w', name: 'Project', slug: 'p', issuePrefix: 'P' } });
  await prisma.issue.create({ data: { issueKey: 'P-1', workspaceId: 'w', projectId: 'p', title: 'Existing issue' } });
  const rows = () => prisma.workspace.findMany({ include: { owner: true, projects: true, issues: true } });
  const before = await rows();

  psql(fs.readFileSync(path.join(root, 'prisma/migrations/20261222000200_search_index/migration.sql'), 'utf8'));
  assert.deepEqual(await rows(), before);
  assert.deepEqual(await catalog(), fresh);
});

test('empty install matches the migration chain', async t => {
  const fresh = await freshRunnerDatabase(t);
  t.after(fresh.stop);
  const migrated = await seatsDatabase();
  t.after(migrated.stop);
  // Compare what PostgreSQL installed, including trigger state and the function it actually calls.
  const catalog = db => db.prisma.$queryRaw`
    SELECT 'constraint' AS kind, conname::text AS name, pg_get_constraintdef(oid) AS definition
      FROM pg_constraint WHERE conrelid = '"AgentRunner"'::regclass
    UNION ALL
    SELECT 'trigger', tgname::text, tgenabled::text || ' ' || pg_get_triggerdef(oid)
      FROM pg_trigger WHERE tgrelid = '"AgentRunner"'::regclass AND NOT tgisinternal
    UNION ALL
    SELECT 'function', p.proname::text, pg_get_functiondef(p.oid)
      FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
      WHERE t.tgrelid = '"AgentRunner"'::regclass AND NOT t.tgisinternal
    ORDER BY 1, 2, 3`;
  const expected = await catalog(migrated);
  for (const [kind, name] of [['constraint', 'AgentRunner_trial_check'], ['trigger', 'guard_runner_trial'], ['function', 'guard_runner_trial']]) {
    assert.ok(expected.some(row => row.kind === kind && row.name === name), `missing ${kind} ${name} after migration`);
  }
  assert.deepEqual(await catalog(fresh), expected);
});

test('fresh bootstrap enforces company runner limits and keeps the trial seat and first use', async t => {
  const { prisma, stop } = await freshRunnerDatabase(t);
  t.after(stop);
  await prisma.user.createMany({ data: [{ id: 'owner' }, { id: 'agent' }] });
  await prisma.workspace.createMany({ data: ['w', 'other'].map(id => ({ id, name: id, slug: id, ownerId: 'owner' })) });
  await prisma.project.create({ data: { id: 'p', workspaceId: 'w', name: 'Project', slug: 'p', issuePrefix: 'P' } });
  await prisma.agentSeat.create({ data: {
    id: 'a', workspaceId: 'w', projectId: 'p', userId: 'agent', name: 'Agent', role: 'developer', byRunner: true,
  } });
  await prisma.issue.createMany({ data: ['P-1', 'P-2'].map(id => ({ id, issueKey: id, workspaceId: 'w', projectId: 'p', title: id })) });

  const select = { trialSeatId: true, trialUsedAt: true };
  const create = data => prisma.agentRunner.create({ data: { id: 'r', name: 'Runner', credentialHash: 'example', ...data }, select });
  const update = data => prisma.agentRunner.update({ where: { id: 'r' }, data, select });
  const company = { kind: 'company', workspaceId: 'w', admittedAt: new Date('2026-12-13T11:00:00Z') };
  const trial = { ...company, trialSeatId: 'a' };
  const used = new Date('2026-12-13T12:00:00.123Z');
  for (const invalid of [{ kind: 'other' }, { ownerId: 'owner' }, { workspaceId: null }]) {
    await assert.rejects(create({ ...company, ...invalid }), /AgentRunner_kind_check/);
  }
  for (const invalid of [
    { kind: 'person', ownerId: 'owner' }, { admittedAt: null }, { trialSeatId: '' },
    { trialSeatId: ' ' }, { trialSeatId: null, trialUsedAt: used },
  ]) {
    await assert.rejects(create({ ...trial, ...invalid }), /AgentRunner_trial_check/);
  }
  const unscoped = { trialSeatId: null, trialUsedAt: null };
  assert.deepEqual(await create({ ...company, id: 'general', credentialHash: 'general' }), unscoped);
  assert.deepEqual(await create({ id: 'personal', credentialHash: 'personal', workspaceId: 'w', ownerId: 'owner' }), unscoped);
  assert.deepEqual(await create({}), unscoped);
  assert.deepEqual(await update(trial), { trialSeatId: 'a', trialUsedAt: null });
  for (const change of [{ trialSeatId: null }, { trialSeatId: 'b' }, { workspaceId: 'other' }]) {
    await assert.rejects(update(change), /23514/);
  }

  const room = { seatId: 'a', runnerId: 'r', at: used };
  for (const value of [-1, 101]) {
    await assert.rejects(prisma.agentSeatRoom.create({ data: { ...room, room: value } }), /AgentSeatRoom_room_check/);
  }
  await prisma.agentSeatRoom.create({ data: { ...room, room: 100 } });
  const run = (issueId, state) => prisma.agentRun.create({ data: {
    workspaceId: 'w', seatId: 'a', runnerId: 'r', issueId, userId: 'agent', runner: 'test', generation: 'g', state,
  } });
  await run('P-1', 'running');
  await assert.rejects(run('P-2', 'waiting'), { code: 'P2002' });
  const consumed = { trialSeatId: 'a', trialUsedAt: used };
  assert.deepEqual(await update({ trialUsedAt: used }), consumed);
  assert.deepEqual(await update(consumed), consumed);
  await prisma.issue.delete({ where: { id: 'P-1' } });
  assert.equal(await prisma.agentRun.count(), 0);
  await prisma.agentSeat.delete({ where: { id: 'a' } });
  await assert.rejects(update(unscoped), /23514/);
  await assert.rejects(update({ trialUsedAt: null }), /23514/);
  await assert.rejects(update({ trialUsedAt: new Date(used.getTime() + 1) }), /23514/);
  assert.deepEqual(await update({ removedAt: new Date() }), consumed);
});

for (const change of ['schema', 'migration', 'added-history', 'removed-history', 'cli']) test(`changed ${change} refuses before generation or connection`, t => {
  const { dir, contract, run } = fixture(t);
  if (change === 'schema') fs.appendFileSync(path.join(dir, 'prisma/schema.prisma'), '\n// drift\n');
  if (change === 'migration') fs.appendFileSync(path.join(dir, 'prisma/migrations', contract.migrations[0].name, 'migration.sql'), '\n-- drift\n');
  if (change === 'added-history') fs.mkdirSync(path.join(dir, 'prisma/migrations/new-migration'));
  if (change === 'removed-history') fs.rmSync(path.join(dir, 'prisma/migrations', contract.migrations.at(-1).name), { recursive: true });
  const result = run(change === 'cli' ? { FIXTURE_VERSION: '7.0.0' } : {});
  assert.equal(result.status, 1); assert.equal(result.calls.length, 0); assert.match(result.stderr, /Requalify/);
});

for (const failure of ['nonempty', 'lost', 'diff', 'resolve']) test(`${failure} does not retry, reset or guess successful baselining`, t => {
  const { run } = fixture(t);
  const result = run(failure === 'diff' ? { FIXTURE_DIFF: 'fail' } : failure === 'resolve' ? { FIXTURE_RESOLVE: 'fail' } : { FIXTURE_PSQL: failure });
  assert.equal(result.status, 1);
  assert.equal(result.calls.length, failure === 'diff' ? 1 : failure === 'resolve' ? 3 : 2);
  assert.match(result.stderr, failure === 'nonempty' ? /database is not empty/ : failure === 'lost' ? /outcome is unconfirmed/ : failure === 'resolve' ? /baseline is incomplete/ : /no bootstrap was attempted/);
});

test('invalid intent and unsupported target options never generate or connect', t => {
  const { run } = fixture(t);
  for (const [env, args] of [[{}, []], [{ DATABASE_URL: 'postgresql://fixture@127.0.0.1/empty?schema=private' }], [{ DATABASE_URL: 'postgresql://fixture@127.0.0.1/empty?connection_limit=1' }]]) {
    const result = run(env, args); assert.equal(result.status, 1); assert.equal(result.calls.length, 0);
  }
});


test('transport must be explicit and remote plaintext refuses before child processes', t => {
  const { run } = fixture(t);
  for (const url of ['postgresql://fixture@127.0.0.1/empty', 'postgresql://fixture@db.example.test/empty?sslmode=disable', 'postgresql://fixture@db.example.test/empty?sslmode=prefer', 'postgresql://fixture@db.example.test/empty?sslmode=require&sslmode=disable']) {
    const result = run({ DATABASE_URL: url });
    assert.equal(result.status, 1); assert.equal(result.calls.length, 0);
  }
  for (const [host, mode] of [['127.0.0.1', 'disable'], ['[::1]', 'disable'], ['db.example.test', 'require']]) {
    const result = run({ DATABASE_URL: `postgresql://fixture@${host}/empty?sslmode=${mode}` });
    assert.equal(result.status, 0, result.stderr); assert.equal(result.calls[1].pg.PGSSLMODE, mode);
  }
});

for (const failure of ['ENOENT', 'ETIMEDOUT']) test(`psql ${failure} classification stops without baselines`, t => {
  const { run } = fixture(t), result = run({ FIXTURE_PSQL: failure });
  assert.equal(result.status, 1); assert.equal(result.calls.length, 2);
  assert.match(result.stderr, failure === 'ENOENT' ? /Install the PostgreSQL psql client/ : /outcome is unconfirmed/);
  if (failure === 'ENOENT') assert.doesNotMatch(result.stderr, /outcome is unconfirmed/);
});

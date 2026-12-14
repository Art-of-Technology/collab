const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const root = path.resolve(__dirname, '../..');
const contract = JSON.parse(fs.readFileSync(path.join(root, 'prisma/bootstrap-contract.json'), 'utf8'));
const run = (command, args, env) => spawnSync(command, args, { cwd: root, env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PG'))), ...env }, encoding: 'utf8', timeout: 180000 });

test('fixture runner removes ambient PG variables and preserves explicit overrides', () => {
  const ambient = { PGHOSTADDR: '192.0.2.1', PGSERVICE: 'ambient-service', PGDATABASE: 'ambient-database' };
  const saved = Object.fromEntries(Object.keys(ambient).map(key => [key, process.env[key]]));
  const inspect = ['-e', "process.stdout.write(JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('PG') || key === 'COLLAB_FIXTURE_MARKER'))))"];
  try {
    Object.assign(process.env, ambient);
    const clean = run(process.execPath, inspect, { COLLAB_FIXTURE_MARKER: 'kept' });
    assert.equal(clean.status, 0, clean.stderr);
    assert.deepEqual(JSON.parse(clean.stdout), { COLLAB_FIXTURE_MARKER: 'kept' });
    const overrides = { PGHOSTADDR: '127.0.0.2', PGSERVICE: 'explicit-service', PGHOST: 'ignored.example.test', PGPORT: '1', PGDATABASE: 'ignored' };
    const explicit = run(process.execPath, inspect, overrides);
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.deepEqual(JSON.parse(explicit.stdout), overrides);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('bootstrap requires explicit empty-database intent before any connection', () => {
  const result = run(process.execPath, ['scripts/bootstrap-empty-database.mjs'], { DATABASE_URL: 'postgresql://fixture@127.0.0.1:1/not-contacted' });
  assert.equal(result.status, 1); assert.match(result.stderr, /Use --empty-database-only/);
});

test('native fresh bootstrap, subsequent migrations, and populated-target refusal', { skip: !process.env.COLLAB_BOOTSTRAP_TEST_SERVER_URL, timeout: 300000 }, () => {
  const server = new URL(process.env.COLLAB_BOOTSTRAP_TEST_SERVER_URL);
  assert.ok(['127.0.0.1', '[::1]'].includes(server.hostname), 'only a disposable loopback test server is allowed');
  assert.ok(server.searchParams.getAll('sslmode').length === 1 && ['disable', 'require'].includes(server.searchParams.get('sslmode')), 'fixture requires explicit sslmode');
  const pg = { PGSSLMODE: server.searchParams.get('sslmode'), PGHOST: server.hostname.replace(/^\[|\]$/g, ''), PGPORT: server.port || '5432', PGUSER: decodeURIComponent(server.username), PGPASSWORD: decodeURIComponent(server.password), PGDATABASE: decodeURIComponent(server.pathname.slice(1)) };
  const names = ['fresh', 'legacy', 'namespace', 'unknown', 'reference'].map(kind => 'collab_bootstrap_test_' + kind + '_' + randomUUID().replaceAll('-', ''));
  const query = (name, sql) => {
    const result = run('psql', ['-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql], { ...pg, PGDATABASE: name });
    assert.equal(result.status, 0, 'fixture SQL must succeed'); return result.stdout.trim();
  };
  const target = name => { const url = new URL(server); url.pathname = '/' + name; return { DATABASE_URL: url.href }; };
  const wrapper = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-bootstrap-ack-'));
  try {
    for (const name of names) assert.equal(run('createdb', [name], pg).status, 0, 'create isolated database');
    const [fresh, legacy, namespace, unknown, reference] = names;
    assert.equal(run(process.execPath, ['scripts/bootstrap-empty-database.mjs', '--empty-database-only'], { ...target(fresh), PGHOSTADDR: '127.0.0.2', PGHOST: 'ignored.example.test', PGPORT: '1', PGDATABASE: 'ignored' }).status, 0, 'bootstrap a truly empty target');
    for (const command of ['status', 'deploy']) assert.equal(run(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', command], target(fresh)).status, 0, 'native migration command succeeds after baseline');
    assert.equal(query(fresh, 'SELECT migration_name || \':\' || checksum FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name'), contract.migrations.map(row => row.name + ':' + row.sha256).join('\n'));
    assert.equal(run(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'diff', '--from-schema-datasource', 'prisma/schema.prisma', '--to-schema-datamodel', 'prisma/schema.prisma', '--exit-code'], target(fresh)).status, 0, 'bootstrapped database matches the complete current model');
    assert.equal(query(fresh, `SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_name IN ('AgentRegistration','AgentHandoff','AgentReceipt','AgentTransferOffer','GitConnection','GitConnectionActivity','IssueDeletionAudit')`), '7');
    assert.equal(query(fresh, `SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='AgentRegistration' AND column_name IN ('host','sessionId','watcher') AND is_nullable='YES'`), '3');
    assert.equal(query(fresh, `SELECT count(*) FROM pg_indexes WHERE schemaname='public' AND indexname='AgentRegistration_workspaceId_userId_host_sessionId_key'`), '1');
    assert.equal(query(fresh, `SELECT count(*) FROM pg_indexes WHERE schemaname='public' AND indexname IN ('AgentTransferOffer_acceptedHandoffId_key','AgentTransferOffer_workspaceId_senderId_requestId_key')`), '2');
    assert.equal(query(fresh, `SELECT count(*) FROM pg_constraint WHERE conname='AgentHandoff_supersededById_fkey' AND confdeltype='n'`), '1');
    assert.equal(query(fresh, `SELECT column_name || ':' || data_type || ':' || is_nullable FROM information_schema.columns WHERE table_schema='public' AND table_name='Issue' AND column_name IN ('deletedAt','deletedById') ORDER BY column_name`), 'deletedAt:timestamp without time zone:YES\ndeletedById:text:YES');
    assert.equal(query(fresh, `SELECT count(*) FROM pg_constraint WHERE conrelid='"Issue"'::regclass AND conname IN ('Issue_projectId_fkey','Issue_workspaceId_fkey') AND confdeltype='r'`), '2');
    assert.equal(query(fresh, `SELECT count(*) FROM pg_constraint WHERE conrelid='"IssueDeletionAudit"'::regclass AND contype='f'`), '0', 'durable audit snapshots must not cascade with entity deletion');
    assert.equal(query(fresh, `SELECT count(*) FROM pg_indexes WHERE schemaname='public' AND indexname IN ('Issue_projectId_deletedAt_idx','Issue_workspaceId_deletedAt_idx','IssueDeletionAudit_workspaceId_createdAt_idx','IssueDeletionAudit_issueId_createdAt_idx')`), '4');
    assert.equal(query(fresh, "SELECT count(*) FROM pg_constraint WHERE conname='ForgeExecutionAttempt_state_check' AND contype='c'"), '1');
    assert.equal(query(fresh, "SELECT count(*) FROM pg_constraint WHERE conname='ForgeExecutionAttempt_projectId_fkey' AND confdeltype='r'"), '1');
    assert.equal(query(fresh, "SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE c.relname='ForgeExecutionAttempt_active_issue_key' AND i.indisunique AND i.indpred IS NOT NULL"), '1');
    const catalog = contract.unmodeledCatalog;
    assert.equal(query(fresh, `SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_proc p ON p.oid=t.tgfoid WHERE n.nspname='public' AND c.relname='AgentHandoff' AND t.tgname='guard_pending_transfer_offer' AND p.proname='guard_pending_transfer_offer' AND NOT t.tgisinternal AND t.tgenabled='O'`), '1');
    for (const [name, table] of [['guard_transfer_managed_claim', 'AgentHandoff'], ['guard_transfer_worker_conversion', 'AgentRegistration'], ['serialize_pending_transfer_offer', 'AgentTransferOffer']]) {
      assert.equal(query(fresh, `SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_proc p ON p.oid=t.tgfoid WHERE n.nspname='public' AND c.relname='${table}' AND t.tgname='${name}' AND p.proname='${name}' AND NOT t.tgisinternal AND t.tgenabled='O'`), '1');
    }
    assert.equal(query(fresh, `SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE c.relname='AgentTransferOffer_one_pending_parent' AND i.indisunique AND i.indpred IS NOT NULL`), '1');
    assert.equal(run(process.execPath, [require.resolve('prisma/build/index.js'), 'db', 'push', '--skip-generate'], target(reference)).status, 0, 'build a separate migration reference');
    query(reference, 'DROP TABLE "AgentSeatRoom"; ALTER TABLE "AgentRunner" DROP COLUMN "kind"; DROP TABLE "AgentReviewRequest", "AgentTransferOffer", "ForgeExecutionAttempt", "AgentRun", "AgentSeat" CASCADE; ALTER TABLE "Version" DROP COLUMN "issueAccessInvalidated"; ALTER TABLE "ProjectStatus" DROP COLUMN "category"; ALTER TABLE "Project" DROP COLUMN "agentMode", DROP COLUMN "agentSwitchedAt"; ALTER TABLE "Issue" DROP COLUMN "agentRequestRole"; ALTER TABLE "AppToken" DROP COLUMN "tokenHash"');
    for (const name of ['20260924010000_forge_execution_attempt', '20260924130000_version_access_invalidation', '20261030000200_agent_transfer_offer', '20261031000100_transfer_worker_guard', '20261031000200_transfer_recipient_guard', '20261031000300_pending_offer_serialization', '20261107000100_agent_review_guard', '20261116000100_agent_seats', '20261116000200_app_token_hash', '20261126000100_seat_without_project', '20261212000200_company_runners', '20261214000100_workspace_search']) {
      assert.equal(run('psql', ['-X', '-v', 'ON_ERROR_STOP=1', '-f', path.join(root, 'prisma/migrations', name, 'migration.sql')], { ...pg, PGDATABASE: reference }).status, 0, 'apply the actual migration to the reference');
    }
    const reviewCatalog = `SELECT 'constraint:' || conname || ':' || pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='"AgentReviewRequest"'::regclass
      UNION ALL SELECT 'index:' || c.relname || ':' || pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_index i ON i.indexrelid=c.oid WHERE i.indrelid='"AgentReviewRequest"'::regclass
      UNION ALL SELECT 'trigger:' || t.tgname || ':' || pg_get_triggerdef(t.oid) FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgname IN ('guard_review_request','guard_pending_review_claim','guard_review_against_transfer','cancel_reviews_on_owner_delete')
      UNION ALL SELECT 'function:' || p.proname || ':' || pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname IN ('guard_review_request','guard_pending_review_claim','guard_review_against_transfer','cancel_reviews_on_owner_delete') ORDER BY 1`;
    assert.equal(query(fresh, reviewCatalog), query(reference, reviewCatalog), 'bootstrap review guards, constraints and indexes match the real migration');
    assert.equal(query(fresh, `SELECT count(*) FROM pg_constraint WHERE conrelid='"AgentReviewRequest"'::regclass AND contype='c'`), '10');
    const seatCatalog = `SELECT c.relname || ':' || i.indisunique::text || ':' || pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_index i ON i.indexrelid=c.oid WHERE i.indrelid IN ('"AgentSeat"'::regclass,'"AgentRun"'::regclass) ORDER BY 1`;
    assert.equal(query(reference, seatCatalog).split('\n').filter(line => / WHERE /.test(line)).length, 9, 'reference has five seat rules and four partial run search indexes');
    assert.equal(query(fresh, seatCatalog), query(reference, seatCatalog), 'bootstrap seat and run indexes match the real migration');
    const oldGuardNames = ['retain_version_access_invalidation', 'invalidate_child_version_access', 'invalidate_unlinked_version_access', 'invalidate_issue_version_access', 'invalidate_project_version_access', 'invalidate_status_version_access', 'guard_pending_transfer_offer', 'guard_transfer_managed_claim', 'guard_transfer_worker_conversion', 'serialize_pending_transfer_offer', 'clear_replaced_token_hash'];
    const oldGuards = oldGuardNames.map(name => `'${name}'`).join(',');
    const oldCatalog = `SELECT 'check:' || conname || ':' || convalidated::text || ':' || pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='"ForgeExecutionAttempt"'::regclass AND conname='ForgeExecutionAttempt_state_check'
      UNION ALL SELECT 'index:' || c.relname || ':' || i.indisvalid::text || ':' || i.indisready::text || ':' || pg_get_indexdef(c.oid) FROM pg_class c JOIN pg_index i ON i.indexrelid=c.oid WHERE c.relname IN ('ForgeExecutionAttempt_active_issue_key','AgentTransferOffer_one_pending_parent') AND i.indrelid IN ('"ForgeExecutionAttempt"'::regclass,'"AgentTransferOffer"'::regclass)
      UNION ALL SELECT 'trigger:' || t.tgname || ':' || t.tgenabled::text || ':' || pg_get_triggerdef(t.oid) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND NOT t.tgisinternal AND t.tgname IN (${oldGuards})
      UNION ALL SELECT 'function:' || p.proname || ':' || pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname IN (${oldGuards}) ORDER BY 1`;
    const migratedGuards = query(reference, oldCatalog);
    assert.equal(migratedGuards.split('\n').filter(line => /^(check|index|trigger|function):/.test(line)).length, 25, 'reference has the Ready, Version, transfer and token hash safeguards');
    assert.equal(query(fresh, oldCatalog), migratedGuards, 'bootstrap Ready, Version, transfer and token hash safeguards match full migrations');
    const guardTests = run(process.execPath, ['--test', '--test-concurrency=1', 'tests/integration/agent-review-guard-db.test.cjs'], { COLLAB_REVIEW_GUARD_TEST_DATABASE_URL: new URL(target(fresh).DATABASE_URL).href, COLLAB_REQUIRE_REVIEW_GUARD_DB: '1' });
    assert.equal(guardTests.status, 0, 'review guards enforce actual lifecycle and concurrency behavior after bootstrap');
    for (const { name, table } of catalog.versionFunctionsAndTriggers) {
      assert.equal(query(fresh, `SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='${name}' AND p.prorettype='trigger'::regtype`), '1');
      assert.equal(query(fresh, `SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_proc p ON p.oid=t.tgfoid WHERE n.nspname='public' AND c.relname='${table}' AND t.tgname='${name}' AND p.proname='${name}' AND NOT t.tgisinternal AND t.tgenabled='O'`), '1');
    }
    query(legacy, "CREATE TABLE sentinel (value text); INSERT INTO sentinel VALUES ('keep'); CREATE SCHEMA pgcustom; CREATE TABLE pgcustom.hidden (id int)");
    query(namespace, 'CREATE SCHEMA pgcustom; CREATE TABLE pgcustom.sentinel (id int)');
    const psql = run('which', ['psql'], {}).stdout.trim();
    assert.ok(path.isAbsolute(psql));
    fs.writeFileSync(path.join(wrapper, 'psql'), '#!' + process.execPath + '\nconst {spawnSync}=require("node:child_process");const r=spawnSync(' + JSON.stringify(psql) + ',process.argv.slice(2),{stdio:"inherit",env:process.env});process.exit(r.status===0?74:(r.status??1));\n', {mode:0o700});
    const lost = run(process.execPath, ['scripts/bootstrap-empty-database.mjs', '--empty-database-only'], { ...target(unknown), PATH: wrapper + path.delimiter + process.env.PATH });
    assert.equal(lost.status, 1); assert.match(lost.stderr, /outcome is unconfirmed/);
    assert.equal(query(unknown, "SELECT to_regclass('public.\"Project\"') IS NOT NULL"), 't');
    assert.equal(query(unknown, "SELECT to_regclass('public._prisma_migrations') IS NULL"), 't');
    for (const name of names) {
      const result = run(process.execPath, ['scripts/bootstrap-empty-database.mjs', '--empty-database-only'], target(name));
      assert.equal(result.status, 1); assert.match(result.stderr, /database is not empty/);
    }
    assert.equal(query(namespace, "SELECT count(*) FROM pg_tables WHERE schemaname IN ('public','pgcustom')"), '1');
    assert.equal(query(legacy, 'SELECT value FROM sentinel'), 'keep');
    assert.equal(query(legacy, "SELECT count(*) FROM pg_tables WHERE schemaname IN ('public','pgcustom')"), '2');
    assert.equal(query(legacy, "SELECT to_regclass('public._prisma_migrations') IS NULL"), 't');
    assert.equal(query(fresh, 'SELECT count(*) FROM "_prisma_migrations" WHERE finished_at IS NOT NULL'), String(contract.migrations.length));
  } finally {
    fs.rmSync(wrapper, {recursive:true,force:true});
    for (const name of names) assert.equal(run('dropdb', ['--if-exists', name], pg).status, 0, 'remove owned disposable database');
  }
});

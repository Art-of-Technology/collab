const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir, userInfo } = require('node:os');
const { join } = require('node:path');
const { execFileSync } = require('node:child_process');
const { PrismaClient, Prisma } = require('@prisma/client');
const { load } = require('../security/helpers.cjs');

// A disposable, socket-only PostgreSQL instance: never use DATABASE_URL or a shared database.
const directory = mkdtempSync(join(tmpdir(), 'collab-search-pg-'));
const bindir = execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim();
let started = false, prisma;
after(async () => {
  await prisma?.$disconnect();
  if (started) execFileSync(join(bindir, 'pg_ctl'), ['-D', join(directory, 'data'), '-m', 'immediate', '-w', 'stop'], { stdio: 'pipe' });
  rmSync(directory, { recursive: true, force: true });
});

test('lexical search executes against PostgreSQL: exact, full-text, fuzzy, isolation and bounded query inputs', async t => {
  execFileSync(join(bindir, 'initdb'), ['-D', join(directory, 'data'), '-A', 'trust', '--no-locale', '-E', 'UTF8'], { stdio: 'pipe' });
  execFileSync(join(bindir, 'pg_ctl'), ['-D', join(directory, 'data'), '-l', join(directory, 'server.log'),
    '-o', `-k ${directory} -c listen_addresses='' -c fsync=off -c timezone=Europe/London`, '-w', 'start'], { stdio: 'pipe' });
  started = true;
  const url = `postgresql://${encodeURIComponent(userInfo().username)}@localhost/postgres?host=${encodeURIComponent(directory)}`;
  prisma = new PrismaClient({ datasources: { db: { url } } });
  for (const statement of [
    'CREATE TABLE "Issue" (id text PRIMARY KEY, "issueKey" text, title text, description text, "workspaceId" text, "deletedAt" timestamp(3))',
    'CREATE TABLE "Note" (id text PRIMARY KEY, title text, content text)',
    'CREATE TABLE "BoardItemActivity" (id text PRIMARY KEY, "itemId" text, "workspaceId" text, action text, "fieldName" text, details text, "oldValue" text, "newValue" text)',
  ]) await prisma.$executeRawUnsafe(statement);
  const columns = await prisma.$queryRaw`SELECT table_name, column_name, data_type
    FROM information_schema.columns WHERE table_schema = 'public'`;
  for (const column of columns) {
    const model = Prisma.dmmf.datamodel.models.find(m => (m.dbName || m.name) === column.table_name);
    const field = model?.fields.find(f => (f.dbName || f.name) === column.column_name);
    const deletionTime = column.table_name === 'Issue' && column.column_name === 'deletedAt';
    assert.equal(field?.type, deletionTime ? 'DateTime' : 'String', `Reduced fixture must match generated schema: ${column.table_name}.${column.column_name}`);
    assert.equal(column.data_type, deletionTime ? 'timestamp without time zone' : 'text');
    if (deletionTime) assert.equal(field.isRequired, false);
  }
  for (const statement of [
    `CREATE TABLE "Workspace" (id text PRIMARY KEY, name text, slug text, description text, "logoUrl" text,
      "createdAt" timestamp DEFAULT now(), "updatedAt" timestamp DEFAULT now(), "ownerId" text,
      "dockEnabled" boolean DEFAULT true, "timeTrackingEnabled" boolean DEFAULT true,
      "issueTemplatesEnforced" boolean DEFAULT false, "autoSeats" boolean DEFAULT false, "autoSeatsDay" date, "autoSeatsCount" integer DEFAULT 0)`,
    'CREATE TABLE "WorkspaceMember" (id text PRIMARY KEY, "userId" text, "workspaceId" text, status boolean, "updatedAt" timestamp DEFAULT now())',
    'CREATE TABLE "Project" (id text PRIMARY KEY, "workspaceId" text)',
    'CREATE TABLE "ProjectStatus" (id text PRIMARY KEY, name text, "projectId" text)',
    `ALTER TABLE "Issue" ADD "projectId" text, ADD "statusId" text, ADD "statusValue" text,
      ADD status text, ADD "assigneeId" text, ADD "updatedAt" timestamp DEFAULT '2020-01-01'`,
    `ALTER TABLE "BoardItemActivity" ADD "projectId" text, ADD "itemType" text DEFAULT 'ISSUE',
      ADD "createdAt" timestamp DEFAULT '2020-01-01'`,
    `ALTER TABLE "Note" ADD "workspaceId" text DEFAULT 'w', ADD "projectId" text, ADD "authorId" text DEFAULT 'alice',
      ADD "folderId" text, ADD "expiresAt" timestamp, ADD "isRestricted" boolean DEFAULT false,
      ADD "isEncrypted" boolean DEFAULT false, ADD scope text DEFAULT 'WORKSPACE', ADD type text DEFAULT 'GENERAL',
      ADD "updatedAt" timestamp DEFAULT '2020-01-01'`,
    'CREATE TABLE "ContextFolder" (id text, "deletedAt" timestamp)',
    'CREATE TABLE "NoteShare" ("noteId" text, "userId" text)',
    'CREATE TABLE "AgentSeat" (id text PRIMARY KEY, "userId" text, "workspaceId" text, "projectId" text, "retiredAt" timestamp)',
    'CREATE TABLE "IssueComment" (id text, "parentId" text, "issueId" text, content text, "updatedAt" timestamp DEFAULT now())',
    'CREATE TABLE "AgentRun" (id text PRIMARY KEY, "workspaceId" text, "issueId" text, state text, note text, "endedAt" timestamp)',
    "ALTER TABLE \"Issue\" ALTER COLUMN \"projectId\" SET DEFAULT 'initial'",
  ]) await prisma.$executeRawUnsafe(statement);
  await prisma.$executeRaw`INSERT INTO "Workspace" (id, "ownerId") VALUES ('w','alice')`;
  await prisma.$executeRaw`INSERT INTO "Project" VALUES ('initial','w')`;
  await prisma.$executeRaw`INSERT INTO "Issue" (id, "issueKey", title, description, "workspaceId") VALUES
    ('login', 'APP-42', 'Authentication failure', 'Users cannot log in after password reset', 'w'),
    ('deploy', 'APP-43', 'Deployment pipeline stalled', 'Build awaits approval from release owner', 'w'),
    ('quoted', 'APP-44', 'The deployment pipeline requires authentication', 'Related work', 'w'),
    ('foreign', 'SECRET-1', 'Authentication private customer', 'Never return this record', 'foreign')`;
  await prisma.$executeRaw`INSERT INTO "Note" VALUES ('guide', 'Authentication guide', '<p>Reset password using the login screen.</p>')`;
  await prisma.$executeRaw`INSERT INTO "BoardItemActivity" VALUES
    ('activity', 'deploy', 'w', 'UPDATED', 'status', 'Deployment unblocked', 'BLOCKED', 'IN_PROGRESS'),
    ('orphan', 'missing', 'w', 'UPDATED', 'status', 'Deployment orphan', '', ''),
    ('mismatch', 'foreign', 'w', 'UPDATED', 'status', 'Authentication foreign mismatch', '', '')`;
  const queryModule = load('src/lib/agent-search-query.ts', { zod: require('zod') }, { Buffer });
  const lexical = load('src/lib/agent-search-lexical.ts', { '@/lib/prisma': { prisma } });
  const scope = { workspaceId: 'w', userId: 'alice', allowedProjects: null, types: ['issue', 'note', 'activity'], filters: {} };
  const search = (query, mode) => lexical.searchLexical(queryModule.searchQuerySchema.parse({ query, mode }), scope);
  const ids = rows => Array.from(rows, r => r.id);

  await t.test('exact keys are case-insensitive and prioritize the identifier', async () => {
    for (const mode of ['exact', 'keyword', 'hybrid', 'fuzzy']) {
      const result = await search('app-42', mode);
      assert.equal(result[0].id, 'login'); assert.equal(result[0].exactIdentifier, true); assert.equal(result[0].matchType, 'exact');
    }
    assert.deepEqual(ids(await search('deployment pipeline', 'exact')), ['deploy', 'quoted']);
  });
  await t.test('full-text matches words, phrases and OR while excluding unauthorized IDs', async () => {
    assert.deepEqual(ids(await search('authentication', 'keyword')).sort(), ['guide', 'login', 'quoted']);
    assert.deepEqual(ids(await search('password reset', 'keyword')).sort(), ['guide', 'login']);
    assert.deepEqual(ids(await search('"deployment pipeline"', 'keyword')).sort(), ['deploy', 'quoted']);
    const alternatives = ids(await search('authentication OR unblocked', 'keyword'));
    assert.ok(alternatives.includes('activity')); assert.ok(alternatives.includes('login'));
    for (const id of ['foreign', 'orphan', 'mismatch']) assert.equal(alternatives.includes(id), false);
  });
  await t.test('fuzzy handles misspellings that keyword search misses', async () => {
    assert.deepEqual(ids(await search('authentcation', 'keyword')), []);
    const rows = await search('authentcation', 'fuzzy');
    assert.ok(ids(rows).includes('login')); assert.ok(ids(rows).includes('guide'));
    assert.ok(rows.every(r => r.matchType === 'fuzzy'));
  });
  await t.test('user input remains a value, including SQL punctuation and empty lexemes', async () => {
    assert.deepEqual(ids(await search("'; DROP TABLE \"Issue\"; --", 'exact')), []);
    assert.deepEqual(ids(await search('!!!', 'keyword')), []);
    assert.equal((await prisma.$queryRaw`SELECT count(*)::int AS n FROM "Issue"`)[0].n, 4);
  });
  await t.test('Trash excludes issues and their activity in every lexical mode; Restore returns both', async () => {
    for (const mode of ['exact', 'keyword', 'semantic', 'hybrid', 'fuzzy']) {
      const visible = ids(await search('deployment', mode));
      assert.ok(visible.includes('deploy'));
      assert.ok(visible.includes('activity'));
      try {
        await prisma.$executeRaw`UPDATE "Issue" SET "deletedAt" = CURRENT_TIMESTAMP WHERE id = 'deploy'`;
        const trashed = ids(await search('deployment', mode));
        assert.equal(trashed.includes('deploy'), false);
        assert.equal(trashed.includes('activity'), false);
        assert.ok(trashed.includes('quoted'));
        assert.deepEqual(ids(await search('APP-43', mode)), []);
        assert.deepEqual(ids(await search('activity', mode)), []);
      } finally {
        await prisma.$executeRaw`UPDATE "Issue" SET "deletedAt" = NULL WHERE id = 'deploy'`;
      }
      assert.deepEqual(ids(await search('deployment', mode)), visible);
    }
  });
  await t.test('oversized title hits outrank ordinary body hits in keyword and hybrid', async () => {
    await prisma.$executeRaw`INSERT INTO "Issue" (id,title,description,"workspaceId") VALUES
      ('longtitle','weightprobe',repeat('unrelated ',4000),'w'), ('shortbody','other','weightprobe','w')`;
    for (const mode of ['keyword', 'hybrid']) {
      const ranked = await search('weightprobe', mode);
      assert.deepEqual(ids(ranked), ['longtitle', 'shortbody']);
      assert.ok(ranked[0].score > ranked[1].score);
    }
  });
  await prisma.$executeRaw`INSERT INTO "Issue" (id,title,description,"workspaceId") VALUES
    ('adjacent','other',repeat('echo ',300) || 'tailmarker','w'),
    ('separated','other',repeat('echo ',300) || 'gap tailmarker','w')`;
  await t.test('short bodies match a quoted phrase after 256 repetitions only when adjacent', async () => {
    assert.deepEqual(ids(await search('"echo tailmarker"', 'keyword')), ['adjacent']);
    // Hybrid's typo ranking ignores phrases; the phrase still decides what keyword ranking found.
    assert.deepEqual(ids((await search('unblocked OR "echo tailmarker"', 'hybrid')).filter(r => r.methods.includes('keyword'))).sort(), ['activity', 'adjacent']);
  });
  await t.test('short bodies enforce quoted exclusions after 256 repetitions', async () => {
    assert.deepEqual(ids(await search('tailmarker -"echo tailmarker"', 'keyword')), ['separated']);
    const negativeOnly = ids(await search('-"echo tailmarker"', 'keyword'));
    assert.ok(negativeOnly.includes('separated'));
    assert.ok(!negativeOnly.includes('adjacent'));
  });
  await prisma.$executeRaw`DELETE FROM "Issue" WHERE id IN ('adjacent', 'separated')`;
  await t.test('overflow phrases ignore long separators for matches and exclusions', async () => {
    await prisma.$executeRaw`INSERT INTO "Issue" (id,title,description,"workspaceId") VALUES
      ('spaced','other',repeat(' ',7000) || 'gapalpha' || repeat(' ',6000) || 'gapbeta' || repeat(' ',20000),'w'),
      ('across','other',repeat('filler ',126) || 'gapalpha gapbeta' || repeat(' ',31000),'w'),
      ('apart','other','gapalpha unrelated gapbeta' || repeat(' ',31000),'w')`;
    for (const query of ['"gapalpha gapbeta"', 'gapalpha -"gapalpha gapbeta"']) {
      const expected = await prisma.$queryRaw`SELECT id FROM "Issue" WHERE id IN ('spaced', 'across', 'apart')
        AND to_tsvector('simple', description) @@ websearch_to_tsquery('simple', ${query})`;
      assert.deepEqual(ids(await search(query, 'keyword')).sort(), ids(expected).sort(), query);
    }
    await prisma.$executeRaw`DELETE FROM "Issue" WHERE id IN ('spaced', 'across', 'apart')`;
  });
  await t.test('overflow spans retain comma-separated words and exclusions', async () => {
    await prisma.$executeRaw`INSERT INTO "Issue" (id,title,description,"workspaceId") VALUES
      ('punct','other',repeat('ordinary,',4000) || 'tailprobe,' || repeat('ordinary,',1000),'w')`;
    assert.deepEqual(ids(await search('tailprobe', 'keyword')), ['punct']);
    assert.deepEqual(ids(await search('ordinary -tailprobe', 'keyword')), []);
    await prisma.$executeRaw`DELETE FROM "Issue" WHERE id IN ('punct', 'longtitle', 'shortbody')`;
  });
  await t.test('record local query timings on a 2500-issue corpus without treating them as live CLI latency', async () => {
    await prisma.$executeRaw`INSERT INTO "Issue" (id, "issueKey", title, description, "workspaceId")
      SELECT 'fixture-' || n, 'SAMPLE-' || n, 'Routine task ' || n,
        'A routine project task with an owner and progress update.', 'w'
      FROM generate_series(1, 2497) AS n`;
    const timings = {};
    for (const mode of ['keyword', 'fuzzy']) {
      const samples = [];
      for (let i = 0; i < 5; i++) {
        const start = performance.now();
        const result = await search(mode === 'fuzzy' ? 'authentcation' : 'authentication', mode);
        samples.push(performance.now() - start);
        assert.ok(ids(result).includes('login'));
        assert.equal(ids(result).includes('foreign'), false);
      }
      samples.sort((a, b) => a - b);
      timings[mode] = { p50Ms: samples[2], maxMs: samples[4] };
    }
    t.diagnostic(JSON.stringify({ benchmark: 'local_postgres_lexical_only', issueCount: 2500, samples: 5, timings,
      limits: 'Synthetic corpus; excludes auth, HTTP, CLI and providers. Full CLI comparison is a separate acceptance step.' }));
  });
  await prisma.$executeRaw`INSERT INTO "Issue" (id, "issueKey", title, description, "workspaceId")
    SELECT CASE WHEN n = 50000 THEN 'needle' ELSE 'large-issue-' || n END, 'LARGE-' || n,
      CASE WHEN n = 1 THEN 'needle' ELSE 'Routine task' END, '', 'w'
    FROM generate_series(1, 50000) AS n`;
  await prisma.$executeRaw`INSERT INTO "Note"
    SELECT CASE WHEN n = 50000 THEN 'needle' ELSE 'large-note-' || n END,
      CASE WHEN n = 1 THEN 'needle' ELSE 'Routine note' END, ''
    FROM generate_series(1, 50000) AS n`;
  await prisma.$executeRaw`INSERT INTO "BoardItemActivity"
    SELECT CASE WHEN n = 50000 THEN 'needle' ELSE 'large-activity-' || n END, 'login', 'w',
      CASE WHEN n = 1 THEN 'needle' ELSE 'UPDATED' END, 'status', '', '', ''
    FROM generate_series(1, 50000) AS n`;
  for (const type of ['issue', 'note', 'activity']) {
    await t.test(`all lexical modes accept 50000 ${type} IDs with exact-first global ranking`, async () => {
      for (const mode of ['exact', 'keyword', 'semantic', 'hybrid', 'fuzzy']) {
        const result = await lexical.searchLexical(queryModule.searchQuerySchema.parse({ query: 'needle', mode }), { ...scope, types: [type] });
        assert.deepEqual(ids(result), ['needle', `large-${type}-1`]);
        assert.equal(result[0].exactIdentifier, true);
        assert.ok(result.every(row => row.type === type));
      }
    });
  }
  await t.test('combined lexical scopes above the bind limit preserve cross-type ordering', async () => {
    const result = await lexical.searchLexical(queryModule.searchQuerySchema.parse({ query: 'needle' }), scope);
    assert.equal(result.length, 6);
    // Hybrid orders the three exact IDs by their fused ranks (CLB-1565); all three lead.
    assert.deepEqual(Array.from(result.slice(0, 3), row => [row.id, row.type]).sort(),
      [['needle', 'activity'], ['needle', 'issue'], ['needle', 'note']]);
    assert.ok(result.slice(0, 3).every(row => row.exactIdentifier));
    assert.ok(result.slice(3).every(row => !row.exactIdentifier));
  });

  await t.test('activity search and hydration accept 50000 authorized parents across projects', async () => {
    await prisma.$executeRaw`INSERT INTO "Workspace" (id, name, slug, "ownerId")
      VALUES ('activity-w', 'Team', 'team', 'bob'), ('foreign-w', 'Foreign', 'foreign', 'eve')`;
    await prisma.$executeRaw`INSERT INTO "WorkspaceMember" (id, "userId", "workspaceId", status) VALUES ('member', 'alice', 'activity-w', true)`;
    await prisma.$executeRaw`INSERT INTO "Project" VALUES ('p1', 'activity-w'), ('p2', 'activity-w'), ('foreign-p', 'foreign-w')`;
    await prisma.$executeRaw`INSERT INTO "ProjectStatus" VALUES ('todo', 'TODO', 'p1'), ('done', 'DONE', 'p1'), ('foreign-status', 'TODO', 'foreign-p')`;
    await prisma.$executeRaw`INSERT INTO "Issue" (id, title, "issueKey", "workspaceId", "projectId", status, "statusId", "assigneeId")
      SELECT 'parent-' || n, 'Parent', 'P-' || n, 'activity-w', CASE WHEN n <= 25000 THEN 'p1' ELSE 'p2' END,
        'TODO', 'todo', 'alice' FROM generate_series(1, 50000) AS n`;
    await prisma.$executeRaw`INSERT INTO "Issue" (id, title, "workspaceId", "projectId", status, "statusId", "assigneeId") VALUES
      ('foreign-parent', 'Foreign', 'foreign-w', 'foreign-p', 'TODO', null, 'alice'),
      ('bad-project-parent', 'Foreign project', 'activity-w', 'foreign-p', 'TODO', null, 'alice'),
      ('bad-status-parent', 'Foreign status', 'activity-w', 'p1', 'TODO', 'foreign-status', 'alice')`;
    await prisma.$executeRaw`INSERT INTO "BoardItemActivity" (id, "itemId", "workspaceId", "projectId", action, details, "createdAt") VALUES
      ('release', 'parent-50000', 'activity-w', 'p2', 'UPDATED', 'Release exact', '2026-10-01'),
      ('first-release', 'parent-1', 'activity-w', null, 'UPDATED', 'Release update', '2026-10-01'),
      ('foreign-release', 'foreign-parent', 'activity-w', 'foreign-p', 'UPDATED', 'Release private', '2026-10-01'),
      ('bad-project-release', 'bad-project-parent', 'activity-w', 'foreign-p', 'UPDATED', 'Release private', '2026-10-01'),
      ('bad-status-release', 'bad-status-parent', 'activity-w', 'p1', 'UPDATED', 'Release private', '2026-10-01'),
      ('orphan-release', 'missing', 'activity-w', null, 'UPDATED', 'Release deleted', '2026-10-01'),
      ('mismatched-release', 'parent-1', 'activity-w', 'p2', 'UPDATED', 'Release mismatch', '2026-10-01'),
      ('future-release', 'parent-1', 'activity-w', 'p1', 'UPDATED', 'Release future', '2030-01-01')`;
    await prisma.$executeRaw`INSERT INTO "BoardItemActivity" (id, "itemId", "workspaceId", "projectId", action, details)
      SELECT 'old-release-' || n, 'parent-1', 'activity-w', 'p1', 'UPDATED', 'Release old'
      FROM generate_series(1, 50001) AS n`;
    const finder = load('src/lib/issue-finder.ts', { '@/lib/prisma': { prisma },
      '@/lib/shared-issue-key-utils': load('src/lib/shared-issue-key-utils.ts') });
    const access = load('src/lib/secrets/access.ts', { '@/lib/prisma': { prisma }, '@/lib/issue-finder': finder });
    let beforeHydrate;
    const service = load('src/lib/agent-search.ts', {
      '@/lib/prisma': { prisma }, '@/lib/issue-finder': finder, '@/lib/secrets/access': access,
      '@/lib/oauth-scopes': load('src/lib/oauth-scopes.ts'), '@/lib/html-sanitizer': { stripHtmlToPlainText: text => text },
      './agent-search-query': queryModule,
      './agent-search-lexical': { searchLexical: async (...args) => {
        const result = await lexical.searchLexical(...args);
        if (beforeHydrate) await beforeHydrate();
        return result;
      } },
      './agent-search-vectors': { searchVectors: () => { throw new Error('Unexpected vector request'); } },
    }, { Buffer });
    const context = { user: { id: 'alice' }, workspace: { id: 'activity-w', slug: 'team' }, token: { scopes: ['issues:read'] } };
    const query = queryModule.searchQuerySchema.parse({ query: 'release', type: 'activity', mode: 'keyword', status: 'TODO',
      assigneeId: 'alice', after: '2026-10-01T00:00:00Z', before: '2026-10-01T00:00:00Z', limit: 1 });
    const first = await service.searchProjectContent(context, query);
    assert.deepEqual(ids(first.results), ['release']);
    assert.equal(first.results[0].issueId, 'parent-50000');
    assert.equal(first.results[0].projectId, 'p2');
    assert.equal(first.pagination.nextOffset, 1);
    const second = await service.searchProjectContent(context, { ...query, offset: 1 });
    assert.deepEqual(ids(second.results), ['first-release']);
    assert.equal(second.results[0].projectId, 'p1');
    assert.equal(second.pagination.nextOffset, null);
    assert.deepEqual(ids((await service.searchProjectContent(context, { ...query, projectId: 'p1' })).results), ['first-release']);
    beforeHydrate = () => prisma.issue.update({ where: { id: 'parent-50000' }, data: { statusId: 'done' }, select: { id: true } });
    assert.deepEqual(ids((await service.searchProjectContent(context, query)).results), ['first-release']);
    beforeHydrate = () => prisma.workspaceMember.update({ where: { id: 'member' }, data: { status: false }, select: { id: true } });
    await assert.rejects(service.searchProjectContent(context, query), error => error.code === 'workspace_access_denied');
    beforeHydrate = null;
    await prisma.workspaceMember.update({ where: { id: 'member' }, data: { status: true }, select: { id: true } });
    const deep = queryModule.searchQuerySchema.parse({ ...query, after: undefined, before: undefined, offset: 50001 });
    assert.equal((await service.searchProjectContent(context, deep)).results.length, 1);
  });

});

test('indexed workspace search', async t => {
  const { seed, services, queryCases, expectedIds, workload, checkedSearch, concurrency, measure, recordCounts } = require('./workspace-fixture.cjs');
  const db = await seed();
  t.after(() => db.stop());
  db.psql(require('node:fs').readFileSync('prisma/migrations/20261214000100_workspace_search/migration.sql', 'utf8'));
  db.psql('ANALYZE');
  const reads = [];
  const client = db.prisma.$extends({ query: { $allOperations: async ({ args, query }) => {
    const result = await query(args);
    if (Array.isArray(result)) reads.push(result.length);
    return result;
  } } });
  const { search } = services(client);
  const ids = page => Array.from(page.results, r => r.id);
  await t.test('Given 60000 readable rows, when querying a keyword near the end, then return the hit without scope_too_large or a full ID list', async () => {
    assert.deepEqual(ids(await search({ query: queryCases.late, mode: 'keyword' })), expectedIds.late);
    assert.ok(reads.length > 0 && Math.max(...reads) <= 21);
    assert.deepEqual(ids(await search({ query: 'hiddenprobe', mode: 'keyword' })), []);
  });
  await t.test('Given the original CLB-500 query, when measuring keyword and unconfigured hybrid, then meet the CLB-1561 threshold with zero timeouts', async () => {
    for (const request of workload.filter(r => ['keyword', 'hybrid', 'fuzzy'].includes(r.mode))) {
      const run = () => checkedSearch(search, request);
      await run();
      if (process.env.WORKSPACE_BENCHMARK !== '1') continue;
      for (const width of concurrency) for (const phase of ['cold', 'warm']) {
        const stats = await measure(width, phase, () => client.$disconnect(), run);
        t.diagnostic(JSON.stringify({ mode: request.mode, width, phase, ...stats }));
        assert.equal(stats.timeouts, 0);
        assert.equal(stats.meetsTarget, true);
      }
    }
  });
  await t.test('Given filters and a fixed corpus, when following nextOffset across shortened pages, then no duplicate or skipped hit appears', async () => {
    const seen = [];
    let offset = 0;
    do {
      const page = await search({ query: 'company pool OR (zebralantern -UPDATED)', mode: 'keyword', after: '2025-01-01T00:00:00Z', before: '2026-01-01T00:00:00Z',
        offset, limit: 5, maxTokens: 1024 });
      if (offset === 0) assert.equal(page.metadata.budget.truncated, true);
      assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 1024);
      seen.push(...ids(page));
      assert.ok(page.pagination.nextOffset === null || page.pagination.nextOffset === seen.length && seen.length > offset);
      offset = page.pagination.nextOffset;
    } while (offset !== null);
    assert.deepEqual(seen, expectedIds.correct);
  });
  await t.test('Given a budget too small for one hit, when serializing, then return budget_too_small', async () => {
    await assert.rejects(search({ query: queryCases.late, mode: 'keyword', maxTokens: 1024 }),
      err => err.code === 'budget_too_small' && err.status === 422);
  });
  await t.test('Given an unverified large vector scope, when retrieving hybrid, then use labelled keyword fallback and never claim ready', async () => {
    const control = await search({ query: queryCases.phrase, after: '2026-01-01T00:00:00Z', mode: 'hybrid' }, 'timeout');
    assert.equal(control.metadata.fallback.reason, 'provider_timeout');
    assert.equal(control.metadata.vectorCoverage.total, 616);
    const page = await search({ query: queryCases.late, mode: 'hybrid' }, 'timeout');
    assert.deepEqual(ids(page), expectedIds.late);
    assert.equal(page.mode, 'keyword');
    assert.equal(page.metadata.fallback.reason, 'vector_scope_too_large');
    const coverage = page.metadata.vectorCoverage;
    assert.equal(coverage.total, recordCounts.issue + recordCounts.note + recordCounts.issueActivity);
    assert.equal(coverage.status, 'unavailable');
    assert.equal(coverage.checked, 0);
    assert.equal(coverage.ready, null);
    await assert.rejects(search({ query: queryCases.late, mode: 'semantic' }, 'timeout'), err => err.code === 'semantic_unavailable');
  });
  await t.test('overflow rows match across the index boundary and distant spans, with whole-row exclusions', async () => {
    db.psql(`UPDATE "Issue" SET description = repeat(' ',8190) || 'boundaryhit ' || repeat('ordinary ',5000) || 'tailhit endword'
      WHERE id = 'i8'`);
    for (const [mode, query, expected] of [
      ['exact', 'boundaryhit', ['i8']], ['keyword', 'boundaryhit "tailhit endword"', ['i8']],
      ['keyword', 'boundaryhit -"tailhit endword"', []], ['keyword', 'missingprobe OR tailhit', ['i8']],
    ]) assert.deepEqual(ids(await search({ mode, type: 'issue', query })), expected);
  });
  await t.test('overflow phrases include occurrences past the tsvector per-word position limit', async () => {
    db.psql(`UPDATE "Issue" SET description = repeat('echo ',1800) || 'tailmarker' WHERE id = 'i8'`);
    for (const [query, expected] of [['"echo tailmarker"', ['i8']], ['tailmarker -"echo tailmarker"', []]]) {
      assert.deepEqual(ids(await search({ mode: 'keyword', type: 'issue', query })), expected, query);
    }
  });
  await t.test('workspace keyword and hybrid avoid timeouts with many oversized issues and activity revisions', async () => {
    // Include long revision histories as well as a tail-only mixed-case hit.
    db.psql(`UPDATE "Issue" SET description = repeat('ordinary report ', 2500) ||
        CASE WHEN id = 'i163' THEN repeat('more ', 7900) || 'RareBeacon' ELSE '' END
      WHERE id IN (SELECT 'i'||n FROM generate_series(1,163) n);
      UPDATE "BoardItemActivity" SET "oldValue" = repeat('previous description ', 1800)
      WHERE id IN (SELECT 'a'||lpad(n::text,5,'0') FROM generate_series(1,500) n);
      ANALYZE;`);
    for (const [mode, query, expected, limit] of [
      ['keyword', 'rarebeacon', ['i163'], 5], ['hybrid', queryCases.phrase, expectedIds.phrase, 5],
      ['keyword', queryCases.key, expectedIds.key, 1],
    ]) {
      const start = performance.now();
      assert.deepEqual(ids(await search({ mode, query, limit })), expected);
      const elapsed = performance.now() - start;
      t.diagnostic(`Oversized workspace ${mode} (${query}) took ${elapsed.toFixed(1)} ms`);
      assert.ok(elapsed < 4000, `${mode} took ${elapsed} ms`);
    }
  });
  await t.test('project seat restricts ranking and counts across all types, including shared and trashed Notes', async () => {
    await db.prisma.agentSeat.create({ data: { id: 'seat', name: 'Reader', userId: 'reader', workspaceId: 'w', projectId: 'p1', role: 'developer' } });
    await db.prisma.contextFolder.create({ data: { id: 'folder', name: 'Trash', workspaceId: 'w', createdById: 'owner', deletedAt: new Date() } });
    await db.prisma.note.update({ where: { id: 'n1' }, data: { isRestricted: true } });
    await db.prisma.noteShare.create({ data: { noteId: 'n1', userId: 'reader', sharedBy: 'owner' } });
    await db.prisma.note.update({ where: { id: 'n4' }, data: { folderId: 'folder' } });
    const page = await search({ mode: 'hybrid', query: 'Orbit decision OR zebralantern' });
    assert.deepEqual(ids(page).sort(), ['i7', 'n1']);
    assert.equal(page.metadata.vectorCoverage.total, 57000 / 3 - 1);
    await assert.rejects(search({ query: 'Orbit', projectId: 'p2' }), err => err.status === 404);
  });
});

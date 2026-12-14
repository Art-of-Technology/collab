const assert = require('node:assert/strict');
const { Prisma } = require('@prisma/client');
const { seatsDatabase } = require('../agents/seats-db.cjs');
const { load } = require('../security/helpers.cjs');

const recordCounts = { issue: 6000, note: 600, issueActivity: 50400, issueComment: 2000, agentRun: 1000 };
const queryCases = {
  phrase: 'Missing credentials version changelog', key: 'STECH-907', secondKey: 'CLB-500',
  hash: '0123456789abcdef0123456789abcdef01234567', path: 'src/lib/agent-search.ts',
  correct: 'company pool', typo: 'comapny pool', late: 'zebralantern', absent: 'unfindablequasar',
};
const topFive = ['i10', 'i11', 'i12', 'i13', 'i14'];
const expectedIds = {
  phrase: ['i1'], key: ['i2'], secondKey: ['i1'], hash: ['i3'], path: ['i4'],
  correct: topFive, typo: topFive, late: ['a50400'], absent: [],
};
const accessMatrix = [
  { type: 'issue', denied: ['foreign', 'trash'] },
  { type: 'activity', denied: ['orphan', 'mismatch', 'deleted', 'comment', 'run'] },
  { type: 'note', denied: ['restricted', 'expired', 'encrypted', 'personal', 'shared', 'credentials', 'api_keys', 'env_vars'] },
  { caller: 'workspace', projects: ['p1', 'p2', 'p3'] },
  { caller: 'project', projects: ['p1'] },
  { caller: 'revoked', status: 403 },
  { caller: 'missing scope', status: 403 },
];
const related = { issueId: 'i7', query: 'Orbit decision', ids: ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'], local: ['n1', 'n4'] };
const controlAfter = '2026-01-01T00:00:00Z';
const concurrency = [1, 4];
const p95Ms = 1000;
const workload = ['exact', 'keyword', 'fuzzy', 'hybrid', 'semantic'].map(mode => ({
  mode, query: mode === 'fuzzy' ? queryCases.typo : queryCases.phrase, limit: 5,
}));

// Always create a fresh socket-only cluster. No caller-supplied connection or shared state.
async function seed() {
  const db = await seatsDatabase();
  const { prisma } = db;
  try {
    await prisma.user.createMany({ data: ['owner', 'reader'].map(id => ({ id, name: id, email: id + '@example.test' })) });
    for (const id of ['w', 'foreign']) {
      await prisma.workspace.create({ data: { id, name: id, slug: id, ownerId: 'owner' } });
    }
    await prisma.workspaceMember.create({ data: { workspaceId: 'w', userId: 'reader' } });
    await prisma.project.createMany({ data: ['CLB', 'STECH', 'OTHER', 'OUT'].map((issuePrefix, i) => ({
      id: 'p' + (i + 1), workspaceId: i === 3 ? 'foreign' : 'w', name: issuePrefix, slug: issuePrefix, issuePrefix,
    })) });
    db.psql(`
      INSERT INTO "Issue" (id, "workspaceId", "projectId", "issueKey", title, description, "updatedAt")
      SELECT 'i'||n, 'w', 'p'||(1+(n-1)%3),
        CASE n WHEN 1 THEN 'CLB-500' WHEN 2 THEN 'STECH-907' ELSE
          (ARRAY['CLB','STECH','OTHER'])[1+(n-1)%3]||'-'||(10000+n) END,
        CASE WHEN n BETWEEN 10 AND 14 THEN 'company pool'
          WHEN n=1 THEN 'Missing credentials version changelog'
          WHEN n=3 THEN '0123456789abcdef0123456789abcdef01234567'
          WHEN n=4 THEN 'src/lib/agent-search.ts'
          WHEN n=7 THEN 'Orbit decision' ELSE 'Routine task '||n END,
        CASE WHEN n=7 THEN 'Orbit decision' ELSE 'Review pending' END,
        CASE WHEN n<=15 THEN DATE '2026-01-01' ELSE DATE '2025-01-01' END
      FROM generate_series(1,6000) n;
      INSERT INTO "Note" (id,title,content,"authorId","workspaceId","projectId",scope,"updatedAt")
      SELECT 'n'||n, CASE WHEN n<=6 THEN 'Orbit decision' ELSE 'Memo '||n END,
        '<p>Review pending</p>', 'owner','w','p'||(1+(n-1)%3),'PROJECT','2026-01-01'
      FROM generate_series(1,600) n;
      INSERT INTO "BoardItemActivity" (id, "itemId", "workspaceId", "projectId", "userId", action, "newValue", "createdAt")
      SELECT 'a'||lpad(n::text,5,'0'),'i'||(1+(n-1)%6000),'w','p'||(1+(n-1)%3),'owner','UPDATED',
        repeat('Routine project update. ',170) || CASE WHEN n=50400 THEN 'zebralantern' ELSE '' END,
        CASE WHEN n=50400 THEN DATE '2026-01-01' ELSE DATE '2025-01-01' END
      FROM generate_series(1,50400) n;
      INSERT INTO "IssueComment" (id,"issueId","authorId",content,"parentId","updatedAt")
      SELECT 'c'||n,'i'||(1+(n-1)%1000),'owner',CASE WHEN n<=1000 THEN 'Discussion' ELSE 'Response' END,
        CASE WHEN n>1000 THEN 'c'||(n-1000) END,'2026-01-01' FROM generate_series(1,2000) n;
      INSERT INTO "AgentRun" (id,"issueId","userId","workspaceId",runner,generation,state,note,"startedAt","endedAt")
      SELECT 'r'||n,'i'||n,'reader','w','local','g'||n,'finished','Handoff complete','2026-01-02','2026-01-03'
      FROM generate_series(1,1000) n;
      INSERT INTO "Issue" (id,"workspaceId","projectId",title,"deletedAt","updatedAt") VALUES
        ('hidden-foreign','foreign','p4','hiddenprobe',null,'2026-01-01'),
        ('hidden-trash','w','p1','hiddenprobe','2026-01-02','2026-01-01');
      INSERT INTO "BoardItemActivity" (id,"itemId","workspaceId","projectId","userId",action) VALUES
        ('hidden-orphan','missing','w','p1','owner','hiddenprobe'),
        ('hidden-mismatch','i1','w','p2','owner','hiddenprobe'),
        ('hidden-deleted','hidden-trash','w','p1','owner','hiddenprobe');
      INSERT INTO "IssueComment" (id,"issueId","authorId",content,"updatedAt")
        VALUES ('hidden-comment','hidden-trash','owner','hiddenprobe','2026-01-01');
      INSERT INTO "AgentRun" (id,"issueId","userId","workspaceId",runner,generation,state,note,"endedAt")
        VALUES ('hidden-run','hidden-trash','reader','w','local','hidden','finished','hiddenprobe','2026-01-03');
    `);
    await prisma.note.createMany({ data: [
      { isRestricted: true }, { expiresAt: new Date('2020-01-01') }, { isEncrypted: true },
      { scope: 'PERSONAL' }, { scope: 'SHARED' }, { type: 'CREDENTIALS' }, { type: 'API_KEYS' }, { type: 'ENV_VARS' },
    ].map((fields, i) => ({ id: 'hidden-' + accessMatrix[2].denied[i], title: 'hiddenprobe', content: '',
      authorId: 'owner', workspaceId: 'w', scope: 'WORKSPACE', ...fields })) });
    db.psql('ANALYZE');
    return db;
  } catch (error) {
    await db.stop();
    throw error;
  }
}

function services(raw, getServerSession = async () => ({ user: { id: 'reader', email: 'reader@example.test' } })) {
  const prisma = raw.$extends(load('src/lib/issue-visibility.ts').issueVisibilityExtension(Prisma.dmmf.datamodel.models));
  const context = { user: { id: 'reader' }, workspace: { id: 'w', slug: 'w' }, token: { scopes: ['issues:read', 'context:read'] } };
  const deps = { '@/lib/prisma': { prisma }, zod: require('zod') };
  const query = load('src/lib/agent-search-query.ts', deps, { Buffer });
  const lexical = load('src/lib/agent-search-lexical.ts', deps);
  const build = timeout => {
    const vectors = load('src/lib/agent-search-vectors.ts', {
      '@qdrant/js-client-rest': { QdrantClient: class {
        async getCollection() {
          await new Promise(resolve => setTimeout(resolve, 50));
          throw new DOMException('Local provider timeout', 'TimeoutError');
        }
      } },
      './embedding': { createEmbeddingService: () => ({ dimensions: 2 }) },
      './qdrant-sync': {}, './agent-search-query': query,
    }, { process: { env: timeout ? { QDRANT_URL: 'mock', EMBEDDING_API_URL: 'mock' } : {} }, setTimeout, clearTimeout });
    return load('src/lib/agent-search.ts', {
      ...deps, '@/lib/oauth-scopes': load('src/lib/oauth-scopes.ts'),
      '@/lib/html-sanitizer': load('src/lib/html-sanitizer.ts'),
      './agent-search-query': query, './agent-search-lexical': lexical, './agent-search-vectors': vectors,
    }, { Buffer });
  };
  const normal = build(false), delayed = build(true);
  const web = load('src/actions/search.ts', {
    ...deps, '@/lib/request-session': { getServerSession },
    '@/lib/agent-search': normal, '@/lib/agent-search-query': query,
    '@/lib/auth-options': {}, '@/lib/workspace-helpers': { getWorkspaceId: async () => 'w' },
  }, { console });
  const runs = load('src/lib/agent-runs.ts', {
    ...deps, '@/lib/agent-seats': {}, '@/lib/permissions': {}, '@/lib/agent-tokens': {},
  }, { Date });
  return {
    search: (request, provider) => (provider === 'timeout' ? delayed : normal).searchProjectContent(context, query.searchQuerySchema.parse(request)),
    web: () => web.searchContent(queryCases.phrase, 'all', 'w'),
    searchContent: web.searchContent,
    run: () => runs.runContext(context, related.issueId),
  };
}

// Fixed waves keep concurrency and pool resets independent of failures.
async function measure(width, phase, reset, request) {
  const success = [], failed = [];
  let status422 = 0, timeouts = 0;
  async function sample() {
    const start = performance.now();
    try {
      await request();
      success.push(performance.now() - start);
    } catch (error) {
      failed.push(performance.now() - start);
      if (error.status === 422) status422++;
      if (error.name === 'TimeoutError' || error.code === 'ETIMEDOUT') timeouts++;
    }
  }
  for (let i = 0; i < 100; i += width) {
    if (phase === 'cold') await reset();
    await Promise.all(Array.from({ length: width }, sample));
  }
  const percentile = (values, fraction) => values.sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1] ?? null;
  const p95 = percentile(success, 0.95);
  return {
    samples: success.length + failed.length, errors: failed.length, status422, timeouts,
    p50Ms: percentile(success, 0.5), p95Ms: p95,
    errorP50Ms: percentile(failed, 0.5), errorP95Ms: percentile(failed, 0.95),
    meetsTarget: success.length === 100 && p95 < p95Ms,
  };
}

async function checkedSearch(search, request, provider) {
  const page = await search(request, provider);
  // No vectors are configured in this workload. A resolved semantic page is unexpected.
  assert.notEqual(request.mode, 'semantic');
  assert.equal(page.requestedMode, request.mode);
  if (request.mode === 'fuzzy') {
    assert.deepEqual(Array.from(page.results, row => row.id), expectedIds.typo);
  } else {
    assert.equal(page.results[0]?.id, expectedIds.phrase[0]);
  }
  if (request.mode === 'hybrid') {
    assert.equal(page.mode, 'keyword');
    const fallback = page.metadata.fallback;
    assert.equal(fallback?.from, 'hybrid');
    assert.equal(fallback.to, 'keyword');
    assert.equal(fallback.reason, provider === 'timeout' ? 'provider_timeout' : 'not_configured');
  } else {
    assert.equal(page.mode, request.mode);
  }
  return page;
}

async function measureWarm(request) {
  let warmupFailed = false;
  try {
    await request();
  } catch {
    warmupFailed = true;
  }
  return { warmupFailed, ...await measure(1, 'warm', null, request) };
}

module.exports = { checkedSearch, measureWarm, seed, recordCounts, queryCases, expectedIds, accessMatrix, concurrency, p95Ms, workload, services, measure, controlAfter, related };

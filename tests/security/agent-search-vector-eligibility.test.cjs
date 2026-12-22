const { test, assert, load } = require('./helpers.cjs');
const crypto = require('node:crypto');

const note = {
  id: 'n', title: 'Private fixture title', content: 'Private fixture content',
  type: 'GENERAL', scope: 'WORKSPACE', isEncrypted: false, workspaceId: 'w', projectId: 'p',
};
const excluded = [
  ...['ENV_VARS', 'API_KEYS', 'CREDENTIALS'].map(type => ({ type })),
  { isEncrypted: true }, { scope: 'PERSONAL' }, { scope: 'SHARED' },
  { scope: undefined }, { type: undefined }, { isEncrypted: undefined },
];
function fixture(database) {
  const vectors = new Map(), sent = [], writes = [], listeners = {};
  const lookups = [];
  let current = null;
  const embed = async text => { sent.push(text); return [1, 0, 0]; };
  const context = { process: { env: { QDRANT_URL: 'fixture' } }, console: { log() {}, error() {} } };
  const scope = load('src/lib/agent-search-scope.ts', {
    '@/lib/issue-finder': {}, '@/lib/secrets/access': {}, '@/lib/oauth-scopes': {}, './agent-search-query': {},
  });
  const sync = load('src/lib/qdrant-sync.ts', {
    crypto: { default: crypto }, './agent-search-scope': scope,
    './embedding': { createEmbeddingService: () => ({
      dimensions: 3, model: 'fixture', embed, embedBatch: texts => Promise.all(texts.map(embed)),
    }) },
    './qdrant-client': { withQdrantRetry: f => f(), qdrantClient: {
      getCollections: async () => ({ collections: [{ name: 'collab_context' }] }),
      upsert: async (_, { points }) => points.forEach(p => { writes.push(p); vectors.set(p.id, p); }),
      delete: async (_, { points }) => points.forEach(id => vectors.delete(id)),
    } },
  }, context);
  load('src/lib/qdrant-event-listeners.ts', {
    './event-bus': { eventBus: { on: (key, fn) => { listeners[key] = fn; } } },
    './qdrant-sync': sync, './agent-search-scope': scope,
    './prisma': { prisma: database || { note: { findFirst: async args => { lookups.push(args); return current; } } } },
  }, context).registerQdrantListeners();
  const event = (kind, context, record = null) => {
    current = record;
    return listeners[kind]({ type: kind, data: { context }, workspace: { id: 'w' } });
  };
  return { scope, sync, vectors, sent, writes, event, context, lookups };
}
test('Sensitive, private or incompletely classified Notes never reach an embedding or upsert', async () => {
  const { sync, event, sent, writes } = fixture();
  for (const fields of excluded) {
    const candidate = { ...note, ...fields };
    await sync.syncContextToQdrant(candidate);
    await sync.batchSyncContextsToQdrant([candidate]);
    await event('context.created', candidate);
    await event('context.updated', candidate);
    assert.equal(sent.length, 0);
    assert.equal(writes.length, 0);
  }
});
test('Changing an indexed workspace Note to personal deletes its point without embedding it again', async () => {
  const { sync, event, vectors, sent } = fixture();
  await sync.syncContextToQdrant(note);
  assert.ok(vectors.has(sync.cuidToUuid(note.id)));
  await event('context.updated', { ...note, scope: 'PERSONAL' });
  assert.equal(sent.length, 1);
  assert.equal(vectors.size, 0);
});
test('Note events re-read the current eligible row and never send stale event text', async () => {
  const { event, vectors, sent, lookups } = fixture();
  const stale = { id: note.id, title: 'Old title', content: 'no longer permitted', type: note.type, scope: note.scope };
  await event('context.created', stale, note);
  assert.deepEqual(sent, [note.title+'\n\n'+note.content]);
  assert.equal(vectors.size, 1);
  assert.equal(lookups[0].where.id, note.id);
  assert.equal(lookups[0].where.isEncrypted, false);
  assert.ok(!lookups[0].select.encryptedContent);
  assert.ok(!lookups[0].select.secretVariables);
  await event('context.updated', { ...stale, isEncrypted: false }, null);
  assert.equal(sent.length, 1);
  assert.equal(vectors.size, 0);
  await event('context.created', { ...stale, id: undefined }, note);
  assert.equal(lookups.length, 2);
  assert.equal(sent.length, 1);
});
test('Single and bulk producers retain identifiers and dates without source text', async () => {
  const { sync, writes } = fixture();
  const issue = { id: 'i', workspaceId: 'w', title: 'Private fixture', description: 'Private fixture' };
  const activity = { id: 'a', workspaceId: 'w', itemId: 'i', action: 'UPDATED', fieldName: 'Private fixture',
    details: 'Private fixture', oldValue: 'Private fixture', newValue: 'Private fixture' };
  await sync.syncIssueToQdrant(issue);
  await sync.batchSyncIssuesToQdrant([issue]);
  await sync.syncIssueActivityToQdrant(activity);
  await sync.batchSyncActivitiesToQdrant([activity]);
  await sync.syncContextToQdrant(note);
  await sync.batchSyncContextsToQdrant([note, { ...note, id: 'bad', type: 'CREDENTIALS' }]);
  assert.equal(writes.length, 6);
  for (const { payload } of writes) {
    assert.ok(['i', 'a', 'n'].includes(payload.source_id));
    assert.equal(payload.workspaceId, 'w');
    assert.doesNotMatch(JSON.stringify(payload), /Private fixture/);
    for (const prop of ['title', 'content', 'description', 'details', 'oldValue', 'newValue']) assert.ok(!(prop in payload));
  }
});
test('The authorized bulk operation constrains Note eligibility before it fetches bodies', async () => {
  const { scope, context } = fixture();
  let read;
  const prisma = {
    issue: { findMany: async () => [] }, issueActivity: { findMany: async () => [] },
    note: { findMany: async args => { read = args; return []; } },
    workspace: { findFirst: async () => ({ ownerId: 'owner' }) },
    workspaceMember: { findFirst: async () => null },
  };
  const { POST } = load('src/app/api/workspaces/[workspaceId]/qdrant/migrate/route.ts', {
    'next/server': { NextResponse: Response }, '@/lib/request-session': { getServerSession: async () => ({ user: { id: 'owner' } }) },
    '@/lib/auth-options': {}, '@/lib/gateway-identity': { authMode: () => 'nextauth' }, '@/lib/prisma': { prisma },
    '@/lib/agent-search-scope': scope, '@/lib/qdrant-sync': { getCollectionInfo: async () => ({ status: 'green' }) },
  }, context);
  const response = await POST(new Request('https://example.test', { method: 'POST' }), { params: Promise.resolve({ workspaceId: 'w' }) });
  assert.equal(response.status, 200);
  assert.equal(read.where.workspaceId, 'w');
  assert.equal(read.where.isEncrypted, false);
  assert.deepEqual([...read.where.scope.in].sort(), ['PROJECT', 'PUBLIC', 'WORKSPACE']);
  assert.deepEqual([...read.where.type.notIn].sort(), ['API_KEYS', 'CREDENTIALS', 'ENV_VARS']);
  assert.equal(read.select.isEncrypted, true);
});

test('PostgreSQL excludes secret, foreign, trashed and revoked rows before returning Note content', async t => {
  const { databaseFromSchema } = require('../agents/seats-db.cjs');
  const db = await databaseFromSchema(({ psql, schema }) => psql(schema));
  t.after(db.stop);
  const { user, workspace, project, contextFolder, note: notes } = db.prisma;
  await user.create({ data: { id: 'owner', name: 'Owner', email: 'owner@example.test' } });
  await workspace.createMany({ data: ['w','other'].map(id => ({ id, slug: id, name: id, ownerId: 'owner' })) });
  await project.create({ data: { id: 'foreign', name: 'Foreign', slug: 'foreign', issuePrefix: 'FR', workspaceId: 'other' } });
  await contextFolder.create({ data: { id: 'trash', name: 'T', workspaceId: 'w', createdById: 'owner', deletedAt: new Date() } });
  const row = { ...note, projectId: null, authorId: 'owner' };
  const hidden = [...excluded.slice(0,6), { folderId: 'trash' }, { workspaceId: 'other' }, { projectId: 'foreign' }];
  await notes.createMany({ data: [row, ...hidden.map((extra,i) => ({ ...row, ...extra, id: 'hidden'+i, content: 'excluded' }))] });
  const { scope, event, sent, vectors } = fixture(db.prisma);
  assert.deepEqual((await notes.findMany(scope.vectorNotes('w'))).map(n => n.id), ['n']);
  for (const id of ['n', ...hidden.map((_,i) => 'hidden'+i)]) await event('context.created', { id });
  assert.deepEqual(sent, [note.title+'\n\n'+note.content]);
  assert.equal(vectors.size, 1);
  await notes.update({ where: { id: 'n' }, data: { scope: 'PERSONAL' } });
  await event('context.updated', note);
  assert.equal(vectors.size, 0);
  assert.equal(sent.length, 1);
});

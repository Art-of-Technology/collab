const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { databaseFromSchema } = require('../agents/seats-db.cjs');

const migration = join(__dirname, '../../prisma/migrations/20261222000200_search_index/migration.sql');
let db;
test.before(async () => {
  db = await databaseFromSchema(({ psql }) => psql(readFileSync(migration, 'utf8')));
});
test.after(async () => { await db?.stop(); });

test('The four search tables contain identifiers, typed metadata and usage only', async () => {
  const columns = await db.prisma.$queryRaw`
    SELECT table_name, string_agg(column_name, ' ' ORDER BY ordinal_position) AS fields
    FROM information_schema.columns WHERE table_schema = 'public'
    GROUP BY table_name ORDER BY table_name`;
  assert.deepEqual(Object.fromEntries(columns.map(r => [r.table_name, r.fields])), {
    SearchIndexCollection: 'id name model dimensions status createdAt activatedAt retiredAt',
    SearchIndexItem: 'id collectionId workspaceId projectId sourceKind sourceId state priority sourceUpdatedAt indexedSourceUpdatedAt contentHash parts attempts nextAttemptAt lastErrorCode indexedAt createdAt updatedAt',
    SearchIndexWorkspace: 'id collectionId workspaceId sweptThrough fillRequestedAt fillCompletedAt createdAt updatedAt',
    SearchEmbeddingUsage: 'id month model purpose tokens requests updatedAt',
  });
  const indexes = await db.prisma.$queryRaw`
    SELECT indexdef FROM pg_indexes WHERE tablename = 'SearchIndexItem' AND indexdef NOT LIKE 'CREATE UNIQUE%'`;
  assert.deepEqual(indexes.map(i => i.indexdef.split('btree ')[1]).sort(), [
    '("collectionId", "workspaceId", "sourceKind", state)',
    '("collectionId", state, priority, "sourceUpdatedAt" DESC)',
  ]);
});

const collection = name => db.prisma.searchIndexCollection.create({
  data: { name, model: 'fixture', dimensions: 1024, status: 'BUILDING' },
});

test('An item is unique per collection, kind and source, and outlives its source', async () => {
  const { searchIndexItem: items, searchIndexWorkspace: workspaces, searchIndexCollection: collections } = db.prisma;
  const { id } = await collection('current');
  const other = await collection('replacement');
  const row = { collectionId: id, workspaceId: 'gone', projectId: 'gone', sourceKind: 'issue',
    sourceId: 'deleted', sourceUpdatedAt: new Date() };
  const item = await items.create({ data: row });
  assert.equal(item.state, 'PENDING');
  assert.equal(item.parts, 0);
  await assert.rejects(items.create({ data: row }), { code: 'P2002' });
  await items.create({ data: { ...row, sourceKind: 'note' } });
  await items.create({ data: { ...row, collectionId: other.id } });
  const data = { collectionId: id, workspaceId: 'gone', sweptThrough: new Date() };
  await workspaces.create({ data });
  await assert.rejects(workspaces.create({ data }), { code: 'P2002' });
  await collections.delete({ where: { id } });
  assert.equal(await items.count({ where: { collectionId: id } }), 0);
  assert.equal(await workspaces.count({ where: { collectionId: id } }), 0);
  assert.equal(await items.count({ where: { collectionId: other.id } }), 1);
});

test('Only one collection can be ACTIVE and a retired one frees the slot', async () => {
  const first = await collection('first'), next = await collection('next');
  await assert.rejects(collection('first'), { code: 'P2002' });
  const set = (id, status) => db.prisma.searchIndexCollection.update({ where: { id }, data: { status } });
  await set(first.id, 'ACTIVE');
  await assert.rejects(set(next.id, 'ACTIVE'), { code: 'P2002' });
  await set(first.id, 'RETIRED');
  await set(next.id, 'ACTIVE');
});

test('Only supported source kinds, queue states, hashes, error codes and monthly counters are stored', async () => {
  const { id } = await collection('rules');
  const data = { collectionId: id, workspaceId: 'w', sourceKind: 'exitNote', sourceId: 'r', sourceUpdatedAt: new Date() };
  for (const patch of [{ sourceKind: 'activity' }, { state: 'other' }, { contentHash: 'source text' },
    { lastErrorCode: 'message with private text' }, { parts: -1 }]) {
    await assert.rejects(db.prisma.searchIndexItem.create({ data: { ...data, ...patch } }), /check constraint/i);
  }
  const usage = { month: '2026-12', model: 'fixture', purpose: 'index', tokens: 3_000_000_000n, requests: 1 };
  const record = patch => db.prisma.searchEmbeddingUsage.create({ data: { ...usage, ...patch } });
  assert.equal((await record({})).tokens, usage.tokens);
  await assert.rejects(record({}), { code: 'P2002' });
  await record({ purpose: 'query' });
  for (const patch of [{ month: '2026-13' }, { purpose: 'unclassified' }, { tokens: -1n }, { requests: -1 }]) {
    await assert.rejects(record(patch), /check constraint/i);
  }
});

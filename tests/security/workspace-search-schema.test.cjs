const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { seed, queryCases } = require('../search/workspace-fixture.cjs');

const migration = join(__dirname, '../../prisma/migrations/20261214000100_workspace_search/migration.sql');
const sources = [
  {
    table: 'Issue', id: 'i10', title: 'left(title, 8192)', body: "left(coalesce(description, ''), 8192)",
    field: 'description', overflow: 'length(title) > 8192 OR length(description) > 8192',
  },
  {
    table: 'Note', id: 'n1', title: 'left(title, 8192)',
    body: "regexp_replace(left(content, 8192), '<[^>]*>', ' ', 'g')",
    field: 'content', overflow: 'length(title) > 8192 OR length(content) > 8192',
    eligible: `NOT "isEncrypted" AND scope IN ('WORKSPACE','PROJECT','PUBLIC') AND type NOT IN ('ENV_VARS','API_KEYS','CREDENTIALS')`,
  },
  {
    table: 'BoardItemActivity', id: 'a00001',
    title: `left(action, 8192) || ' ' || left(coalesce("fieldName", ''), 8192)`,
    body: `left(coalesce(details, ''), 8192) || ' ' || left(coalesce("oldValue", ''), 8192) || ' ' || left(coalesce("newValue", ''), 8192)`,
    field: '"newValue"', overflow: `length(action) > 8192 OR length("fieldName") > 8192 OR
      length(details) > 8192 OR length("oldValue") > 8192 OR length("newValue") > 8192`,
  },
  { table: 'IssueComment', id: 'c1001', field: 'content', body: 'left(content, 8192)', overflow: 'length(content) > 8192' },
  {
    table: 'AgentRun', id: 'r1', field: 'note', body: "left(coalesce(note, ''), 8192)", overflow: 'length(note) > 8192',
    eligible: `state = 'finished' AND "endedAt" IS NOT NULL AND note <> ''`,
  },
];

let db;
test.before(async () => { db = await seed(); });
test.after(async () => { await db?.stop(); });

const query = sql => db.prisma.$queryRawUnsafe(sql);
const indexes = () => query(`SELECT relname, pg_relation_size(oid)::int AS bytes FROM pg_class
  WHERE relkind = 'i' AND relname LIKE 'wssearch_%' ORDER BY relname`);
const snapshot = () => Promise.all(sources.map(({ table }) =>
  query(`SELECT count(*)::int AS rows, sum(hashtext(t::text))::text AS checksum FROM "${table}" t`)));

let applied = false;
function apply() {
  if (applied) return;
  db.psql(readFileSync(migration, 'utf8'));
  applied = true;
}

test('populated migration survives lock failure and retry, preserving records and writes', async t => {
  const before = await snapshot();
  assert.equal((await query("SELECT name FROM pg_available_extensions WHERE name = 'pg_trgm'")).length, 1);
  const sql = readFileSync(migration, 'utf8');
  await db.prisma.$transaction(async tx => {
    await tx.$executeRawUnsafe('LOCK TABLE "Issue" IN ROW EXCLUSIVE MODE');
    const start = Date.now();
    assert.throws(() => db.psql(sql), /lock timeout/);
    t.diagnostic(`Contended lock aborted after ${Date.now() - start} ms`);
  }, { timeout: 15000 });
  assert.deepEqual(await indexes(), []);
  const start = Date.now();
  apply();
  const catalog = await indexes();
  t.diagnostic(`Build took ${Date.now() - start} ms, ${catalog.reduce((n, i) => n + i.bytes, 0)} bytes of indexes`);
  assert.equal(catalog.length, 24);
  assert.deepEqual(await snapshot(), before);
  db.psql(`UPDATE "Issue" SET description = 'after migration' WHERE id = 'i1'`);
  assert.deepEqual(await query(`SELECT description FROM "Issue" WHERE id = 'i1'`), [{ description: 'after migration' }]);
});

// Check the default planner and the result independently.
async function probe(source, suffix, predicate) {
  const { table, eligible = 'true', id } = source;
  const sql = `SELECT id FROM "${table}" WHERE ${eligible} AND (${predicate})`;
  await db.prisma.$transaction(async tx => {
    await tx.$executeRawUnsafe('SET LOCAL pg_trgm.word_similarity_threshold = 0.5');
    assert.deepEqual(await tx.$queryRawUnsafe(sql), [{ id }], sql);
    const plan = await tx.$queryRawUnsafe(`EXPLAIN (ANALYZE, COSTS OFF) ${sql}`);
    const lines = plan.map(row => row['QUERY PLAN']).join('\n');
    assert.ok(lines.includes(`wssearch_${table.toLowerCase()}_${suffix}`), lines);
  });
}

test('full text, literal, typo and identifier probes use matching indexes on every eligible source', async () => {
  apply();
  // Give the planner enough rows to prefer GIN even for short notes and runs.
  db.psql(`
    INSERT INTO "Note" (id,title,content,"authorId","workspaceId",scope,"updatedAt")
      SELECT 'extra'||n, 'Memo '||n, '<p>Pending</p>', 'owner', 'w', 'WORKSPACE', now() FROM generate_series(1,10000) n;
    INSERT INTO "AgentRun" (id,"workspaceId","issueId","userId",runner,generation,state,note,"endedAt")
      SELECT 'extra'||n, 'w', 'i1', 'reader', 'local', 'extra'||n, 'finished', 'Complete', now() FROM generate_series(1,10000) n;
    INSERT INTO "IssueComment" (id,"issueId","authorId",content,"updatedAt")
      SELECT 'extra'||n, 'i1', 'owner', 'Discussion', now() FROM generate_series(1,10000) n;
  `);
  for (const source of sources) {
    const { table, title, body, id, field } = source;
    const titleField = table === 'BoardItemActivity' ? 'action' : 'title';
    db.psql(`UPDATE "${table}" SET ${field} = 'company pool lanternprobe'
      ${title ? `, ${titleField} = 'company pool'` : ''} WHERE id = '${id}'; VACUUM ANALYZE "${table}";`);
    const vector = `setweight(to_tsvector('simple', ${title || "''"}), 'A') || setweight(to_tsvector('simple', ${body}), 'B')`;
    await probe(source, 'fts', `(${vector}) @@ websearch_to_tsquery('simple', 'lanternprobe')`);
    await probe(source, 'body', `lower(${body}) LIKE '%lanternprobe%'`);
    await probe(source, 'body', `lower(${body}) %> '${queryCases.typo}'`);
    if (title) await probe(source, 'title', `lower(${title}) %> '${queryCases.typo}' AND ${field} = 'company pool lanternprobe'`);
    await probe(source, 'id', `lower(id) = lower('${id.toUpperCase()}')`);
  }
  await probe({ table: 'Issue', id: 'i2' }, 'key', `lower("issueKey") = lower('${queryCases.key}')`);
});

test('oversized activity writes survive and overflow indexes find tail and boundary hits on all sources', async () => {
  apply();
  for (const source of sources) {
    const { table, field, overflow, id } = source;
    db.psql(`UPDATE "${table}" SET ${field} = repeat(' ',8190) || 'boundaryhit ' ||
      (SELECT string_agg(md5(n::text), ' ') FROM generate_series(1,40000) n) || ' tailhit'
      WHERE id = '${id}'`);
    await probe(source, 'overflow', `(${overflow}) AND lower(${field}) LIKE '%boundaryhit%tailhit%'`);
    db.psql(`UPDATE "${table}" SET ${field} = 'short' WHERE id = '${id}'`);
    assert.deepEqual(await query(`SELECT id FROM "${table}" WHERE ${overflow}`), []);
  }
});

test('Full Note word index covers late words and survives bootstrap', async t => {
  apply();
  // CLB-1748 on the throwaway cluster, with the existing prefix indexes in place.
  db.psql(`DELETE FROM "Note";
    INSERT INTO "Note" (id,title,content,"authorId","workspaceId","projectId",scope,"updatedAt")
    SELECT 'shape'||n, 'Routine memo '||n,
      (SELECT string_agg('<p>ordinary paragraph '||md5(n||'-'||k)||' about routine operations.</p>', '')
       FROM generate_series(1, CASE WHEN n % 20 < 13 THEN 280 + (n * 37) % 290 ELSE 30 + (n * 37) % 85 END) k),
      'owner','w','p'||(1+n%3),'PROJECT',now()
    FROM generate_series(1,1000) n;
    INSERT INTO "Note" (id,title,content,"authorId","workspaceId","projectId",scope,"updatedAt") VALUES
      ('hawser-title','Hawser decision','<p>Memo</p>','owner','w','p2','PROJECT',now()),
      ('hawser-body','Memo','<p>We chose the <b>capstan</b> route.</p>','owner','w','p1','PROJECT',now()),
      ('hawser-tail','Memo',repeat('<p>ordinary paragraph.</p>',1500)||'<p>Bollard</p>','owner','w','p3','PROJECT',now()),
      ('hawser-near','Memo','<p>capstans and bollards</p>','owner','w','p1','PROJECT',now());
    ANALYZE "Note";`);
  const eligible = sources.find(s => s.table === 'Note').eligible;
  const words = 'hawser capstan bollard gunwale bowsprit halyard forestay yardarm transom scupper taffrail binnacle'.split(' ');
  const pattern = `(?<![[:alnum:]])(?:${words.join('|')})(?![[:alnum:]])`;
  const baseline = `SELECT id FROM "Note" WHERE ${eligible} AND content ~* '${pattern}'
    AND regexp_replace(content, '<[^>]*>', ' ', 'g') ~* '${pattern}' ORDER BY id`;
  const hits = [{ id: 'hawser-body' }, { id: 'hawser-tail' }];
  const measure = async (sql, ...params) => {
    const start = performance.now();
    assert.deepEqual(await db.prisma.$queryRawUnsafe(sql, ...params), hits);
    return Math.round(performance.now() - start);
  };
  t.diagnostic(`Body scan: ${await measure(baseline)} ms`);
  const write = async () => {
    const start = performance.now();
    await db.prisma.$executeRawUnsafe(`UPDATE "Note" SET content = content || ' ' WHERE id IN
      (SELECT 'shape'||n FROM generate_series(1,50) n)`);
    return Math.round(performance.now() - start);
  };
  const before = await write();
  const start = performance.now();
  db.psql(readFileSync(join(__dirname, '../../prisma/migrations/20261222000100_note_body_words/migration.sql'), 'utf8'));
  const build = Math.round(performance.now() - start);
  const index = (await indexes()).find(i => i.relname === 'wssearch_note_body_words');
  assert.ok(index?.bytes > 0);
  t.diagnostic(`Build: ${build} ms, ${index.bytes} bytes. 50 body updates before/after: ${before}/${await write()} ms`);
  db.psql('ANALYZE "Note"');
  const sql = `SELECT id FROM "Note" WHERE ${eligible}
    AND wssearch_note_words(content) && (ARRAY['!overflow'] || $1::text[]) ORDER BY id`;
  const candidates = terms => db.prisma.$queryRawUnsafe(sql, terms);
  const times = [];
  for (let i = 0; i < 5; i++) times.push(await measure(sql, words));
  const plan = (await db.prisma.$queryRawUnsafe('EXPLAIN (ANALYZE, COSTS OFF) ' + sql, words))
    .map(row => row['QUERY PLAN']).join('\n');
  t.diagnostic(`Body candidates in ms: ${times.join(', ')}\n${plan}`);
  assert.match(plan, /Bitmap Index Scan on wssearch_note_body_words/);

  db.psql(`UPDATE "Note" SET content = '<p class="hiddenword">bilge_pump port-side deck.name crew@example.org ölçu</p>'
    WHERE id = 'hawser-body'`);
  for (const term of ['bilge', 'side', 'deck', 'example']) {
    assert.deepEqual(await candidates([term]), [{ id: 'hawser-body' }]);
  }
  assert.deepEqual(await candidates(['hiddenword']), []);
  // Under LC_CTYPE=C, non-ASCII queries need the existing matcher without a word filter.
  assert.deepEqual(await query(`SELECT id FROM "Note" WHERE content ~* '(?<![[:alnum:]])ölçu(?![[:alnum:]])'`),
    [{ id: 'hawser-body' }]);
  assert.deepEqual(await candidates(['ölçu']), []);
  db.psql(`UPDATE "Note" SET content = repeat('x', 10000) || ' mooring' WHERE id = 'hawser-body';
    UPDATE "Note" SET content = (SELECT string_agg(md5(n::text), ' ') FROM generate_series(1,40000) n)
      || ' mooring' WHERE id = 'hawser-tail'`);
  assert.deepEqual(await candidates(['mooring']), hits);
  assert.deepEqual(await candidates(['absent']), hits);

  // The new index must exclude exactly the same Note classes as the prefix index.
  const predicates = await query(`SELECT pg_get_expr(indpred, indrelid) AS predicate FROM pg_index
    WHERE indexrelid IN ('wssearch_note_body_words'::regclass, 'wssearch_note_body'::regclass)`);
  assert.equal(predicates.length, 2);
  assert.equal(predicates[0].predicate, predicates[1].predicate);
  db.psql('DROP INDEX wssearch_note_body_words; DROP FUNCTION wssearch_note_words(text);');
  assert.deepEqual(await query(`SELECT id FROM "Note" WHERE content LIKE '%mooring' ORDER BY id`), hits);
});

test('removing only search indexes preserves records and the shared extension', async () => {
  apply();
  const before = await snapshot();
  const names = (await indexes()).map(row => row.relname);
  db.psql(`DROP INDEX ${names.join(', ')}`);
  assert.deepEqual(await indexes(), []);
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual(await query("SELECT similarity('abc','abc') AS score"), [{ score: 1 }]);
});

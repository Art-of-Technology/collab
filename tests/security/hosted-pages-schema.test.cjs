const { test, assert } = require('./helpers.cjs');
const { readFileSync, readdirSync } = require('node:fs');

test('hosted pages default to private with a unique share per member', () => {
  const migration = readdirSync('prisma/migrations').find(name => name.endsWith('_hosted_pages'));
  assert.ok(migration, 'hosted pages migration missing');
  const sql = readFileSync(`prisma/migrations/${migration}/migration.sql`, 'utf8');
  assert.match(sql, /CREATE TYPE "PageVisibility" AS ENUM \('PRIVATE', 'WORKSPACE', 'PEOPLE'\)/);
  assert.match(sql, /CREATE TABLE "HostedPage"/);
  assert.match(sql, /CREATE TABLE "HostedPageShare"/);
  assert.match(sql, /"visibility" "PageVisibility" NOT NULL DEFAULT 'PRIVATE'/);
  assert.match(sql, /CREATE UNIQUE INDEX .* ON "HostedPageShare"\("pageId", "userId"\)/);
});

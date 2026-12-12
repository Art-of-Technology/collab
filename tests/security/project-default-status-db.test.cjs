const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { seatsDatabase } = require('../agents/seats-db.cjs');

const migration = readFileSync('prisma/migrations/20261212000100_project_default_status/migration.sql', 'utf8');

async function seedProjects(prisma) {
  await prisma.user.create({ data: { id: 'owner', name: 'Owner' } });
  await prisma.workspace.create({ data: { id: 'w', ownerId: 'owner', name: 'Work', slug: 'work' } });
  await prisma.project.createMany({ data: ['p', 'q'].map(id => ({
    id, workspaceId: 'w', name: id, slug: id, issuePrefix: id,
  })) });
}

function status(projectId, name, isDefault) {
  return { projectId, name, displayName: name, isDefault };
}

test('a second default status in one project is refused by the database', async t => {
  const { prisma, stop, psql } = await seatsDatabase(seedProjects);
  t.after(stop);
  psql(migration);
  await prisma.projectStatus.createMany({ data: [
    status('p', 'first', false), status('p', 'second', false),
    status('p', 'default', true), status('q', 'default', true),
  ] });
  await assert.rejects(prisma.projectStatus.create({ data: status('p', 'another', true) }), { code: 'P2002' });
});

test('the migration stops with a clear message when a project still has two defaults', async t => {
  const { prisma, stop, psql } = await seatsDatabase(seedProjects);
  t.after(stop);
  await prisma.projectStatus.createMany({ data: [
    status('p', 'a', true), status('p', 'b', true), status('p', 'c', true),
    status('q', 'a', true), status('q', 'b', true),
  ] });
  assert.throws(() => psql(migration), /Projects with multiple default statuses: 2\b/);
});

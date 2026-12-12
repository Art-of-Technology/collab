const assert = require('node:assert/strict');
const { test } = require('node:test');
const { seatsDatabase } = require('../agents/seats-db.cjs');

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
  const { prisma, stop } = await seatsDatabase(seedProjects);
  t.after(stop);
  await prisma.projectStatus.createMany({ data: [
    status('p', 'first', false), status('p', 'second', false),
    status('p', 'default', true), status('q', 'default', true),
  ] });
  await assert.rejects(prisma.projectStatus.create({ data: status('p', 'another', true) }), { code: 'P2002' });
});

test('the migration stops with a clear message when a project still has two defaults', async () => {
  await assert.rejects(async () => {
    const db = await seatsDatabase(async prisma => {
      await seedProjects(prisma);
      await prisma.projectStatus.createMany({ data: [
        status('p', 'a', true), status('p', 'b', true), status('p', 'c', true),
        status('q', 'a', true), status('q', 'b', true),
      ] });
    });
    await db.stop();
  }, /Projects with multiple default statuses: 2\b/);
});

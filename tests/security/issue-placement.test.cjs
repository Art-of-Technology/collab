const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./helpers.cjs');

test('PATCH identifies standalone assignments', async () => {
  const issue = { id: 'issue', workspaceId: 'w', projectId: 'p', type: 'EPIC', assigneeId: null };
  const context = { user: { id: 'actor' }, workspace: { id: 'w' } };
  const assigneeId = 'ctarget0001';
  const placements = [];
  const tx = {
    issue: {
      findUniqueOrThrow: async () => issue,
      update: async ({ data }) => ({ ...issue, ...data }),
    },
    issueAssignee: { upsert: async () => {} },
  };
  const prisma = {
    issue: { findFirst: async () => issue },
    issueActivity: { create: async () => {} },
    $transaction: run => run(tx),
  };
  const { PATCH } = load('src/app/api/apps/auth/issues/[issueIdOrKey]/route.ts', {
    zod: require('zod'), 'next/server': { NextResponse: Response },
    '@/lib/prisma': { prisma },
    '@/lib/apps/auth-middleware': { withAppAuth: handler => handler },
    '@/lib/forge/legacy-write-guard': { assertLegacyIssueWriteAllowed: async () => {} },
    '@/lib/event-bus': { emitIssueUpdated: async () => {} },
    '@/lib/issue-assignee': { assertAssignable: async () => {} },
    '@/lib/agent-seats': {
      seatWriteGuard: async () => {}, lockSeatWrite: async () => {}, assertTokenMayAssign: async () => false,
      leadPlaces: async (db, actor, placement) => {
        placements.push(placement.assignmentOnly);
        return null;
      },
    },
  }, { console });

  for (const body of [
    { assigneeId },
    { assigneeId, type: 'TASK' },
    { assigneeId, parentId: 'cparent0001' },
    { assigneeId, assignmentOnly: false },
    { assigneeId, parentId: null, assignmentOnly: true },
  ]) {
    const request = new Request('https://example.test/api', { method: 'PATCH', body: JSON.stringify(body) });
    const response = await PATCH(request, context, { params: Promise.resolve({ issueIdOrKey: issue.id }) });
    assert.equal(response.status, 200, await response.text());
  }
  assert.deepEqual(placements, [true, false, false, true, false]);
});

const { test, assert, load } = require('./helpers.cjs');
const { fixture } = require('./hosted-pages-fixture.cjs');
const { NextResponse } = require('next/server');

function setup() {
  const f = fixture();
  const { prisma, deps, globals } = f;
  const context = { user: { id: 'seat' }, workspace: { id: 'w', slug: 'team' }, token: { scopes: ['context:write','context:read','issues:write'] } };
  const issue = { id: 'i', projectId: 'p', workspaceId: 'w' };
  const seat = { ownerId: 'owner', projectId: 'p', workspaceId: 'w' };
  prisma.agentSeat = { findUnique: async () => context.user.id === 'seat' ? seat : null };
  prisma.issue = { findFirst: async () => issue };
  prisma.project = { findFirst: async () => ({ id: 'p' }) };
  class HandoffError extends Error { status = 403; code = 'wrong_project'; }
  let locks = 0;
  deps['next/server'] = { NextResponse };
  deps['@/lib/issue-finder'] = { tokenIssueReadWhere: () => ({ workspaceId: 'w' }) };
  deps['@/lib/agent-seats'] = {
    HandoffError,
    seatWriteGuard: async (_, __, projectId) => { if (projectId !== seat.projectId) throw new HandoffError(); },
    lockSeatWrite: async () => { locks++; return issue; },
  };
  deps['@/lib/forge/legacy-write-guard'] = { assertLegacyIssueWriteAllowed: async () => {}, ForgeProjectWriteError: class extends Error {} };
  deps['@/lib/rate-limit'] = { withRateLimit: fn => fn };
  deps['@/lib/apps/auth-middleware'] = {
    contextHasScope: (ctx, scope) => ctx.token.scopes.includes(scope),
    withAppAuth: (fn, opts) => (req, args) => opts.requiredScopes.every(scope => context.token.scopes.includes(scope))
      ? fn(req, context, args) : NextResponse.json({}, { status: 403 }),
  };
  const route = name => load('src/app/api/apps/auth/pages/' + name + '.ts', deps, globals);
  deps['./shared'] = deps['../shared'] = route('shared');
  const collection = route('route'), item = route('[id]/route');
  const contentBase64 = Buffer.from('<html><link href="https://cdn.example/x.css">').toString('base64');
  function call(method, body, id) {
    const request = new Request('http://internal:3000/api/apps/auth/pages', { method, body: JSON.stringify(body) });
    return (id ? item : collection)[method](request, { params: Promise.resolve({ id }) });
  }
  return { ...f, call, context, seat, issue, locks: () => locks, body: { title: 'Plan', issue: 'TASK-1', contentBase64 } };
}
test('seat publishes privately for its owner, with link, warnings and locked issue', async () => {
  const { call, body, locks, context } = setup();
  const res = await call('POST', body);
  assert.equal(res.status, 201);
  const { page, url, warnings } = await res.json();
  assert.equal(page.visibility, 'private');
  assert.equal(page.ownerId, 'owner');
  assert.equal(page.issueId, 'i');
  assert.equal(page.projectId, 'p');
  assert.equal(url, 'https://collab.test/team/pages/0');
  assert.deepEqual(warnings, ['https://cdn.example/x.css']);
  assert.equal(locks(), 1);
  assert.equal((await call('GET', undefined, page.id)).status, 200);
  assert.equal((await call('GET')).status, 200);
  assert.equal((await call('PUT', body, page.id)).status, 200);
  assert.equal(locks(), 2);
  context.user.id = 'reader';
  assert.equal((await call('PUT', body, page.id)).status, 404);
  context.user.id = 'owner';
  context.workspace.id = 'other';
  assert.equal((await call('GET', undefined, page.id)).status, 404);
});
test('seat project boundary, ownerless seat and issue scope', async () => {
  const { call, body, seat, issue, context } = setup();
  issue.projectId = 'other';
  assert.equal((await call('POST', body)).status, 403);
  issue.projectId = 'p';
  seat.ownerId = null;
  assert.equal((await (await call('POST', body)).json()).error, 'page_needs_owner');
  assert.equal((await call('POST', { ...body, visibility: 'workspace' })).status, 201);
  context.token.scopes = ['context:write'];
  assert.equal((await call('POST', body)).status, 403);
  assert.equal((await call('GET')).status, 403);
  context.token.scopes = ['issues:write'];
  assert.equal((await call('POST', body)).status, 403);
});
test('invalid or oversized documents never write bytes', async () => {
  const { call, body, objects } = setup();
  for (const [bytes, code] of [[Buffer.from('text'),'not_html'],[Buffer.alloc(5242881),'too_large']]) {
    const response = await call('POST', { ...body, contentBase64: bytes.toString('base64') });
    assert.equal((await response.json()).error, code);
  }
  assert.equal(objects.size, 0);
});

test('moving the issue and seat cannot authorize replacing a page from another project', async () => {
  const { call, body, seat, issue, objects, rows } = setup();
  const { page } = await (await call('POST', body)).json();
  issue.projectId = seat.projectId = 'moved';
  const before = [...objects];
  assert.equal((await call('PUT', body, page.id)).status, 409);
  assert.equal(rows[0].version, 1);
  assert.deepEqual([...objects], before);
});

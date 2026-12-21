const { test, assert, load } = require('./helpers.cjs');
const { fixture } = require('./hosted-pages-fixture.cjs');

async function setup() {
  const { lib, deps, input, globals, rows } = fixture();
  const { page } = await lib.publishPage('seat', input);
  const headers = load('src/lib/hosted-page-headers.ts');
  let user;
  deps['@/lib/hosted-page-headers'] = headers;
  deps['@/lib/auth-options'] = {};
  deps['@/lib/request-session'] = { getServerSession: async () => user ? { user: { id: user } } : null };
  const session = load("src/app/api/pages/session.ts", deps, globals);
  for (const key of ["./session","../session","../../session"]) deps[key] = session;
  const route = path => load('src/app/api/pages/' + path + 'route.ts', deps, globals);
  const content = route('[id]/content/'), item = route('[id]/'), list = route('');
  function request(actor, dest, id = page.id) {
    user = actor;
    return content.GET(new Request('http://internal:3000/api/pages/0/content', {
      headers: { Accept: 'text/html', ...(dest && { 'Sec-Fetch-Dest': dest }) },
    }), { params: Promise.resolve({ id }) });
  }
  function patch(actor) {
    user = actor;
    return item.PATCH(new Request('https://collab.test/', { method: 'PATCH', body: JSON.stringify({ visibility: 'people', shareWith: ['reader'] }) }),
      { params: Promise.resolve({ id: page.id }) });
  }
  return { request, patch, headers, rows, list: actor => {
    user = actor;
    return list.GET(new Request('http://internal:3000/api/pages?workspaceId=w&issueId=i'));
  } };
}

test('iframe gets one sandbox policy and bytes, document redirects, other destinations denied', async () => {
  const { request, headers } = await setup();
  const response = await request('owner', 'iframe');
  assert.equal(response.status, 200);
  for (const [key, value] of Object.entries(headers.pageContentHeaders())) assert.equal(response.headers.get(key), value);
  assert.equal(await response.text(), '<html>');
  const redirect = await request('owner', 'document');
  assert.equal(redirect.status, 303);
  assert.equal(redirect.headers.get('location'), 'https://collab.test/team/pages/0');
  assert.equal(await redirect.text(), '');
  for (const dest of [undefined, 'image', 'empty']) assert.equal((await request('owner', dest)).status, 403);
});
test('no session 401, private, unknown, nonmember and deleted are indistinguishable', async () => {
  const { request, rows } = await setup();
  assert.equal((await request(null, 'iframe')).status, 401);
  const responses = [await request('reader','iframe'), await request('stranger','iframe'), await request('owner','iframe','missing')];
  rows[0].deletedAt = new Date();
  responses.push(await request('owner','iframe'));
  for (const r of responses) assert.equal(r.status, 404);
  assert.equal(new Set(await Promise.all(responses.map(r => r.text()))).size, 1);
});
test('owner and admin manage, issue list respects visibility', async () => {
  const { rows, patch, list } = await setup();
  rows[0].issueId = 'i';
  assert.equal((await (await list('reader')).json()).pages.length, 0);
  for (const id of ['seat','reader']) assert.equal((await patch(id)).status, 403);
  for (const id of ['owner','admin']) assert.equal((await patch(id)).status, 200);
  assert.equal((await (await list('reader')).json()).pages.length, 1);
});

test('proxy preserves the frame policy and no-referrer on HTML navigation', async () => {
  const { NextRequest, NextResponse } = require('next/server');
  const { proxy } = load('src/proxy.ts', {
    'next/server': { NextResponse },
    '@/lib/gateway-identity': { authMode: () => 'nextauth' },
    '@/lib/request-session': {},
  }, { process: { env: { NODE_ENV: 'production' } } });
  const reply = await proxy(new NextRequest('https://collab.test/api/pages/0/content', { headers: { accept: 'text/html' } }));
  assert.equal(reply.headers.get('content-security-policy'), null);
  assert.equal(reply.headers.get('referrer-policy'), 'no-referrer');
});

test('hosted documents keep custom scripts while restricting connections and WebRTC', async () => {
  const { request } = await setup();
  const response = await request('owner', 'iframe');
  const policy = response.headers.get('content-security-policy').split('; ');
  for (const directive of ["script-src 'unsafe-inline'", "connect-src 'none'", "webrtc 'block'", 'sandbox allow-scripts allow-forms']) {
    assert.ok(policy.includes(directive), directive);
  }
});

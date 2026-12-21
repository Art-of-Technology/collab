const { assert, test, load } = require('../security/helpers.cjs');
const { fixture: hostedPages } = require('../security/hosted-pages-fixture.cjs');
const { createServer } = require('node:http');
const { build } = require('esbuild');
const { chromium } = require('playwright');
const postcss = require('postcss');
const tailwind = require('tailwindcss');

const fixture = `<!doctype html>
<nav><button onclick="first.hidden=false;second.hidden=true">Overview</button>
<button onclick="first.hidden=true;second.hidden=false">Options</button></nav>
<section id="first">Overview panel</section>
<section id="second" hidden>Options panel</section>
<form action="/submitted"><button>Submit</button></form>
<img src="https://example.com/a.png" onerror="document.body.dataset.image='blocked'">
<script>
const result = document.body.dataset;
fetch('/api/workspaces').catch(() => result.fetch = 'blocked');
try { result.cookie = document.cookie; } catch { result.cookie = ''; }
try { localStorage.getItem('private'); } catch { result.storage = 'blocked'; }
document.querySelector('form').onsubmit = () => result.form = 'handled';
</script>`;

test('mobile viewer runs page scripts but blocks storage and network access', async t => {
  const { lib, input, deps, globals } = hostedPages();
  const { page: published } = await lib.publishPage('seat', { ...input, bytes: Buffer.from(fixture) });
  deps['@/lib/hosted-page-headers'] = load('src/lib/hosted-page-headers.ts');
  deps['@/lib/auth-options'] = {};
  deps['@/lib/request-session'] = { getServerSession: async () => ({ user: { id: 'owner' } }) };
  const session = load('src/app/api/pages/session.ts', deps, globals);
  const content = load('src/app/api/pages/[id]/content/route.ts', { ...deps, '../../session': session }, globals);
  const item = load('src/app/api/pages/[id]/route.ts', { ...deps, '../session': session }, globals);

  const { outputFiles } = await build({
    bundle: true, write: false, jsx: 'automatic',
    define: { 'process.env': '{}', 'process.env.NODE_ENV': '"production"' },
    stdin: { resolveDir: process.cwd(), loader: 'jsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { PageViewer } from './src/components/pages/PageViewer';
      createRoot(document.querySelector('main')).render(
        <PageViewer id="${published.id}" title={'Very long title '.repeat(12)} author="Planner" version={1}
          issueHref="/team/issues/i" management={{ updatedAt: '${published.updatedAt.toISOString()}', workspaceName: 'Team', visibility: 'private',
            isOwner: true, sharedWith: ['former-member'], members: [{ id: 'reader', name: 'Alex' }] }} />
      );
    ` },
  });
  const { css } = await postcss([tailwind({ content: ['./src/components/{pages,ui}/*.tsx'] })])
    .process('@tailwind base; @tailwind utilities;', { from: undefined });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 760 } });
  page.setDefaultTimeout(5000);
  const requests = [];
  let patch;
  // Let Chromium set Sec-Fetch-Dest on the wire. Keep all requests local.
  const { NextRequest, NextResponse } = require('next/server');
  const { proxy } = load('src/proxy.ts', {
    'next/server': { NextResponse },
    '@/lib/gateway-identity': { authMode: () => 'nextauth' },
    '@/lib/request-session': {},
  }, { process: { env: { NODE_ENV: 'production' } } });
  const viewer = await proxy(new NextRequest('https://collab.test/team/pages/0', { headers: { accept: 'text/html' } }));
  const server = createServer(async (req, res) => {
    if (req.url === '/') {
      res.setHeader('Content-Security-Policy', viewer.headers.get('content-security-policy'));
      res.setHeader('Content-Type', 'text/html');
      return res.end('<!doctype html><main style="height:100dvh"></main>');
    }
    const path = `/api/pages/${published.id}`;
    let handler;
    if (req.url === path + '/content?version=1' && req.method === 'GET') handler = content.GET;
    if (req.url === path && req.method === 'PATCH') handler = item.PATCH;
    if (!handler) {
      requests.push(req.url);
      return res.writeHead(404).end();
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.method === 'PATCH') patch = JSON.parse(body);
    const response = await handler(new Request(origin + req.url, {
      method: req.method, headers: req.headers, body: body || undefined,
    }), { params: Promise.resolve({ id: published.id }) });
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(await response.text());
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  await page.route('**/*', route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    requests.push(route.request().url());
    return route.abort();
  });
  await page.goto(origin);
  await page.evaluate(() => { document.cookie = 'private=value'; localStorage.setItem('private', 'value'); });
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: outputFiles[0].text });
  const frame = page.frameLocator('iframe');
  await frame.getByText('Overview panel').waitFor();
  await frame.getByRole('button', { name: 'Options' }).click();
  await frame.getByText('Options panel').waitFor();
  assert.equal(await frame.getByText('Overview panel').isVisible(), false);
  await frame.getByText('Submit').click();
  await frame.locator('body[data-form="handled"][data-cookie=""][data-image="blocked"][data-storage="blocked"][data-fetch="blocked"]').waitFor();
  const box = await page.locator('iframe').boundingBox();
  assert.equal(box.width, 390);
  assert.ok(box.y > 0 && box.height > 600 && box.height + box.y <= 760);
  await page.getByRole('button', { name: 'Visibility' }).click();
  await page.getByText('Specific people').click();
  await page.getByText('Alex').click();
  await page.getByRole('button', { name: 'Save' }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.deepEqual(patch, { expectedUpdatedAt: published.updatedAt.toISOString(), visibility: 'people', shareWith: ['reader'] });
  await page.getByRole('button', { name: 'Visibility' }).click();
  const changed = await lib.readPage('owner', published.id);
  await page.getByText('Only me').click();
  await page.getByRole('button', { name: 'Save' }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.deepEqual(patch, { expectedUpdatedAt: changed.updatedAt.toISOString(), visibility: 'private' });
  await page.getByRole('button', { name: 'Visibility' }).click();
  await page.getByText('Specific people').click();
  assert.equal(await page.getByRole('checkbox', { name: 'Alex' }).isChecked(), true);
  const child = page.frames().find(f => f.url().endsWith('/content?version=1'));
  await child.evaluate(() => { location.href = 'https://example.com/leave'; }).catch(error => {
    if (!error.message.includes('Execution context was destroyed')) throw error;
  });
  await child.waitForLoadState('load');
  assert.deepEqual(requests, []);
});

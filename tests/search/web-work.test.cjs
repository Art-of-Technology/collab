const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { JSDOM } = require('jsdom');
const { load } = require('../security/helpers.cjs');
const { seed, services, queryCases, expectedIds } = require('./workspace-fixture.cjs');
const React = require('react');
const { createRoot } = require('react-dom/client');
const query = require('@tanstack/react-query');

let db;
before(async () => {
  db = await seed();
  db.psql(readFileSync('prisma/migrations/20261214000100_workspace_search/migration.sql', 'utf8'));
  const { prisma } = db;
  await prisma.issue.update({ where: { id: 'hidden-foreign' }, data: { title: 'hiddenprobe private decision' } });
  await prisma.workspace.update({ where: { id: 'w' }, data: { slug: 'team' } });
  await prisma.user.update({ where: { id: 'reader' }, data: { name: 'company pool skyreader' } });
  await prisma.post.createMany({ data: [1, 2, 3, 4].map(n => ({
    message: 'skyreader update ' + n, workspaceId: 'w', authorId: 'reader', type: 'UPDATE',
  })) });
  await prisma.post.create({ data: {
    message: 'company pool update', workspaceId: 'w', authorId: 'reader', type: 'UPDATE',
    tags: { create: { name: 'company pool', workspaceId: 'w' } },
  } });
});
after(async () => db?.stop());

// Keep one query client across navigations, including re-opening a previously visited page.
function browser(t) {
  const dom = new JSDOM('<main></main>');
  Object.assign(global, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.querySelector('main'));
  const client = new query.QueryClient({ defaultOptions: { queries: { staleTime: 60000, retry: false } } });
  t.after(async () => {
    await React.act(() => root.unmount());
    client.clear();
    dom.window.close();
  });
  let session, params;
  const { searchContent } = services(db.prisma, async () => session);
  const deps = {
    react: React, 'react/jsx-runtime': require('react/jsx-runtime'), '@tanstack/react-query': query,
    '@/actions/search': { searchContent }, '@/lib/auth': { getAuthSession: async () => session },
    'next-auth/react': { useSession: () => ({ data: session, status: 'authenticated' }) },
    'next/navigation': { useRouter: () => ({}), useSearchParams: () => params },
    'next/link': { default: ({ href, children }) => React.createElement('a', { href }, children) },
    '@heroicons/react/24/outline': { MagnifyingGlassIcon: 'svg', UserIcon: 'svg', TagIcon: 'svg' },
    '@/components/ui/card': { Card: 'div', CardContent: 'div' },
    '@/components/ui/badge': { Badge: 'span' }, '@/components/ui/user-avatar': { UserAvatar: () => null },
    '@/components/ui/tabs': {
      Tabs: ({ children }) => children, TabsList: 'div', TabsTrigger: 'button',
      TabsContent: ({ value, children }) => value === (params.get('tab') || 'all') ? children : null,
    },
    '@/components/posts/PostList': { default: ({ posts }) => posts.map(p => p.message).join() },
  };
  const globals = { URLSearchParams, crypto, window, document };
  deps['@/hooks/queries/useSearch'] = load('src/hooks/queries/useSearch.ts', deps, globals);
  deps['@/components/search/SearchResults'] = load('src/components/search/SearchResults.tsx', deps, globals);
  const page = load('src/app/(main)/[workspaceId]/search/page.tsx', deps, globals).default;
  return async (q, workspaceId = 'team', id = 'reader', tab = 'all', offset = 0) => {
    session = { user: { id, email: id + '@example.test' } };
    params = new URLSearchParams({ q, tab, offset });
    const element = await page({ params: { workspaceId }, searchParams: { q, tab, offset: String(offset) } });
    await React.act(() => root.render(React.createElement(query.QueryClientProvider, { client }, element)));
    const first = document.body.textContent;
    const deadline = Date.now() + 15000;
    do {
      await React.act(() => new Promise(resolve => setTimeout(resolve, 15)));
    } while (document.querySelector('[role="status"]') && Date.now() < deadline);
    assert.equal(document.querySelector('[role="status"]'), null, 'search should finish');
    return { first, text: document.body.textContent, links: Array.from(document.links, a => a.getAttribute('href')) };
  };
}

test('All renders ranked work, methods and fallback alongside posts, people and tags on refresh', async t => {
  const open = browser(t);
  for (let i = 0; i < 2; i++) {
    const { first, text, links } = await open(queryCases.correct);
    assert.doesNotMatch(first, /company pool update/);
    assert.deepEqual(links.filter(path => path.includes('/issues/')), expectedIds.correct.map((id, i) =>
      '/team/issues/' + ['CLB', 'STECH', 'OTHER'][i % 3] + '-' + (10000 + Number(id.slice(1)))));
    assert.match(text, /keyword/i);
    assert.match(text, /fuzzy/i);
    assert.match(text, /not configured/i);
    assert.match(text, /company pool update/);
    assert.match(text, /company pool skyreader/);
    assert.match(text, /#company pool/);
  }
  const first = await open('Routine task');
  const next = first.links.find(link => link.includes('offset='));
  assert.ok(next);
  const offset = Number(new URL(next, 'https://example.test').searchParams.get('offset'));
  assert.ok(offset > 0);
  const second = await open('Routine task', 'team', 'reader', 'all', offset);
  assert.ok(second.links.some(link => link.includes('/issues/') && !first.links.includes(link)));
});

test('without work matches All keeps category links and separate tabs usable', async t => {
  const open = browser(t);
  const all = await open('skyreader');
  assert.ok(all.links.includes('/team/profile/reader'));
  assert.match(all.text, /4 results on this page/); // three post previews and one person
  assert.match(all.text, /See all 4 posts/);
  assert.ok(all.links.includes('/team/search?q=skyreader&tab=posts'));
  assert.ok(!all.links.some(link => link.includes('/issues/')));
  assert.match((await open('company pool', 'team', 'reader', 'posts')).text, /company pool update/);
  assert.match((await open('company pool', 'team', 'reader', 'tags')).text, /#company pool/);
});

test('repeating a query after a workspace or session switch never displays previous private results', async t => {
  const open = browser(t);
  assert.match((await open('hiddenprobe', 'foreign', 'owner')).text, /private decision/);
  const switched = await open('hiddenprobe', 'team', 'owner');
  assert.doesNotMatch(switched.first + switched.text, /private decision/);
  await open('hiddenprobe', 'foreign', 'owner');
  const denied = await open('hiddenprobe', 'foreign', 'reader');
  assert.doesNotMatch(denied.first + denied.text, /private decision/);
  assert.match(denied.text, /unavailable/i);
});

test('category tabs deny non-members by workspace ID and slug', async t => {
  await db.prisma.user.create({ data: { id: 'outsider', name: 'Outsider', email: 'outsider@example.test' } });
  let id;
  const { searchContent } = services(db.prisma, async () => ({ user: { id } }));
  for (const route of ['w', 'team']) {
    for (const [tab, field] of [['posts', 'posts'], ['people', 'users'], ['tags', 'tags']]) {
      await t.test(tab + ' on ' + route, async () => {
        id = 'reader';
        const allowed = await searchContent('company pool', tab, route);
        assert.ok(allowed[field].length > 0);
        id = 'outsider';
        assert.equal(await searchContent('company pool', tab, route), null);
      });
    }
  }
});

test('reopening after membership revocation hides cached work even during reauthorization', async t => {
  const open = browser(t);
  assert.match((await open(queryCases.key)).text, /Routine task 2/);
  await db.prisma.workspaceMember.updateMany({ where: { userId: 'reader' }, data: { status: false } });
  const denied = await open(queryCases.key);
  assert.doesNotMatch(denied.first + denied.text, /Routine task 2/);
  assert.match(denied.text, /unavailable/i);
});

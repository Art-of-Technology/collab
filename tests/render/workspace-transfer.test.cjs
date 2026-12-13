const { assert, test, load } = require('../security/helpers.cjs');
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<div id="root"></div>', { url: 'https://collab.test/workspaces/acme' });
global.window = dom.window;
global.document = dom.window.document;
global.IS_REACT_ACT_ENVIRONMENT = true;
const React = require('react');
const { createRoot } = require('react-dom/client');
const query = require('@tanstack/react-query');

const part = ({ children }) => React.createElement('div', null, children);
const parts = names => Object.fromEntries(names.split(' ').map(name => [name, part]));
const ui = {
  react: React, 'react/jsx-runtime': require('react/jsx-runtime'),
  'next/link': { default: part }, 'next/image': { default: () => null },
  'next/navigation': { useRouter: () => ({ push() {} }) },
  'lucide-react': new Proxy({}, { get: () => () => null }),
  '@/components/ui/button': { Button: React.forwardRef(({ asChild, variant, size, ...props }, ref) =>
    asChild ? props.children : React.createElement('button', { ...props, ref })) },
  '@/components/ui/badge': { Badge: part },
  '@/components/ui/user-avatar': { UserAvatar: () => null },
  '@/components/ui/custom-avatar': { CustomAvatar: () => null },
  '@/components/ui/select': parts('Select SelectTrigger SelectValue SelectContent SelectItem'),
  '@/components/ui/tabs': parts('Tabs TabsList TabsTrigger TabsContent'),
  '@/components/ui/card': parts('Card CardContent CardDescription CardHeader CardTitle'),
  '@/components/ui/dialog': { ...parts('DialogContent DialogDescription DialogFooter DialogHeader DialogTitle'),
    Dialog: ({ open, children }) => open ? children : null },
  '@/components/ui/input': { Input: 'input' }, '@/components/ui/label': { Label: 'label' },
  '@/app/(main)/workspaces/[workspaceId]/WorkspaceDetailsEditor': { default: () => null },
  '@/components/workspace/components/invitation': { InvitationsTab: () => null },
  './WorkspaceFeatureSettings': { WorkspaceFeatureSettings: () => null },
  '@/hooks/use-workspace-permissions': { useWorkspacePermissions: () => ({}) },
  '@/hooks/use-permissions': { useCanInviteMembers: () => ({}), useCanManageMembers: () => ({}) },
  '@/components/layout/PageHeader': { default: () => null },
  '@tanstack/react-query': query,
  '@/hooks/use-toast': { toast() {} },
};
const detail = id => ['workspaces', 'detailed', id];
const MemberRow = load('src/components/workspace/MemberRow.tsx', {
  ...ui, '@/lib/permission-types': load('src/lib/permission-types.ts'), '@/actions/workspace': {},
});
const candidates = [
  { userId: 'bob', name: 'Bob', level: 'OWNER' },
  { userId: 'eve', name: 'Eve', level: 'ADMIN' },
  { userId: 'jo', name: 'Jo', level: 'STANDARD' },
];
const handover = { previousOwnerId: 'alice', previousName: 'Alice', newOwnerId: 'bob', newName: 'Bob',
  createdAt: '2026-12-12T13:00:00.000Z' };
const workspace = (viewerLevel, primary = 'alice') => ({
  viewerLevel, id: 'w1', slug: 'acme', name: 'Acme', rolesViewerMayGrant: [],
  isOwner: viewerLevel === 'PRIMARY_OWNER', canManage: true,
  members: [{ userId: 'alice', name: 'Alice', level: 'OWNER' }, ...candidates,
    { userId: 'seat', name: 'Seat', agent: true }, { userId: 'off', name: 'Inactive', status: false }]
    .map(({ userId, name, level = 'STANDARD', agent = false, status = true }) => ({
      id: 'm-' + userId, user: { id: userId, name }, level: primary === userId ? 'PRIMARY_OWNER' : level,
      role: level, status, agent, mayManage: userId !== primary && userId !== 'alice' && !agent,
    })),
});
const button = text => [...document.querySelectorAll('button')].find(el =>
  el.textContent === text || el.getAttribute('aria-label') === text);
const click = el => React.act(async () => { assert.ok(el, 'expected a visible control'); el.click(); });
const picker = () => document.querySelector('select');
const input = () => document.querySelector('input');
const confirm = () => button('Transfer ownership');
const type = value => React.act(async () => {
  Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(input(), value);
  input().dispatchEvent(new dom.window.Event('input', { bubbles: true }));
});
async function open(name = 'Alice') {
  await click(button('More actions for ' + name));
  await click(button('Transfer ownership…'));
}
async function selectBob() {
  await open();
  await React.act(async () => {
    picker().value = 'bob';
    picker().dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  });
}
async function render(viewerLevel = 'PRIMARY_OWNER', primary = 'alice', overrides = {}) {
  const client = new query.QueryClient({ defaultOptions: { queries: { gcTime: Infinity, retry: false } } });
  const server = { data: workspace(viewerLevel, primary), candidates, history: [], posts: [], reads: [], ...overrides };
  const fetch = async (url, options) => {
    assert.equal(url, '/api/workspaces/w1/members/transfer');
    if (options.method === 'POST') {
      server.posts.push(JSON.parse(options.body));
      if (server.error) return Response.json({ error: server.error }, { status: 409 });
      server.data = workspace('OWNER', 'bob');
      server.history = [handover];
      server.candidates = [];
      return Response.json({ transferred: true });
    }
    server.reads.push(options.cache);
    return Response.json({ candidates: server.candidates, history: server.history });
  };
  if (server.cached) client.setQueryData(detail('acme'), server.cached);
  const deps = {
    ...ui, './MemberRow': MemberRow,
    '@/hooks/queries/useWorkspace': { workspaceKeys: { detailedWorkspace: detail },
      useDetailedWorkspaceById: id => query.useQuery({ queryKey: detail(id), queryFn: async () => server.data,
        staleTime: 300000, initialData: server.data }) },
    '@/hooks/queries/useWorkspaceMembers': load('src/hooks/queries/useWorkspaceMembers.ts', ui),
  };
  deps['./WorkspaceTransfer'] = load('src/components/workspace/WorkspaceTransfer.tsx', deps, { fetch });
  const Screen = load('src/components/workspace/WorkspaceDetailClient.tsx', deps, { fetch }).default;
  const root = createRoot(document.getElementById('root'));
  const initialWorkspace = server.data;
  await React.act(async () => root.render(React.createElement(query.QueryClientProvider, { client },
    React.createElement(Screen, { workspaceId: 'acme', initialWorkspace }))));
  return { server, client, close: async () => { await React.act(async () => root.unmount()); client.clear(); } };
}

test('only the primary sees the action on their own row', async () => {
  for (const level of [null, 'STANDARD', 'ADMIN', 'OWNER', 'PRIMARY_OWNER']) {
    const { close, server } = await render(level, 'alice', { history: [{ ...handover, previousName: null }] });
    try {
      if (['OWNER', 'PRIMARY_OWNER'].includes(level)) {
        assert.match(document.querySelector('time').parentElement.textContent, /alice.*Bob/);
      } else {
        assert.equal(server.reads.length, 0);
        assert.ok(!document.querySelector('time'));
      }
      await click(button('More actions for Bob'));
      assert.equal(button('Transfer ownership…'), undefined);
      const menu = button('More actions for Alice');
      assert.equal(!!menu, level === 'PRIMARY_OWNER');
      if (menu) { await click(menu); assert.ok(button('Transfer ownership…')); }
    } finally { await close(); }
  }
});

test('picker lists eligible people in rank order', async t => {
  const { close, server } = await render();
  t.after(close);
  await open();
  assert.deepEqual([...picker().options].map(o => o.textContent),
    ['Choose a person', 'Bob (Owner)', 'Eve (Admin)', 'Jo (Member)']);
  assert.ok(server.reads.length && server.reads.every(mode => mode === 'no-store'));
});

test('empty picker explains why', async t => {
  const { close, server } = await render();
  t.after(close);
  server.candidates = [];
  await open();
  assert.match(document.body.textContent, /another active person/i);
  assert.ok(!confirm() || confirm().disabled);
});

test('confirmation explains the exchange', async t => {
  const { close } = await render();
  t.after(close);
  await selectBob();
  for (const text of [/Bob becomes the primary owner/i, /delete/, /transfer the workspace/, /remove or demote Owners/, /stay .*as an Owner/])
    assert.match(document.body.textContent, text);
  for (const value of ['', 'acme', 'Acme ']) { await type(value); assert.ok(confirm().disabled); }
  await type('Acme');
  assert.equal(confirm().disabled, false);
});

test('cancel is inert', async t => {
  const { close, server } = await render();
  t.after(close);
  await selectBob();
  await type('Acme');
  const reads = server.reads.length;
  await click(button('Cancel'));
  assert.equal(picker(), null);
  assert.equal(server.posts.length, 0);
  assert.equal(server.reads.length, reads);
});

const settle = () => React.act(async () => new Promise(resolve => setTimeout(resolve, 10)));
test('one submission refreshes powers', async () => {
  const { close, server, client } = await render();
  try {
    await selectBob();
    await type('Acme');
    client.setQueryData(detail('w1'), server.data);
    client.setQueryData(['workspaceMembers', 'w1'], []);
    const submit = confirm();
    await React.act(async () => { submit.click(); submit.click(); });
    await settle();
    assert.deepEqual(server.posts, [{ recipientId: 'bob', workspaceName: 'Acme' }]);
    assert.ok(client.getQueryState(detail('w1')).isInvalidated);
    assert.ok(client.getQueryState(['workspaceMembers', 'w1']).isInvalidated);
    assert.equal(client.getQueryData(detail('acme')).viewerLevel, 'OWNER');
    assert.ok(!button('More actions for Alice'));
    assert.match([...document.querySelectorAll('[data-member]')].find(row => row.textContent.includes('Bob')).textContent, /Primary owner/);
    assert.match(document.querySelector('time').parentElement.textContent, /Alice.*Bob/);
    assert.equal(document.querySelector('time').dateTime, handover.createdAt);
  } finally { await close(); }
  const bob = await render('PRIMARY_OWNER', 'bob', { cached: workspace('OWNER') });
  await settle();
  try { await open('Bob'); assert.ok(picker()); } finally { await bob.close(); }
});

test('conflict refreshes without retry', async t => {
  const { close, server, client } = await render();
  t.after(close);
  await selectBob();
  await type('Acme');
  server.error = 'Refresh the workspace and try again';
  server.data = { ...server.data, name: 'Renamed' };
  server.candidates = candidates.slice(1);
  await click(confirm());
  await settle();
  assert.match(document.body.textContent, /Refresh the workspace and try again/);
  assert.equal(client.getQueryData(detail('acme')).name, 'Renamed');
  if (!picker()) await open();
  assert.equal(picker().value, '');
  assert.doesNotMatch(picker().textContent, /Bob/);
  assert.equal(input().value, '');
  assert.ok(confirm().disabled);
  assert.equal(server.posts.length, 1);
});

test('a primary owner without an active membership can still open their own menu', async () => {
  for (const missing of [true, false]) {
    const data = workspace('PRIMARY_OWNER');
    data.owner = data.members[0].user;
    if (missing) data.members.shift();
    else data.members[0].status = false;
    const { close } = await render('PRIMARY_OWNER', 'alice', { data });
    try { await open(); assert.ok(picker()); } finally { await close(); }
  }
});

test('duplicate names identify the selected account through confirmation', async t => {
  const { close, server } = await render('PRIMARY_OWNER', 'alice', {
    candidates: ['bob', 'bob2'].map(userId => ({ userId, name: 'Alex Smith', level: 'OWNER' })),
  });
  t.after(close);
  await selectBob();
  assert.match(picker().options[1].textContent, /Alex Smith.*\bbob\b/);
  assert.match(picker().options[2].textContent, /Alex Smith.*\bbob2\b/);
  assert.match(document.querySelector('ul[aria-live]').textContent, /Alex Smith.*\bbob\b.*becomes/);
  await type('Acme');
  await click(confirm());
  await settle();
  assert.equal(server.posts[0].recipientId, 'bob');
});

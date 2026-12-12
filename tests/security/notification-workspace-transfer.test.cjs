const { assert, test, load, matches } = require('./helpers.cjs');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

const input = {
  workspaceName: 'Acme', senderId: 'alice', senderName: 'Alice',
  recipientId: 'bob', recipientName: 'Bob', ownerIds: ['alice', 'bob', 'bob', 'eve'],
};

function writer() {
  // No global database, mail, push or network clients are available in this sandbox.
  return load('src/lib/notification-workspace-transfer.ts').writeTransferNotices;
}

test('one inbox row per distinct Owner', async () => {
  const rows = [];
  const tx = { notification: { createMany: async ({ data }) => {
    rows.push(...data);
    return { count: data.length };
  } } };
  await writer()(tx, input);
  assert.deepEqual(rows.map(row => row.userId).sort(), ['alice', 'bob', 'eve']);
  for (const row of rows) {
    assert.equal(row.senderId, 'alice');
    assert.equal(row.type, 'WORKSPACE_TRANSFER');
    assert.equal(row.content, row.userId === 'bob'
      ? 'Alice made you the primary owner of Acme'
      : 'Alice made Bob the primary owner of Acme');
  }
});

test('only in-app and only through tx', async () => {
  const failure = new Error('transaction failed');
  const tx = { notification: { createMany: async () => { throw failure; } } };
  await assert.rejects(writer()(tx, input), error => error === failure);
});

test('recipient inbox displays literal names', async () => {
  const row = {
    id: 'notice', userId: 'bob', type: 'WORKSPACE_TRANSFER', postId: null, commentId: null,
    createdAt: new Date().toISOString(), read: false,
    content: '<b>Alice</b> made you the primary owner of @[Acme](id) & #[Team](id)',
  };
  let user = { id: 'bob' };
  const list = load('src/app/api/notifications/route.ts', {
    '@/lib/session': { getCurrentUser: async () => user },
    '@/lib/prisma': { prisma: { notification: { findMany: async ({ where }) => [row].filter(r => matches(r, where)) } } },
    'next/server': { NextResponse: Response },
  }, { URL }).GET;
  const inbox = async () => (await list(new Request('https://example.test/api/notifications'))).json();
  const notifications = await inbox();
  assert.deepEqual(notifications, [row]);
  user = { id: 'eve' };
  assert.deepEqual(await inbox(), []);

  const List = load('src/app/(main)/[workspaceId]/notifications/components/VirtualNotificationsList.tsx', {
    react: { ...React, default: React }, 'react/jsx-runtime': require('react/jsx-runtime'),
    '@/components/ui/checkbox': { Checkbox: () => null },
    '@/components/ui/button': { Button: () => null },
    '@/lib/utils': { cn: () => '' }, 'lucide-react': {}, 'date-fns': { formatDistanceToNow: () => 'now' },
    '@tanstack/react-virtual': { useVirtualizer: ({ count }) => ({
      getTotalSize: () => count * 56,
      getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: index, start: index * 56, size: 56 })),
    }) },
    '@/components/ui/collab-text': { CollabText: () => 'parsed mentions' },
    '@/components/ui/markdown-content': { MarkdownContent: () => 'parsed markup' },
  }).default;
  const html = renderToStaticMarkup(React.createElement(List, {
    notifications, groupBy: 'date', selectedNotifications: new Set(),
  }));
  assert.ok(html.includes('&lt;b&gt;Alice&lt;/b&gt; made you the primary owner of @[Acme](id) &amp; #[Team](id)'));
});

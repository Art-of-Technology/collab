const { assert, test, load } = require('../security/helpers.cjs');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

async function render(userId, workspaceId = 'team') {
  const jsx = require('react/jsx-runtime');
  const viewer = load('src/components/pages/PageViewer.tsx', {
    'react/jsx-runtime': jsx,
    'next/link': { default: 'a' },
    './PageVisibilityControl': { PageVisibilityControl: () => React.createElement('button', null, 'Visibility') },
  });
  class HostedPageError extends Error { status = 404; }
  const route = load('src/app/(main)/[workspaceId]/pages/[pageId]/page.tsx', {
    'react/jsx-runtime': jsx,
    'next/navigation': { notFound: () => { throw new Error('not-found'); } },
    '@/components/pages/PageViewer': viewer,
    '@/lib/session': { getCurrentUser: async () => ({ id: userId }) },
    '@/lib/hosted-pages': {
      HostedPageError,
      readPage: async (actor, id) => {
        assert.equal(actor, userId);
        assert.equal(id, 'p');
        if (actor === 'outsider') throw new HostedPageError();
        return { id, title: 'Plan', createdById: 'seat', ownerId: 'owner', workspaceId: 'w',
          issueId: 'i', updatedAt: new Date(), version: 2, visibility: 'workspace', sharedWith: [] };
      },
    },
    '@/lib/workspace-authority': {
      getWorkspaceAuthority: async () => ({ level: userId === 'admin' ? 'ADMIN' : 'STANDARD' }),
      may: (actor, action) => actor.level === 'ADMIN' && action === 'content.manage',
    },
    '@/lib/prisma': { prisma: {
      workspace: { findUnique: async () => ({ id: 'w', slug: 'team', name: 'Team', ownerId: 'owner' }) },
      user: {
        findUnique: async () => ({ name: 'Planner' }),
        findMany: async () => { assert.notEqual(userId, 'reader'); return []; },
      },
    } },
  });
  return renderToStaticMarkup(await route.default({ params: Promise.resolve({ pageId: 'p', workspaceId }) }));
}

test('viewer identifies the author, version and issue outside an isolated frame', async () => {
  const html = await render('reader');
  assert.match(html, /original creator: Planner/i);
  assert.match(html, /v2/);
  assert.match(html, /href="\/team\/issues\/i"/);
  const frame = html.match(/<iframe[^>]*>/)[0];
  for (const attr of ['src="/api/pages/p/content?version=2"', 'sandbox="allow-scripts allow-forms"', 'title="Plan"']) {
    assert.ok(frame.includes(attr));
  }
  assert.match(frame, /referrerpolicy="no-referrer"/i);
  assert.doesNotMatch(frame, /allow-same-origin/);
  assert.doesNotMatch(html, /Visibility/);
});

test('owner and workspace administrator can manage visibility', async () => {
  for (const actor of ['owner', 'admin']) assert.match(await render(actor, 'w'), /Visibility/);
});

test('unreadable pages and wrong workspace paths resolve to not-found', async () => {
  await assert.rejects(render('outsider'), /not-found/);
  await assert.rejects(render('owner', 'wrong'), /not-found/);
});

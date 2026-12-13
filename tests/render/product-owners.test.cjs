const { assert, test, load } = require('../security/helpers.cjs');
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<div id="root"></div>');
global.window = dom.window;
global.document = dom.window.document;
global.IS_REACT_ACT_ENVIRONMENT = true;
const React = require('react');
const { createRoot } = require('react-dom/client');

test('manage two owners and clear', async () => {
  const people = [{ id: 'a', name: 'Sam (sam@example.test)' }, { id: 'b', name: 'Sam (b)' }];
  let userIds = [];
  const calls = [];
  const { ProductOwnersField } = load('src/components/agents/ProductOwnersField.tsx', {
    react: React, 'react/jsx-runtime': require('react/jsx-runtime'),
    '@/components/ui/button': { Button: 'button' },
  }, { fetch: async (url, options = {}) => {
    assert.equal(url, '/api/workspaces/w/projects/p/product-owners');
    calls.push(options.method ?? 'GET');
    if (options.method === 'PATCH') userIds = JSON.parse(options.body).userIds;
    return { ok: true, json: async () => ({ people, userIds }) };
  } });
  const root = createRoot(document.getElementById('root'));
  const reload = key => React.act(async () => root.render(React.createElement(ProductOwnersField, { key, workspaceId: 'w', projectSlug: 'p' })));
  const boxes = () => [...document.querySelectorAll('input[type=checkbox]')];
  async function toggleBothAndSave() {
    for (const box of boxes()) await React.act(async () => box.click());
    await React.act(async () => document.querySelector('button').click());
  }
  try {
    await reload(1);
    assert.deepEqual(boxes().map(box => box.labels[0].textContent.trim()), ['Sam (sam@example.test)', 'Sam (b)']);
    await toggleBothAndSave();
    assert.deepEqual(userIds, ['a', 'b']);
    await reload(2);
    assert.deepEqual(boxes().map(box => box.checked), [true, true]);
    await toggleBothAndSave();
    await reload(3);
    assert.deepEqual(boxes().map(box => box.checked), [false, false]);
    assert.match(document.body.textContent, /No product owners/);
    assert.deepEqual(calls, ['GET', 'PATCH', 'GET', 'PATCH', 'GET']);
  } finally { await React.act(async () => root.unmount()); }
});

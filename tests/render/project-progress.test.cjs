const { assert, test, load } = require('../security/helpers.cjs');
const { JSDOM } = require('jsdom');
const React = require('react');

const folder = 'src/app/(main)/[workspaceId]/projects/[projectSlug]';
const card = (id, title, group, fields) => ({
  id, issueKey: id, title, group, status: group, wave: null, pulls: [], releaseChecks: null,
  blocks: [], dependsOn: [], ...fields,
});
const epic = { ...card('DEMO-1', 'Launch', 'blocked'), type: 'EPIC' };
const empty = { ...epic, id: 'empty', issueKey: 'DEMO-6', title: 'Empty epic' };
const done = card('DEMO-2', 'Build the form', 'done');
const current = card('DEMO-3', 'Review the form', 'in_review', {
  dependsOn: [done], wave: 1,
  pulls: [{ number: 42, state: 'MERGED', url: 'https://github.com/demo/example/pull/42', checks: 2, passed: 1 }],
});
const release = card('DEMO-4', 'Handover', 'todo', {
  dependsOn: [current], releaseChecks: [{ text: 'Smoke test', checked: true }, { text: 'Sign off', checked: false }],
});
const cards = [{ ...done, blocks: [current] }, { ...current, blocks: [release] }, release, card('DEMO-5', 'Withdrawn', 'cancelled')];
const byText = (label, scope = document) => [...scope.querySelectorAll('button')].find(button => button.textContent.trim() === label);
const click = button => React.act(async () => button.click());
const selected = () => document.querySelector('[aria-label="Selected issue"]');
const list = () => document.querySelector('[aria-label="Work list"]');

async function mount(t) {
  const dom = new JSDOM('<main></main>', { url: 'https://example.test/space/projects/studio?tab=work' });
  global.window = dom.window;
  global.document = dom.window.document;
  global.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = require('react-dom/client');
  const root = createRoot(document.querySelector('main'));
  t.after(async () => {
    await React.act(async () => root.unmount());
    dom.window.close();
    delete global.window;
    delete global.document;
    delete global.IS_REACT_ACT_ENVIRONMENT;
  });
  const deps = {
    'next/navigation': { useSearchParams: () => {
      const [query, change] = React.useState(window.location.search);
      window.history.replaceState = (_, __, url) => change(url);
      return new URLSearchParams(query);
    } },
    'react/jsx-runtime': require('react/jsx-runtime'), react: React,
    'next/link': { default: ({ scroll, prefetch, ...props }) => React.createElement('a', props) },
    '@/components/issue/IssueDetailModal': { IssueDetailModal: 'aside' },
    '@/hooks/useIssueModalUrlState': { useIssueModalUrlState: () => ({ setSelectedIssueId() {} }) },
    '@/lib/utils': { cn: (...values) => values.filter(Boolean).join(' ') },
    '@tanstack/react-query': { useQuery: ({ queryKey }) => ({
      data: queryKey.at(-1) === empty.id ? { epic: empty, cards: [] } : { epic, cards }, refetch() {},
    }) },
  };
  deps['./ProjectProgress'] = load(folder + '/ProjectProgress.tsx', deps, { window, document });
  const { ProjectWork } = load(folder + '/ProjectWork.tsx', deps, { window, URLSearchParams });
  const render = (id, work) => React.act(async () => root.render(React.createElement(ProjectWork, {
    base: '/space/projects/' + id, milestoneId: null, noMilestone: false, hasForge: false,
    summary: { project: { id }, overview: { work, milestones: [] }, statusDistribution: [] },
  })));
  await render('studio', [empty, { ...empty, id: 'loading', issueKey: 'DEMO-7', title: 'Another epic' }, ...cards, epic]);
  await click(byText('Progress'));
  return render;
}

test('keeps epic totals stable while filtering and following dependencies', async t => {
  await mount(t);
  assert.match(document.body.textContent, /1 of 4 issues marked done/i);
  await click(byText('Current & next', list()));
  assert.match(list().textContent, /2 of 4 shown/);
  assert.doesNotMatch(list().textContent, /Withdrawn|Build the form/);
  await click(byText('Done', list()));
  assert.match(list().textContent, /1 of 4 shown/);
  assert.doesNotMatch(list().textContent, /Withdrawn/);
  assert.match(document.body.textContent, /1 of 4 issues marked done/i);
  await click(byText('All', list()));
  const search = document.querySelector('input[type=search]');
  await React.act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(search, '#42');
    search.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  assert.match(list().textContent, /1 of 4 shown/);
  assert.match(selected().textContent, /Review the form/);
  await click([...selected().querySelectorAll('button')].find(b => b.textContent.includes('DEMO-2')));
  assert.match(selected().querySelector('h2,h3').textContent, /Build the form/);
  assert.match(document.body.textContent, /1 of 4 issues marked done/i);
});

test('separates issue state, merged pulls and verified release checks', async t => {
  await mount(t);
  assert.match(document.body.textContent, /1 of 1 pull requests? merged/i);
  assert.match(document.body.textContent, /1 of 2 release checks/i);
  assert.match(document.body.textContent, /Smoke test/);
  assert.match(document.body.textContent, /1 cancelled/i);
  assert.match(selected().textContent, /1 of 2 checks/);
  assert.equal(selected().querySelector('a').getAttribute('href'), '/space/issues/DEMO-3');
  assert.equal(selected().querySelector('a[href$="/pull/42"]').hostname, 'github.com');
  assert.match(document.body.textContent, /1 of 4 issues marked done/i);
});

test('returns keyboard focus to the work list and handles empty results', async t => {
  const render = await mount(t);
  const row = [...list().querySelectorAll('button')].find(b => b.textContent.includes('Handover'));
  await click(row);
  assert.ok(selected().contains(document.activeElement));
  await click(byText('Back to work list', selected()));
  assert.equal(document.activeElement, row);
  const select = document.querySelector('select');
  await React.act(async () => {
    select.value = 'DEMO-6';
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
  assert.match(document.body.textContent, /no direct children/i);
  assert.doesNotMatch(document.body.textContent, /Smoke test|DEMO-3/);
  await React.act(async () => {
    select.value = 'DEMO-7';
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
  assert.match(document.body.textContent, /Loading progress/);
  assert.doesNotMatch(document.body.textContent, /Smoke test|DEMO-3/);
  await render('another-project', []);
  assert.match(document.body.textContent, /no epics/i);
  assert.doesNotMatch(document.body.textContent, /Launch|DEMO-1|Handover/);
});

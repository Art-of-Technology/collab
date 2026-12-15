const { assert, test, load } = require('../security/helpers.cjs');
const { JSDOM } = require('jsdom');
const React = require('react');

const folder = 'src/app/(main)/[workspaceId]/projects/[projectSlug]';
const card = (id, title, group, fields) => ({
  id: 'id-' + id, issueKey: id, title, group, status: group, wave: null, pulls: [], releaseChecks: null,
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
const searchFor = value => React.act(async () => {
  const search = list().querySelector('input[type=search]');
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(search, value);
  search.dispatchEvent(new window.Event('input', { bubbles: true }));
});

async function mount(t, rows = cards, initial = '', parent = epic) {
  const dom = new JSDOM('<main></main>', { url: 'https://example.test/space/projects/studio?tab=work' + initial });
  global.window = dom.window;
  global.document = dom.window.document;
  global.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = require('react-dom/client');
  const root = createRoot(document.querySelector('main'));
  const replace = window.history.replaceState.bind(window.history);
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
      window.history.replaceState = (_, __, url) => { replace(null, '', url); change(window.location.search); };
      return new URLSearchParams(query);
    } },
    'react/jsx-runtime': require('react/jsx-runtime'), react: React,
    'next/link': { default: ({ scroll, prefetch, ...props }) => React.createElement('a', props) },
    '@/components/issue/IssueDetailModal': { IssueDetailModal: 'aside' },
    '@/hooks/useIssueModalUrlState': { useIssueModalUrlState: () => ({ setSelectedIssueId() {} }) },
    '@/lib/utils': { cn: (...values) => values.filter(Boolean).join(' ') },
    '@tanstack/react-query': { useQuery: ({ queryKey }) => ({
      data: queryKey.at(-1) === empty.id ? { epic: empty, cards: [] } : { epic: parent, cards: rows },
      dataUpdatedAt: Date.UTC(2026, 0, 1), refetch() {},
    }) },
  };
  deps['./ProjectProgress'] = load(folder + '/ProjectProgress.tsx', deps, { window, document });
  const { ProjectWork } = load(folder + '/ProjectWork.tsx', deps, { window, URLSearchParams });
  const render = (id, work) => React.act(async () => root.render(React.createElement(ProjectWork, {
    base: '/space/projects/' + id, milestoneId: null, noMilestone: false, hasForge: false,
    summary: { project: { id }, overview: { work, milestones: [] }, statusDistribution: [] },
  })));
  await render('studio', [empty, { ...empty, id: 'loading', issueKey: 'DEMO-7', title: 'Another epic' }, ...rows, parent]);
  if (!initial) await click(byText('Progress'));
  return render;
}

test('keeps the initial epic in a shared Progress URL even if the project changes', async t => {
  const render = await mount(t, cards, '&view=progress');
  assert.equal(new URLSearchParams(window.location.search).get('epic'), epic.issueKey);
  await render('studio', [empty]);
  assert.match(document.body.textContent, /epic is unavailable/i);
  assert.doesNotMatch(document.body.textContent, /no direct children|Smoke test|Fetched/i);
});

test('links by stable issue ID and excludes cancellations from open blockers', async t => {
  const closed = card('DEMO-3', 'Same key in another project', 'cancelled', { id: 'other-project-id' });
  const rows = [{ ...current, dependsOn: [closed], pulls: [{ ...current.pulls[0], unverified: 1 }] }];
  await mount(t, rows);
  assert.equal(document.querySelector('a').getAttribute('href'), '/space/issues/' + epic.id);
  assert.ok(selected().querySelector('a[href="/space/issues/other-project-id"]'));
  assert.doesNotMatch(document.body.textContent, /Waiting on DEMO-3/);
  assert.match(selected().textContent, /0 of 1 prerequisites done/);
  assert.match(selected().textContent, /1 unverified/i);
});

test('keeps direct epic blockers above the filtered list without counting the epic or its PRs', async t => {
  const blocker = card('EXT-1', 'Approve wording', 'in_progress', { id: 'external-id' });
  const parent = { ...epic, group: 'todo', status: 'Ready', dependsOn: [done, cards[3], blocker], blocks: [current], pulls: current.pulls };
  await mount(t, [done], '', parent);
  await click(byText('Current & next', list()));
  const hold = [...document.querySelectorAll('details')].find(item => item.querySelector('summary').textContent.includes('Epic on hold'));
  assert.match(hold.querySelector('summary').textContent, /DEMO-1 needs EXT-1/);
  assert.ok(hold.querySelector('a[href="/space/issues/external-id"]'));
  assert.match(hold.querySelector('a[href="/space/issues/id-DEMO-3"]').textContent, /blocks DEMO-3/);
  assert.doesNotMatch(hold.querySelector('summary').textContent, /DEMO-2|DEMO-5/);
  assert.match(hold.querySelector('a[href="/space/issues/id-DEMO-2"]').textContent, /DEMO-2 · done/);
  assert.match(hold.querySelector('a[href="/space/issues/id-DEMO-5"]').textContent, /DEMO-5 · cancelled/);
  assert.doesNotMatch(hold.textContent, /needs DEMO-[25]/);
  assert.match(document.body.textContent, /1 of 1 issues marked done/);
  assert.doesNotMatch(document.body.textContent, /pull requests merged/);
  assert.match(list().textContent, /0 of 1 shown/);
});

test('shows the epic hold without children and leaves cancelled prerequisites closed', async t => {
  const parent = { ...epic, group: 'todo', status: 'Ready', dependsOn: [cards[3], current] };
  await mount(t, [], '', parent);
  assert.match(document.querySelector('summary').textContent, /DEMO-1 needs DEMO-3/);
  assert.doesNotMatch(document.querySelector('summary').textContent, /DEMO-5/);
  assert.doesNotMatch(document.body.textContent, /issues marked done/);
  assert.match(document.body.textContent, /No direct children/);
  assert.equal(list(), null);
});

test('links a completed milestone and closed downstream work without opening a hold or adding children', async t => {
  const milestone = card('PLAN-7', 'Launch milestone', 'done', { id: 'milestone-id', type: 'MILESTONE' });
  const parent = { ...epic, group: 'todo', status: 'Ready', dependsOn: [milestone], blocks: [done, cards[3]] };
  await mount(t, [], '', parent);
  const hold = document.querySelector('details');
  assert.match(hold.querySelector('summary').textContent, /No open blockers recorded/);
  assert.doesNotMatch(hold.textContent, /DEMO-1 needs|DEMO-1 blocks/);
  assert.match(hold.querySelector('a[href="/space/issues/milestone-id"]').textContent, /PLAN-7 · done/);
  assert.match(hold.querySelector('a[href="/space/issues/id-DEMO-2"]').textContent, /DEMO-2 · done/);
  assert.match(hold.querySelector('a[href="/space/issues/id-DEMO-5"]').textContent, /DEMO-5 · cancelled/);
  assert.equal(list(), null);
});

test('keeps closed epics and cancelled prerequisites out of the hold', async t => {
  const parent = { ...epic, group: 'cancelled', status: 'Withdrawn', dependsOn: [current], blocks: [release] };
  await mount(t, [{ ...current, dependsOn: [cards[3]] }], '', parent);
  assert.match(document.body.textContent, /No open blockers recorded/);
  assert.doesNotMatch(document.body.textContent, /DEMO-1 needs|DEMO-1 blocks|Waiting on DEMO-5/);
  assert.ok(document.querySelector('details a[href="/space/issues/id-DEMO-3"]'));
  assert.ok(document.querySelector('details a[href="/space/issues/id-DEMO-4"]'));
});

test('keeps the recorded check count and source when all results are unknown', async t => {
  const pr = current.pulls[0];
  await mount(t, [{ ...current, pulls: [
    { ...pr, passed: 0, unverified: 2 },
    { ...pr, number: 43, url: 'https://github.com/demo/example/pull/43', checks: 0, passed: 0, unverified: 0 },
  ] }]);
  const unknown = selected().querySelector('a[href$="/42/checks"]').textContent;
  assert.match(unknown, /2 checks unverified/i);
  assert.doesNotMatch(unknown, /passed|failed/i);
  assert.match(selected().querySelector('a[href$="/43/checks"]').textContent, /no checks recorded/i);
  assert.match(document.body.textContent, /Fetched \d/);
  assert.ok(byText('Refresh'));
});

test('keeps numbered instructions unverified next to checked release work', async t => {
  await mount(t, [{ ...release, releaseChecks: [{ text: 'Smoke test', checked: true }, { text: 'Announce', checked: null }] }]);
  assert.match(document.body.textContent, /Release checks unverified/);
  assert.match(document.body.textContent, /Unverified\s*Announce/);
  assert.doesNotMatch(document.body.textContent, /release checks marked done/);
});

test('keeps epic totals stable while filtering and following dependencies', async t => {
  await mount(t);
  assert.equal(new URLSearchParams(window.location.search).get('epic'), epic.issueKey);
  assert.match(document.body.textContent, /1 of 4 issues marked done/i);
  await click(byText('Current & next', list()));
  assert.match(list().textContent, /2 of 4 shown/);
  assert.doesNotMatch(list().textContent, /Withdrawn|Build the form/);
  await click(byText('Done', list()));
  assert.match(list().textContent, /1 of 4 shown/);
  assert.doesNotMatch(list().textContent, /Withdrawn/);
  assert.match(document.body.textContent, /1 of 4 issues marked done/i);
  await click(byText('All', list()));
  await searchFor('#42');
  assert.match(list().textContent, /1 of 4 shown/);
  assert.match(selected().textContent, /Review the form/);
  await click([...selected().querySelectorAll('button')].find(b => b.textContent.includes('DEMO-2')));
  assert.match(selected().querySelector('h2,h3').textContent, /Build the form/);
  assert.match(document.body.textContent, /1 of 4 issues marked done/i);
});

test('scrolls only on explicit selection, after the filtered list and selected issue update', async t => {
  const rows = [...cards, ...Array.from({ length: 10 }, (_, i) => card('EXTRA-' + i, 'Task ' + i, 'todo'))];
  const render = await mount(t, rows);
  assert.notEqual(document.activeElement, selected());
  const scrolls = [];
  selected().scrollIntoView = () => scrolls.push({
    title: selected().querySelector('h3').textContent,
    rows: list().querySelectorAll('li').length,
    focused: document.activeElement === selected(),
  });
  await click(byText('Current & next', list()));
  const search = list().querySelector('input[type=search]');
  search.focus();
  await searchFor('#42');
  assert.equal(document.activeElement, search);
  assert.equal(list().querySelectorAll('li').length, 1);
  assert.deepEqual(scrolls, []);
  await click(document.querySelector('[aria-label="Show DEMO-2"]'));
  const expanded = { title: 'Build the form', rows: 14, focused: true };
  assert.deepEqual(scrolls, [expanded]);
  await click(byText('Back to work list', selected()));
  const row = list().querySelector('li button[aria-pressed="true"]');
  assert.equal(document.activeElement, row);
  assert.match(row.textContent, /Build the form/);
  await render('studio', [...rows, epic]);
  assert.equal(document.activeElement, row);
  assert.deepEqual(scrolls, [expanded]);
  await click(row);
  assert.deepEqual(scrolls, [expanded, expanded]);
});

test('separates issue state, merged pulls and verified release checks', async t => {
  await mount(t);
  assert.match(document.body.textContent, /1 of 1 pull requests? merged/i);
  assert.match(document.body.textContent, /1 of 2 release checks/i);
  assert.match(document.body.textContent, /Smoke test/);
  assert.match(document.body.textContent, /1 cancelled/i);
  assert.match(selected().textContent, /1 of 2 checks/);
  assert.equal(selected().querySelector('a').getAttribute('href'), '/space/issues/' + current.id);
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
  assert.doesNotMatch(document.body.textContent, /Smoke test|DEMO-3|Fetched/);
  await render('another-project', []);
  assert.match(document.body.textContent, /no epics/i);
  assert.doesNotMatch(document.body.textContent, /Launch|DEMO-1|Handover/);
});

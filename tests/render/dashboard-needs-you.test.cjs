const { assert, test, load } = require('../security/helpers.cjs');
const React = require('react');
const jsx = require('react/jsx-runtime');
const { renderToStaticMarkup } = require('react-dom/server');
const { createRequire } = require('node:module');
const { JSDOM } = createRequire(require.resolve('isomorphic-dompurify'))('jsdom');

const components = 'src/app/(main)/[workspaceId]/dashboard/components/';
const dependencies = {
  react: React, 'react/jsx-runtime': jsx,
  '@/lib/utils': load('src/lib/utils.ts', { clsx: require('clsx'), 'tailwind-merge': require('tailwind-merge') }),
};
const relativeTime = load(components + 'RelativeTime.tsx', dependencies);
let refresh, request;
const panel = load(components + 'NeedsYouPanel.tsx', {
  ...dependencies,
  'next/navigation': { useRouter: () => ({ refresh: () => refresh() }) },
}, { fetch: (...args) => request(...args) });
const overview = load(components + 'WorkspaceOverview.tsx', {
  ...dependencies, './RelativeTime': relativeTime, './NeedsYouPanel': panel,
  '@/components/ui/page-layout': load('src/components/ui/page-layout.tsx', dependencies),
  '@/components/ui/page-header': load('src/components/ui/page-header.tsx', dependencies),
  ...Object.fromEntries(['DashboardRefresh', 'ProjectsPanel', 'AgentsNowPanel', 'ShippedPanel', 'DueSoonPanel']
    .map(name => ['./' + name, { default: () => null }])),
}, { URL, URLSearchParams }).default;

test('each chip is a link that keeps the scope and shows its exact count', () => {
  const now = '2026-11-21T12:00:00Z';
  const since = '2026-11-21T10:00:00.000Z';
  const item = {
    id: 'review:r1', kind: 'review', issue: { id: 'r1', issueKey: 'REL-1', title: 'Check release',
      project: { id: 'project', slug: 'release', name: 'Release', color: null } },
    seat: { id: 'seat', name: 'Developer' }, since, ask: 'none', pullRequestUrl: 'https://forge.example.test/team/repo/pulls/7',
  };
  const document = JSDOM.fragment(renderToStaticMarkup(React.createElement(overview, {
    workspaceSlug: 'work', scope: 'mine', kind: 'review', q: 'release plans', dormant: true, page: 2, now, updatedAt: now,
    issues: { kind: 'denied' }, repositories: { kind: 'denied' }, agentsNow: null, shipped: null,
    needsYou: { kind: 'ready', counts: { question: 53, review: 24, failed: 0, due: 2 },
      items: Array.from({ length: 20 }, (_, index) => ({ ...item, id: `review:r${index}`, pullRequestUrl: index ? null : item.pullRequestUrl })), oldestQuestion: null },
  })));
  const section = document.querySelector('#needs-you');
  assert.match(section.querySelector('h2').textContent, /Needs you\s+79/);
  const chips = [...section.querySelectorAll('nav a')];
  assert.deepEqual(chips.map(link => link.textContent.trim()), ['All 79', 'From seats 53', 'Reviews 24', 'Failed runs 0', 'My issues 2']);
  const urls = chips.map(link => new URL(link.getAttribute('href'), 'https://collab.example.test'));
  assert.deepEqual(urls.map(url => url.searchParams.get('kind')), [null, 'question', 'review', 'failed', 'due']);
  for (const { searchParams } of urls) {
    assert.equal(searchParams.get('scope'), 'mine');
    assert.equal(searchParams.get('q'), 'release plans');
    assert.equal(searchParams.get('dormant'), '1');
    assert.equal(searchParams.get('page'), '2');
  }
  assert.equal(chips[2].getAttribute('aria-current'), 'page');
  const [first, second] = section.querySelectorAll('li');
  assert.match(first.textContent, /Waiting on you.*Check release.*REL-1.*Release.*Developer.*2 h ago/);
  assert.equal(first.querySelector('time').getAttribute('datetime'), since);
  assert.equal(first.querySelector('time').getAttribute('title'), since);
  assert.equal(first.querySelector('a[target="_blank"]').getAttribute('href'), item.pullRequestUrl);
  assert.equal(second.querySelector('a').getAttribute('href'), '/work/issues/REL-1');
  assert.match(section.textContent, /Showing 20 of 24/);
});

test('a due row uses the UTC day and keeps its exact timestamp', () => {
  const now = '2026-11-21T23:50:00.000Z';
  const since = '2026-11-22T00:05:00.000Z';
  const document = JSDOM.fragment(renderToStaticMarkup(React.createElement(panel.default, {
    workspaceSlug: 'work', now, kind: 'due', kindHrefs: { all: '?', due: '?kind=due' },
    data: {
      kind: 'ready', counts: { question: 0, review: 0, failed: 0, due: 1 },
      items: [{ id: 'due:d1', kind: 'due', since, seat: null, issue: {
        id: 'd1', issueKey: 'REL-1', title: 'Cut release', project: { name: 'Release' },
      } }],
    },
  })));
  const time = document.querySelector('time');
  assert.equal(time.textContent, 'due tomorrow');
  assert.equal(time.getAttribute('datetime'), since);
  assert.equal(time.getAttribute('title'), since);
});

const now = '2026-11-21T12:00:00.000Z';
const makeItem = (kind, id, extra = {}) => ({
  id: `${kind}:${id}`, kind, canAct: true, since: now,
  issue: { id, issueKey: id.toUpperCase(), title: id, project: { id: 'project', name: 'Release' } },
  seat: { id: 'seat', name: 'Developer' }, question: 'Check the result and tell me whether to continue.',
  ask: kind === 'question' ? 'here' : 'none', options: kind === 'question' ? ['continue'] : [], suggested: null, replyOn: null,
  runId: kind === 'failed' ? 'old-run' : kind === 'due' ? null : `stop-of-${id}`,
  ...extra,
});

async function interact(items, exercise, respond = async () => Response.json({ authorId: 'viewer' }, { status: 201 })) {
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://collab.example.test/work/dashboard' });
  const previous = { window: global.window, document: global.document, IS_REACT_ACT_ENVIRONMENT: global.IS_REACT_ACT_ENVIRONMENT };
  Object.assign(global, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.getElementById('root');
  const root = require('react-dom/client').createRoot(container);
  const calls = [];
  let refreshes = 0;
  let refreshedItems = items;
  const pages = [];
  const render = (rows, kind, loadMore) => {
    const counts = { question: 0, review: 0, failed: 0, due: 0 };
    for (const row of rows) counts[row.kind]++;
    const selected = kind ? rows.filter(row => row.kind === kind) : rows;
    root.render(React.createElement(panel.default, {
      workspaceSlug: 'work', now, kind, kindHrefs: { all: '/work/dashboard' },
      data: { kind: 'ready', counts, prefixHash: 'prefix-20', items: selected.slice(0, 20) },
      loadMoreAction: loadMore ?? (async (offset, prefixHash) => {
        pages.push([offset, prefixHash]);
        return { kind: 'ready', counts, prefixHash: `prefix-${offset + 20}`, items: selected.slice(offset, offset + 20) };
      }),
    }));
  };
  refresh = () => { refreshes++; render(refreshedItems); };
  request = (...args) => { calls.push(args); return respond(...args); };
  const row = index => container.querySelectorAll('li')[index];
  const click = async (label, index = 0, repeat = 1) => {
    const button = [...row(index).querySelectorAll('button')].find(element => element.textContent === label);
    assert.ok(button, `Expected the row button "${label}"`);
    await React.act(async () => {
      for (let press = 0; press < repeat; press++) button.click();
    });
  };
  const type = async (value, index = 0) => {
    const input = row(index).querySelector('input');
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, value);
    await React.act(async () => input.dispatchEvent(new window.Event('input', { bubbles: true })));
  };
  try {
    await React.act(async () => render(items));
    await exercise({ container, row, click, type, calls, render, pages, refreshes: () => refreshes, refreshWith: rows => { refreshedItems = rows; } });
  } finally {
    await React.act(async () => root.unmount());
    Object.assign(global, previous);
    dom.window.close();
  }
}

test('sending an answer names the stop the row shows, and reloads the rows', async () => {
  for (const { assigneeId, authorId, finishSeatId, namesSeat } of [
    { assigneeId: 'seat-user', authorId: 'viewer', finishSeatId: 'seat', namesSeat: true },
    { assigneeId: 'different-assignee', authorId: 'viewer', finishSeatId: 'seat', namesSeat: false },
    { assigneeId: 'seat-user', authorId: 'viewer', finishSeatId: 'different-seat', namesSeat: false },
    { assigneeId: 'seat-user', authorId: 'seat-user', finishSeatId: 'seat', namesSeat: false },
  ]) {
    await interact([makeItem('question', 'q1')], async ({ container, row, click, type, calls, refreshes, refreshWith }) => {
      await click('Answer');
      assert.match(row(0).textContent, /Check the result and tell me whether to continue/);
      await type('  Please continue.  ');
      refreshWith([]);
      await click('Send answer', 0, 2);
      const posts = calls.filter(([, options]) => options?.method === 'POST');
      assert.equal(posts.length, 1);
      assert.equal(posts[0][0], '/api/issues/q1/runs/stop-of-q1/reply');
      assert.deepEqual(JSON.parse(posts[0][1].body), { content: 'Please continue.' });
      assert.equal(refreshes(), 1);
      assert.equal(row(0), undefined);
      assert.match(container.querySelector('nav').textContent, /From seats 0/);
      assert.match(container.querySelector('[role="status"]').textContent, /Answer sent/);
      assert.equal(container.querySelector('[role="status"]').textContent.includes('Developer'), namesSeat);
    }, async (url, options) => {
      if (options?.method === 'POST') return Response.json({ authorId }, { status: 201 });
      if (url === '/api/issues/q1/activities?action=AGENT_RUN_FINISHED&limit=1') {
        return Response.json([{ details: { seatId: finishSeatId }, user: { id: 'seat-user' } }]);
      }
      assert.equal(url, '/api/issues/q1');
      return Response.json({ issue: { id: 'q1', projectId: 'project', workspace: { slug: 'work' }, assigneeId,
        assignee: { id: assigneeId, name: 'Developer' } } });
    });
  }
});

test('an empty answer is refused in the row', async () => {
  await interact([makeItem('question', 'q1')], async ({ row, click, type, calls, refreshes }) => {
    await click('Answer');
    await click('Send answer');
    assert.equal(row(0).querySelector('[role="alert"]').textContent, 'Type an answer first.');
    await type('   ');
    await click('Send answer');
    assert.equal(row(0).querySelector('[role="alert"]').textContent, 'Type an answer first.');
    assert.deepEqual(calls, []);
    assert.equal(refreshes(), 0);
  });
});

test('a press on a row whose stop is no longer open says that nothing was posted, and a row without its run cannot be answered', async () => {
  const refusal = 'Nothing was posted: this is no longer waiting for an answer.';
  await interact([makeItem('question', 'q1', { options: ['window', 'split'] }), makeItem('question', 'q2', { runId: null })], async ({ row, click, calls, refreshes }) => {
    assert.deepEqual([...row(1).querySelectorAll('a, button')].map(control => control.textContent), ['Open issue', 'Show details']);
    await click('Answer');
    // Choosing a reply word only fills the field.
    await click('window');
    assert.deepEqual(calls, []);
    await click('Send answer');
    assert.deepEqual(calls.map(([url, options]) => [url, options.method, JSON.parse(options.body)]), [['/api/issues/q1/runs/stop-of-q1/reply', 'POST', { content: 'window' }]]);
    assert.equal(row(0).querySelector('[role="alert"]').textContent, refusal);
    assert.equal(refreshes(), 0);
  }, async () => Response.json({ error: 'stop_closed', error_description: refusal }, { status: 409 }));
});

test('Continue is on every seat row the viewer may act on, and sends its fixed answer once for the stop the row shows', async () => {
  const hands = { ask: 'none', options: [], question: '1. Merge the pull request.\n\nWhen it is done, reply: merged' };
  const refusal = 'Nothing was posted: this is no longer waiting for an answer.';
  let refuse = true;
  await interact([
    // What a seat row can be: one declared decision, work for the person's hands, an older row that says nothing of what it asks.
    makeItem('question', 'q1'), makeItem('review', 'h1', hands), makeItem('question', 'old', { ask: 'none', options: [], question: null }),
    makeItem('question', 'q2', { canAct: false }), makeItem('review', 'h2', { ...hands, canAct: false }), makeItem('question', 'gone', { runId: null }),
    makeItem('failed', 'f1'), makeItem('due', 'd1'),
  ], async ({ container, row, click, calls, refreshes, refreshWith }) => {
    assert.deepEqual([...container.querySelectorAll('li')].map(item => [...item.querySelectorAll('button')].filter(button => button.textContent === 'Continue').length),
      [1, 1, 1, 0, 0, 0, 0, 0]);
    // Opening the answer and choosing its reply word, which here is "continue" too, sends nothing.
    await click('Answer');
    await click('continue');
    assert.equal(row(0).querySelector('input').value, 'continue');
    assert.deepEqual(calls, []);
    // A refused press says what a refused answer says, in a row that has no form.
    await click('Continue', 1);
    assert.equal(row(1).querySelector('[role="alert"]').textContent, refusal);
    assert.equal(refreshes(), 0);
    refuse = false;
    refreshWith([]);
    await click('Continue', 0, 2);
    const posts = calls.filter(([, options]) => options?.method === 'POST');
    assert.deepEqual(posts.map(([url, options]) => [url, JSON.parse(options.body)]),
      [
        ['/api/issues/h1/runs/stop-of-h1/reply', { content: 'Continue. Go on with the work as agreed.' }],
        ['/api/issues/q1/runs/stop-of-q1/reply', { content: 'Continue. Go on with the work as agreed.' }],
      ]);
    assert.equal(refreshes(), 1);
    assert.equal(row(0), undefined);
    assert.match(container.querySelector('[role="status"]').textContent, /Answer sent/);
  }, async (url, options) => options?.method === 'POST' && refuse
    ? Response.json({ error: 'stop_closed', error_description: refusal }, { status: 409 })
    : Response.json({ authorId: 'viewer' }, { status: 201 }));
});

test('an answer draft survives opening another row and a refused comment', async () => {
  await interact([makeItem('question', 'q1'), makeItem('question', 'q2')], async ({ row, click, type, refreshes }) => {
    await click('Answer');
    await type('Draft answer');
    await click('Answer', 1);
    assert.equal(row(0).querySelector('input'), null);
    assert.equal(row(1).querySelector('input').value, '');
    await click('Answer');
    assert.equal(row(0).querySelector('input').value, 'Draft answer');
    await click('Send answer');
    assert.equal(row(0).querySelector('input').value, 'Draft answer');
    assert.equal(row(0).querySelector('[role="alert"]').textContent, 'Issue not found');
    assert.equal(refreshes(), 0);
  }, async () => Response.json({ error: 'Issue not found' }, { status: 404 }));
});

test('the clear request is sent only after the person confirms the session has stopped', async () => {
  let refusal = true;
  await interact([makeItem('failed', 'f1')], async ({ container, row, click, calls, refreshes, refreshWith }) => {
    const clear = 'Session has stopped: clear run';
    await click(clear);
    assert.match(row(0).textContent, /checked that the old session has stopped/i);
    assert.deepEqual(calls, []);
    await click('Cancel');
    assert.doesNotMatch(row(0).textContent, /checked that the old session has stopped/i);
    assert.deepEqual(calls, []);
    await click(clear);
    await click('Confirm clear run');
    assert.equal(row(0).querySelector('[role="alert"]').textContent, 'The run is no longer lost.');
    assert.equal(refreshes(), 0);
    assert.equal(calls.length, 1);

    refusal = false;
    refreshWith([]);
    await click('Confirm clear run');
    assert.equal(calls.length, 2);
    for (const [url, { method }] of calls) {
      assert.equal(url, '/api/issues/f1/runs/old-run/clear');
      assert.equal(method, 'POST');
    }
    assert.equal(refreshes(), 1);
    assert.equal(row(0), undefined);
    assert.match(container.querySelector('nav').textContent, /Failed runs 0/);
  }, async () => refusal
    ? Response.json({ error: 'not_lost', error_description: 'The run is no longer lost.' }, { status: 409 })
    : Response.json({ run: { id: 'old-run', state: 'stopped' } }));
});

test('actions fall back to links for rows the viewer cannot act on', async () => {
  await interact([
    makeItem('question', 'q1', { canAct: false }), makeItem('failed', 'f1', { canAct: false }),
    makeItem('review', 'r1', { canAct: false, pullRequestUrl: 'https://forge.example.test/team/repo/pulls/1' }),
    makeItem('due', 'd1', { canAct: false }),
  ], async ({ container }) => {
    assert.ok(![...container.querySelectorAll('li button')].some(button => button.textContent === 'Answer'));
    assert.deepEqual([...container.querySelectorAll('li a')].map(link => link.textContent),
      ['Open issue', 'Open issue', 'Open issue', 'Open pull request', 'Open issue']);
  });
});


test('only a question that is answered here has the Answer button', async () => {
  await interact([
    makeItem('question', 'q1'),
    makeItem('question', 'q2', { ask: 'elsewhere', replyOn: { id: 'target', issueKey: 'ADS-52' } }),
    makeItem('review', 'r1', { ask: 'none', options: [], question: '<strong>Read the result.</strong>' }),
    makeItem('question', 'q3', { canAct: false }),
  ], async ({ container, row, click, calls }) => {
    assert.equal([...container.querySelectorAll('li button')].filter(button => button.textContent === 'Answer').length, 1);
    assert.deepEqual([...container.querySelectorAll('li > span')].map(label => label.textContent),
      ['Question', 'Question', 'Waiting on you', 'Question']);
    const link = row(1).querySelector('a');
    assert.equal(link.textContent, 'Open ADS-52');
    assert.equal(link.getAttribute('href'), '/work/issues/target');
    await click('Show details', 1);
    assert.equal(row(1).querySelector('form'), null);
    await click('Show details', 2);
    assert.match(row(2).textContent, /<strong>Read the result\.<\/strong>/);
    assert.equal(row(2).querySelector('input'), null);
    assert.equal(row(2).querySelector('strong')?.textContent, 'From Developer');
    assert.equal(row(2).querySelector('a').textContent, 'Open issue');
    assert.deepEqual(calls, []);
  });
});

test('declared stops: what a finish asks is shown as text, and several questions or work for your hands have no reply buttons', async () => {
  const markup = '<img src=x onerror="alert(1)">Run the migration tonight?';
  await interact([
    makeItem('question', 'q1', { question: markup, options: ['<b>window</b>', 'split'], suggested: 'split' }),
    makeItem('review', 'q2', { ask: 'issue', question: `1. ${markup}\nReply words: window, split. Suggested: split.\n\n2. Keep the old column?\nReply words: keep, drop.` }),
    makeItem('question', 'h1', { ask: 'none', options: [], question: '1. Open the repository settings.\n2. Add the event.\n\nWhen it is done, reply: webhook added' }),
  ], async ({ container, row, click, calls }) => {
    assert.deepEqual([...container.querySelectorAll('li > span')].map(label => label.textContent), ['Question', 'Question', 'Waiting on you']);
    await click('Answer');
    assert.deepEqual([...row(0).querySelectorAll('form button[type="button"]')].map(button => button.textContent.trim()), ['split Suggested', '<b>window</b>']);
    assert.ok(row(0).textContent.includes(markup));
    for (const index of [1, 2]) {
      assert.deepEqual([...row(index).querySelectorAll('a, button')].map(control => [control.textContent, control.getAttribute('href')]),
        [['Open issue', `/work/issues/${index === 1 ? 'Q2' : 'H1'}`], ['Show details', null], ['Continue', null]]);
      await click('Show details', index);
      assert.equal(row(index).querySelector('form, input'), null);
      assert.match(row(index).textContent, index === 1 ? /2\. Keep the old column\?\nReply words: keep, drop\./ : /When it is done, reply: webhook added/);
      assert.equal(container.querySelector('img, b'), null);
    }
    assert.deepEqual(calls, []);
  });
});

test('the suggested answer is first and labelled, and pressing it fills the field and sends nothing', async () => {
  await interact([makeItem('question', 'q1', { options: ['revise', 'classify'], suggested: 'classify' })],
    async ({ row, click, type, calls, refreshes }) => {
      await click('Answer');
      const choices = [...row(0).querySelectorAll('form button[type="button"]')];
      const input = row(0).querySelector('input');
      assert.deepEqual(choices.map(button => button.textContent.trim()), ['classify Suggested', 'revise']);
      assert.equal(input.value, '');
      await type('some typed text');
      await click('classify Suggested');
      assert.equal(input.value, 'classify');
      assert.equal(choices[0].getAttribute('aria-pressed'), 'true');
      await type('different typed text');
      assert.equal(input.value, 'different typed text');
      assert.equal(choices[0].getAttribute('aria-pressed'), 'false');
      assert.deepEqual(calls, []);
      assert.equal(refreshes(), 0);
    });
});

test('one row for the round', async () => {
  const runComments = ['First?', '<strong>Second?</strong>', 'Third?'];
  await interact([makeItem('question', 'rel-1', { ask: 'issue', runComments, question: null })], ({ container }) => {
    const rows = container.querySelectorAll('#needs-you > ul > li');
    assert.equal(rows.length, 1);
    assert.deepEqual([...rows[0].querySelectorAll('ol li')].map(item => item.textContent), runComments);
    assert.equal(rows[0].querySelector('ol strong'), null);
    assert.equal(rows[0].querySelector('a').getAttribute('href'), '/work/issues/REL-1');
    assert.doesNotMatch(rows[0].textContent, /Answer|Show details/);
  });
});

test('no comments', async () => {
  await interact([makeItem('question', 'rel-2', { ask: 'none', runComments: [], text: null })], ({ row }) => {
    assert.equal(row(0).querySelector('a').getAttribute('href'), '/work/issues/REL-2');
    assert.equal(row(0).querySelector('ol'), null);
    assert.doesNotMatch(row(0).textContent, /Show details|Check the result/);
  });
});

test('single comments and the next step fallback keep the bounded question preview', async () => {
  const question = 'x'.repeat(2000);
  const content = question + 'outside preview';
  for (const runComments of [[content], []]) {
    await interact([makeItem('question', 'rel-3', { ask: 'none', runComments, question, text: content })], async ({ row, click }) => {
      await click('Show details');
      assert.ok(row(0).textContent.includes(question));
      assert.doesNotMatch(row(0).textContent, /outside preview/);
    });
  }
});

test('one assignment shows who waits', () => {
  const dueDate = '2026-11-22T00:05:00.000Z';
  const assignment = makeItem('own_issue', 'rel-1', {
    seat: null, runId: null, canAct: false, question: null, dueDate,
    waiters: [{ id: 'one', issueKey: 'REL-2', title: 'Publish' }, { id: 'two', issueKey: 'OPS-3', title: 'Deploy' }],
  });
  const document = JSDOM.fragment(renderToStaticMarkup(React.createElement(panel.default, {
    workspaceSlug: 'work', now, kindHrefs: { all: '?', due: '?kind=due' },
    data: { kind: 'ready', counts: { question: 0, review: 0, failed: 0, due: 1 }, items: [assignment] },
  })));
  assert.equal(document.querySelectorAll('li').length, 1);
  const row = document.querySelector('li');
  assert.match(row.textContent, /REL-2.*Publish.*OPS-3.*Deploy/);
  assert.equal(row.querySelector('time').textContent, 'due tomorrow');
  assert.deepEqual([...row.querySelectorAll('a')].map(a => a.getAttribute('href')).sort(),
    ['/work/issues/OPS-3', '/work/issues/REL-1', '/work/issues/REL-2']);
});

test('an overdue assignment distinguishes its deadline from assignment age', () => {
  const twoDaysAgo = '2026-11-19T12:00:00.000Z';
  const fields = { seat: null, runId: null, canAct: false, question: null };
  const document = JSDOM.fragment(renderToStaticMarkup(React.createElement(panel.default, {
    workspaceSlug: 'work', now, kindHrefs: { all: '?', due: '?kind=due' },
    data: { kind: 'ready', counts: { question: 0, review: 0, failed: 0, due: 2 }, items: [
      makeItem('own_issue', 'late', { ...fields, since: '2026-11-16T12:00:00.000Z', dueDate: twoDaysAgo }),
      makeItem('own_issue', 'undated', { ...fields, since: twoDaysAgo, dueDate: null }),
    ] },
  })));
  assert.deepEqual([...document.querySelectorAll('time')].map(time => time.textContent), ['Due 2 d ago', '2 d ago']);
});

test('explain each escalation', () => {
  const items = ['stalled', 'over_cap'].map((kind, i) => makeItem(kind, 'rel-' + i, { canAct: false, question: null, runId: null }));
  const document = JSDOM.fragment(renderToStaticMarkup(React.createElement(panel.default, {
    workspaceSlug: 'work', now, kindHrefs: { all: '?' },
    data: { kind: 'ready', counts: { question: 2, review: 0, failed: 0, due: 0 }, items },
  })));
  const rows = [...document.querySelectorAll('li')];
  assert.match(rows[0].textContent, /Stalled.*no progress.*hour.*wake/i);
  assert.match(rows[1].textContent, /Over cap.*3 automatic runs.*24 hours/i);
  assert.deepEqual(rows.map(row => row.querySelector('a').getAttribute('href')), ['/work/issues/REL-0', '/work/issues/REL-1']);
  assert.equal(document.querySelector('button'), null);
});

test('Show more reaches the newest ask in All and From seats with exact progress and no duplicates', async () => {
  const asks = Array.from({ length: 41 }, (_, i) => makeItem('question', `ask-${i}`));
  const items = [makeItem('review', 'review'), ...asks];
  await interact(items, async ({ container, render, row, click, pages }) => {
    for (const kind of [undefined, 'question']) {
      await React.act(async () => render(items, kind));
      const expected = kind ? asks : items;
      for (const count of [20, 40, expected.length]) {
        assert.deepEqual([...container.querySelectorAll('ul > li')].map(li => li.querySelector('p').textContent),
          expected.slice(0, count).map(item => item.issue.title));
        assert.match(container.textContent, new RegExp(`Showing ${count} of ${expected.length}`));
        const more = [...container.querySelectorAll('button')].find(button => button.textContent === 'Show more');
        if (count === expected.length) {
          assert.equal(more, undefined);
          await click('Answer', count - 1);
          assert.ok(row(count - 1).querySelector('input'));
        } else {
          assert.ok(more);
          more.focus();
          await React.act(async () => more.click());
          assert.deepEqual(pages.at(-1), [count, `prefix-${count}`]);
          assert.ok(row(count).contains(document.activeElement));
        }
      }
    }
  });
});

test('Show more allows retry and refreshes a shifted list without appending stale rows', async () => {
  const items = Array.from({ length: 21 }, (_, i) => makeItem('question', `ask-${i}`));
  await interact(items, async ({ container, render, refreshes, refreshWith }) => {
    refreshWith([makeItem('question', 'replacement'), ...items.slice(1)]);
    let attempts = 0;
    await React.act(async () => render(items, undefined, async () => {
      if (!attempts++) throw Error('offline');
      return { kind: 'ready', counts: { question: 21, review: 0, failed: 0, due: 0 }, items: [] };
    }));
    const more = [...container.querySelectorAll('button')].find(button => button.textContent === 'Show more');
    assert.ok(more);
    await React.act(async () => more.click());
    assert.match(container.querySelector('[role="alert"]').textContent, /try again/i);
    assert.equal(more.disabled, false);
    await React.act(async () => more.click());
    assert.equal(refreshes(), 1);
    assert.equal(container.querySelectorAll('ul > li').length, 20);
    await React.act(async () => more.click());
    assert.match(container.textContent, /Showing 21 of 21/);
    assert.match(container.textContent, /replacement/);
    assert.doesNotMatch(container.textContent, /ask-0/);
  });
});

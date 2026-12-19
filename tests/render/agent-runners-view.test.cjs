const { assert, test, load } = require('../security/helpers.cjs');
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<div id="root"></div>', { url: 'https://collab.test/w/agents/runners' });
global.window = dom.window; global.document = dom.window.document; global.IS_REACT_ACT_ENVIRONMENT = true;
const React = require('react');
const { createRoot } = require('react-dom/client');

const calls = [], notices = [];
let answers = [];
const el = tag => ({ children, onClick, disabled, type }) => React.createElement(tag, { onClick, disabled, type }, children);
const { AgentRunnersView } = load('src/components/agents/AgentRunnersView.tsx', {
  react: React, 'react/jsx-runtime': require('react/jsx-runtime'),
  'next/link': { default: ({ href, children }) => React.createElement('a', { href }, children) },
  '@/components/ui/alert-dialog': { AlertDialog: ({ open, children }) => (open ? React.createElement('div', { role: 'dialog' }, children) : null),
    AlertDialogAction: el('button'), AlertDialogCancel: el('button'), AlertDialogContent: el('div'), AlertDialogDescription: el('p'),
    AlertDialogFooter: el('div'), AlertDialogHeader: el('div'), AlertDialogTitle: el('h2') },
  '@/components/ui/button': { Button: ({ asChild, children, ...rest }) => (asChild ? children : el('button')({ children, ...rest })) },
  '@/components/ui/input': { Input: ({ id, value, onChange }) => React.createElement('input', { id, value, onChange }) },
  '@/components/ui/label': { Label: el('label') },
  '@/components/ui/select': { Select: ({ value, onValueChange, children }) => React.createElement('select', { value, onChange: event => onValueChange(event.target.value) }, children),
    SelectContent: ({ children }) => children, SelectItem: ({ value, children }) => React.createElement('option', { value }, children), SelectTrigger: () => null, SelectValue: () => null },
  '@/hooks/use-toast': { useToast: () => ({ toast: notice => notices.push(notice) }) },
}, { Date, fetch: async (url, options = {}) => {
  calls.push([url, options.method ?? 'GET', options.body ? JSON.parse(options.body) : undefined]);
  const [status, body] = answers.shift();
  if (status === 0) throw new Error('Reply lost');
  return { ok: status < 400, status, json: async () => { if (body === undefined) throw new SyntaxError(); return body; } };
} });

const mac = { id: 'r1', name: 'mac', ownerId: 'me', ownerName: 'Ada', admittedAt: '2026-11-16T10:00:00.000Z', lastSeenAt: null, seats: 2 };
const button = text => [...document.querySelectorAll('button')].find(candidate => candidate.textContent === text);
const click = target => React.act(async () => target.click());
const type = (input, value) => React.act(async () => {
  Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(input, value);
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
});
const choose = (select, value) => React.act(async () => { select.value = value; select.dispatchEvent(new dom.window.Event('change', { bubbles: true })); });
async function render(people, first) {
  answers = [first];
  calls.length = notices.length = 0;
  const root = createRoot(document.getElementById('root'));
  await React.act(async () => root.render(React.createElement(AgentRunnersView, { workspaceId: 'w', me: 'me', people })));
  return root;
}

test('a member types the code their runner shows and connects it for themselves; the list shows what was connected', async () => {
  const root = await render([], [200, { owner: false, runners: [] }]);
  try {
    assert.deepEqual(calls, [['/api/workspaces/w/agent-runners', 'GET', undefined]]);
    assert.match(document.body.textContent, /No personal runner is connected yet/);
    assert.equal(document.querySelector('select'), null, 'a member cannot choose whose runner it is');
    assert.equal(button('Connect').disabled, true, 'no code yet');
    await type(document.querySelector('#runner-code'), 'k7qf-m2xd');
    assert.equal(button('Connect').disabled, false);
    answers = [[201, { runner: { id: 'r1', name: 'mac', kind: 'person', ownerId: 'me' }, replaced: ['old-mac'] }], [200, { owner: false, runners: [mac] }]];
    await click(button('Connect'));
    assert.deepEqual(calls.slice(1), [['/api/workspaces/w/agent-runners', 'POST', { code: 'k7qf-m2xd' }], ['/api/workspaces/w/agent-runners', 'GET', undefined]]);
    assert.deepEqual([notices.at(-1).title, notices.at(-1).description], ['mac is connected', 'It replaces old-mac, whose tokens were revoked.']);
    assert.equal(document.querySelector('#runner-code').value, '');
    assert.deepEqual([...document.querySelectorAll('tbody tr')].map(row => [...row.children].slice(0, 3).map(cell => cell.textContent)), [['mac', 'Ada (me)', '2']]);
    assert.match(document.querySelector('tbody tr').textContent, /Never/);
  } finally { await React.act(async () => root.unmount()); }
});

test('the owner connects a runner for someone else, a refusal is shown as it was given, and removing asks first', async () => {
  const root = await render([{ id: 'me', name: 'Ada' }, { id: 'u2', name: 'Grace' }], [200, { owner: true, runners: [mac] }]);
  try {
    await choose(document.querySelector('select'), 'u2');
    await type(document.querySelector('#runner-code'), 'AAAA-BBBB');
    answers = [[404, { error: 'No runner is waiting with this code.', code: 'code_not_found' }]];
    await click(button('Connect'));
    assert.deepEqual(calls.at(-1), ['/api/workspaces/w/agent-runners', 'POST', { code: 'AAAA-BBBB', ownerId: 'u2' }]);
    assert.deepEqual([notices.at(-1).variant, notices.at(-1).description], ['destructive', 'No runner is waiting with this code.']);

    await click(button('Remove'));
    assert.match(document.querySelector('[role=dialog]').textContent, /Remove mac\?.*every token it fetched is revoked at once/);
    assert.equal(calls.at(-1)[1], 'POST', 'nothing is removed before the person confirms');
    answers = [[200, { revokedTokens: 2 }], [200, { owner: true, runners: [] }]];
    await click(button('Remove runner'));
    assert.deepEqual(calls.slice(-2), [['/api/workspaces/w/agent-runners/r1', 'DELETE', undefined], ['/api/workspaces/w/agent-runners', 'GET', undefined]]);
    assert.deepEqual([notices.at(-1).title, notices.at(-1).description], ['mac is removed', '2 tokens it fetched were revoked.']);
    assert.match(document.body.textContent, /No personal runner is connected yet/);
  } finally { await React.act(async () => root.unmount()); }
});

const pool = { id: 'r2', name: 'stech-pool-1', state: 'working', seats: 6, lastSeenAt: '2026-12-12T11:00:00Z' };
const companySection = () => [...document.querySelectorAll('h2')].find(h => h.textContent === 'Company runners')?.closest('section');
const action = (scope, label) => [...scope.querySelectorAll('button')].find(b => b.textContent === label);
const chosen = { id: 'seat-1', name: 'MCN Planner', role: 'planner', project: { id: 'p', name: 'Maestro Connect' } };
const manage = { runners: [], company: [], mayManageCompany: true, trialSeats: [chosen, { ...chosen, id: 'seat-2', project: null }] };
const limited = { ...pool, seats: 1, trial: { seatId: chosen.id, usedAt: null } };
const spent = { ...limited, seats: 0, trial: { seatId: chosen.id, usedAt: '2026-12-12T12:05:00Z' } };

const admitted = { id: pool.id, name: pool.name, kind: 'company', ownerId: null };
const personalAdmission = { id: mac.id, name: mac.name, kind: 'person', ownerId: 'me' };
const trialAdmission = { ...admitted, trial: limited.trial };
const otherTrial = { seatId: 'seat-2', usedAt: null };
const removeWarning = /did not confirm the selected trial seat\. Remove the connection before using it/i;
for (const [scope, problem, reply, refreshed = manage, warning = /Connection unconfirmed|did not confirm/i] of [
  ['personal', 'an owner mismatch', { runner: { ...personalAdmission, ownerId: 'other' }, replaced: [] }, { ...manage, runners: [mac] }],
  ['personal', 'a removed runner', { runner: personalAdmission, replaced: [] }],
  ['personal', 'a reassigned runner', { runner: personalAdmission, replaced: [] }, { ...manage, runners: [{ ...mac, ownerId: 'other' }] }],
  ['all', 'a removed pool', { runner: admitted, replaced: [] }],
  ['all', 'a trial admission', { runner: trialAdmission, replaced: [] }, { ...manage, company: [pool] }],
  ['all', 'a refreshed trial', { runner: admitted, replaced: [] }, { ...manage, company: [limited] }],
  ['all', 'a replaced runner', { runner: admitted, replaced: ['old'] }, { ...manage, company: [pool] }],
  ['trial', 'a personal admission', { runner: { ...trialAdmission, kind: 'person' }, replaced: [] }, { ...manage, company: [limited] }],
  ['trial', 'a missing owner field', { runner: { ...trialAdmission, ownerId: undefined }, replaced: [] }, { ...manage, company: [limited] }],
  ['trial', 'missing admission usage', { runner: { ...admitted, trial: { seatId: chosen.id } }, replaced: [] }, { ...manage, company: [limited] }],
  ['trial', 'an ordinary company admission', { runner: admitted, replaced: [] }, { ...manage, company: [limited] }, removeWarning],
  ['trial', 'a different seat at admission', { runner: { ...admitted, trial: otherTrial }, replaced: [] }, { ...manage, company: [limited] }, removeWarning],
  ['trial', 'a different seat on refresh', { runner: trialAdmission, replaced: [] }, { ...manage, company: [{ ...limited, trial: otherTrial }] }, removeWarning],
  ['personal', 'an unreadable reply', undefined],
  ['personal', 'a null reply', null],
  ['personal', 'a blank runner ID', { runner: { ...mac, id: '  ' }, replaced: [] }],
  ['personal', 'a missing runner ID', { runner: { name: mac.name }, replaced: [] }],
  ['all', 'a missing replacement list', { runner: pool }],
  ['all', 'a numeric name', { runner: { ...pool, name: 42 }, replaced: [] }],
  ['all', 'an unnamed replacement', { runner: pool, replaced: [null] }],
  ['trial', 'a malformed replacement list', { runner: limited, replaced: 'old' }],
  ['trial', 'no trial confirmation', { runner: pool, replaced: [] }],
  ['trial', 'a missing runner name', { runner: { ...limited, name: null }, replaced: [] }],
]) {
  test(`Connect (${scope}) keeps the code and warns after ${problem}`, async () => {
    const root = await render([], [200, manage]);
    try {
      const personal = scope === 'personal', section = personal ? document : companySection();
      if (!personal) await click(section.querySelector(`#company-${scope}`));
      if (scope === 'trial') await choose(section.querySelector('#company-trial-seat'), chosen.id);
      const input = section.querySelector(personal ? '#runner-code' : '#company-runner-code');
      await type(input, 'AAAA-BBBB');
      answers = [[201, reply], [200, refreshed]];
      await click(action(section, 'Connect'));
      assert.deepEqual(calls.map(call => call[1]), ['GET', 'POST', 'GET']);
      assert.equal(input.value, 'AAAA-BBBB');
      assert.deepEqual(notices.map(notice => notice.variant), ['destructive']);
      assert.match(notices[0].description, warning);
      assert.doesNotMatch(JSON.stringify(notices), /is connected|One run for/);
      if (!personal) assert.equal(section.querySelector(`#company-${scope}`).checked, true);
      if (scope === 'trial') assert.equal(section.querySelector('#company-trial-seat').value, chosen.id);
    } finally { await React.act(async () => root.unmount()); }
  });
}

test('a trial needs one eligible seat before Connect and an invalid code preserves the selection', async () => {
  const root = await render([], [200, manage]);
  try {
    const section = companySection(), connect = action(section, 'Connect');
    const input = section.querySelector('#company-runner-code');
    await type(input, 'AAAA-BBBB');
    assert.equal(connect.disabled, true);
    await click(section.querySelector('#company-trial'));
    assert.equal(connect.disabled, true);
    const select = section.querySelector('#company-trial-seat');
    assert.equal(select.value, '');
    assert.match(select.textContent, /Whole workspace/);
    await choose(select, chosen.id);
    assert.equal(connect.disabled, false);
    const preview = section.querySelector('[role=status]');
    for (const value of [chosen.name, chosen.role, chosen.project.name, chosen.id]) assert.ok(preview.textContent.includes(value), value);
    const sent = { code: 'AAAA-BBBB', kind: 'company', trial: { seatId: chosen.id } };
    answers = [[400, { error: 'Check your code.' }]];
    await click(connect);
    assert.deepEqual(calls.at(-1)[2], sent);
    assert.equal(select.value, chosen.id);
    assert.equal(input.value, 'AAAA-BBBB');
    assert.equal(notices.at(-1).description, 'Check your code.');
    answers = [[201, { runner: trialAdmission, replaced: [] }], [200, { ...manage, company: [limited] }]];
    await click(connect);
    assert.deepEqual(calls.at(-2)[2], sent);
    assert.equal(input.value, '');
    assert.equal(connect.disabled, true);
    assert.match(section.textContent, /1 run available/);
    assert.ok(section.querySelector('tbody').textContent.includes(chosen.name));
  } finally { await React.act(async () => root.unmount()); }
});

test('trial choices, preview and confirmation use the Seats role name and a rename requires a fresh choice', async () => {
  const qa = { ...chosen, name: 'QA-1', role: 'developer', customRole: { name: 'QA Tester' } };
  const prisma = {
    workspace: { findFirst: async () => ({ id: 'w' }) }, agentRunner: { findMany: async () => [] },
    agentSeat: { groupBy: async () => [], findMany: async ({ select }) => [Object.fromEntries(Object.keys(select).map(key => [key, qa[key]]))] },
  };
  const { listRunners } = load('src/lib/agent-runners.ts', {
    '@/lib/prisma': { prisma }, '@/lib/agent-handoffs': {}, '@/lib/agent-tokens': {}, '@/lib/agent-seats': {},
    '@/lib/workspace-authority': { getWorkspaceAuthority: async id => id, may: (id, permission) => id === 'admin' && permission === 'companyRunners.manage' },
  });
  assert.equal((await listRunners('w', 'member')).trialSeats, undefined);
  const root = await render([], [200, await listRunners('w', 'admin')]);
  try {
    const section = companySection(), connect = action(section, 'Connect');
    await click(section.querySelector('#company-trial'));
    const select = section.querySelector('#company-trial-seat');
    assert.match(select.textContent, /QA-1 · QA Tester/);
    await choose(select, qa.id);
    await type(section.querySelector('#company-runner-code'), 'AAAA-BBBB');
    assert.match(section.querySelector('[role=status]').textContent, /QA-1 · QA Tester/);
    qa.customRole = { name: 'QA Lead' };
    const renamed = await listRunners('w', 'admin');
    answers = [[503, {}], [200, renamed]];
    await click(connect);
    assert.equal(select.value, '');
    assert.equal(connect.disabled, true);
    await choose(select, qa.id);
    answers = [[201, { runner: trialAdmission, replaced: [] }], [200, { ...renamed, company: [limited] }]];
    await click(connect);
    assert.deepEqual(calls.at(-2)[2], { code: 'AAAA-BBBB', kind: 'company', trial: { seatId: qa.id } });
    assert.match(notices.at(-1).description, /QA-1 · QA Lead/);
    assert.match(section.querySelector('tbody').textContent, /QA-1 · QA Lead/);
    assert.doesNotMatch(section.textContent, /developer|QA Tester/);
  } finally { await React.act(async () => root.unmount()); }
});

test('a renamed seat in the first successful response needs verification using the new name', async () => {
  const qa = { ...chosen, customRole: 'QA Tester' };
  const root = await render([], [200, { ...manage, trialSeats: [qa] }]);
  try {
    const section = companySection();
    await click(section.querySelector('#company-trial'));
    await choose(section.querySelector('#company-trial-seat'), qa.id);
    const input = section.querySelector('#company-runner-code');
    await type(input, 'AAAA-BBBB');
    answers = [[201, { runner: trialAdmission, replaced: [] }],
      [200, { ...manage, company: [limited], trialSeats: [{ ...qa, customRole: 'QA Lead' }] }]];
    await click(action(section, 'Connect'));
    assert.deepEqual(calls.map(call => call[1]), ['GET', 'POST', 'GET']);
    assert.match(section.querySelector('tbody').textContent, /QA Lead/);
    assert.match(notices.at(-1).description, /QA Lead/);
    assert.match(notices.at(-1).description, /verify/i);
    assert.doesNotMatch(JSON.stringify(notices), /QA Tester|One run for/);
    assert.equal(input.value, '');
    assert.equal(action(section, 'Connect').disabled, true);
  } finally { await React.act(async () => root.unmount()); }
});

test('a successful response without a matching current runner and seat never confirms stale trial details', async () => {
  const invalidUsage = [
    { ...limited, seats: 0 }, { ...limited, trial: { seatId: chosen.id } }, { ...spent, seats: 1 },
    ...['unknown', '2026-12-12', '2026-12-12T12:05:00', '2026-02-30T12:05:00Z'].map(usedAt => ({ ...spent, trial: { seatId: chosen.id, usedAt } })),
  ];
  for (const [status, list, access, warning = /verify|unconfirmed/i] of [
    [0], [200, manage], [200, { ...manage, company: [limited], mayManageCompany: false }],
    [200, { ...manage, company: [pool] }, '6 seats', removeWarning],
    [200, { ...manage, company: [{ ...limited, name: 'other' }] }],
    [200, { ...manage, company: [limited], trialSeats: [] }, 'Seat unavailable'],
    [200, { ...manage, company: [limited], trialSeats: [manage.trialSeats[1]] }, 'Seat unavailable'],
    [200, { ...manage, company: [limited], trialSeats: undefined }, 'Seat unavailable'],
    [200, { ...manage, company: [{ ...limited, trial: { usedAt: null } }] }, 'Seat unavailable', removeWarning],
    ...invalidUsage.map(row => [200, { ...manage, company: [row] }, 'Seat unavailable']),
  ]) {
    const root = await render([], [200, manage]);
    try {
      const section = companySection();
      await click(section.querySelector('#company-trial'));
      await choose(section.querySelector('#company-trial-seat'), chosen.id);
      await type(section.querySelector('#company-runner-code'), 'AAAA-BBBB');
      answers = [[201, { runner: trialAdmission, replaced: [] }], [status, list]];
      await click(action(section, 'Connect'));
      assert.deepEqual(calls.map(call => call[1]), ['GET', 'POST', 'GET']);
      assert.match(notices.at(-1).description, warning);
      assert.doesNotMatch(JSON.stringify(notices), /One run|is connected|MCN Planner/);
      assert.doesNotMatch(document.body.textContent, /Invalid Date/);
      if (access) assert.equal(section.querySelector('tbody td').textContent, access);
    } finally { await React.act(async () => root.unmount()); }
  }
});

test('checkout during the connection confirms the used trial without offering another run', async () => {
  const root = await render([], [200, manage]);
  try {
    const section = companySection();
    await click(section.querySelector('#company-trial'));
    await choose(section.querySelector('#company-trial-seat'), chosen.id);
    await type(section.querySelector('#company-runner-code'), 'AAAA-BBBB');
    answers = [[201, { runner: trialAdmission, replaced: [] }], [200, { ...manage, company: [spent] }]];
    await click(action(section, 'Connect'));
    assert.match(section.textContent, /Trial used/);
    assert.match(notices.at(-1).description, /already used/);
    assert.doesNotMatch(notices.at(-1).description, /One run for/);
  } finally { await React.act(async () => root.unmount()); }
});

test('after a rejected trial seat, recheck the list and require another choice even for a reused ID', async () => {
  for (const reply of [[200, { ...manage, trialSeats: [{ ...chosen, project: { id: 'p2', name: 'Other' } }] }], [200, manage], [0]]) {
    const root = await render([], [200, manage]);
    try {
      const section = companySection(), connect = action(section, 'Connect');
      const input = section.querySelector('#company-runner-code');
      await click(section.querySelector('#company-trial'));
      const select = section.querySelector('#company-trial-seat');
      await choose(select, chosen.id);
      await type(input, 'AAAA-BBBB');
      answers = [[422, { code: 'trial_seat_unavailable', error: 'This seat is unavailable.' }], reply];
      await click(connect);
      assert.deepEqual(calls.map(call => call[1]), ['GET', 'POST', 'GET']);
      assert.equal(input.value, 'AAAA-BBBB');
      assert.equal(section.querySelector('#company-trial').checked, true);
      assert.equal(select.value, '');
      assert.equal(connect.disabled, true);
      if (reply[0] === 0) assert.equal(select.disabled, true);
      else {
        assert.ok(select.textContent.includes(reply[1].trialSeats[0].project.name));
        await choose(select, chosen.id);
        assert.equal(connect.disabled, false);
      }
      assert.equal(calls.length, 3);
    } finally { await React.act(async () => root.unmount()); }
  }
});

test('a personal connection succeeds independently of an unfinished company trial', async () => {
  const root = await render([], [200, manage]);
  try {
    const section = companySection(), input = document.querySelector('#runner-code');
    await click(section.querySelector('#company-trial'));
    const select = section.querySelector('#company-trial-seat');
    await choose(select, chosen.id);
    await type(section.querySelector('#company-runner-code'), 'AAAA-BBBB');
    await type(input, 'k7qf-m2xd');
    answers = [[201, { runner: personalAdmission, replaced: [] }], [200, { ...manage, runners: [mac] }]];
    await click(button('Connect'));
    assert.deepEqual(calls[1][2], { code: 'k7qf-m2xd' });
    assert.equal(input.value, '');
    assert.equal(notices.at(-1).title, 'mac is connected');
    assert.doesNotMatch(notices.at(-1).description, /One run/);
    assert.equal(select.value, chosen.id);
    assert.equal(section.querySelector('#company-runner-code').value, 'AAAA-BBBB');
  } finally { await React.act(async () => root.unmount()); }
});

test('a missing or retired selection cannot silently switch the form to all eligible seats', async () => {
  const root = await render([], [200, { ...manage, trialSeats: [] }]);
  try {
    const section = companySection();
    await click(section.querySelector('#company-trial'));
    await type(section.querySelector('#company-runner-code'), 'AAAA-BBBB');
    assert.match(section.textContent, /No eligible seats/);
    assert.equal(action(section, 'Connect').disabled, true);
    await React.act(async () => section.querySelector('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })));
    assert.equal(calls.length, 1);
    assert.equal(section.querySelector('#company-all').checked, false);
  } finally { await React.act(async () => root.unmount()); }
});

test('a lost response refreshes the runner list without resubmitting or widening the trial', async () => {
  const root = await render([], [200, manage]);
  try {
    const section = companySection();
    await click(section.querySelector('#company-trial'));
    await choose(section.querySelector('#company-trial-seat'), chosen.id);
    await type(section.querySelector('#company-runner-code'), 'AAAA-BBBB');
    answers = [[0], [200, { ...manage, trialSeats: [], company: [spent] }]];
    await click(action(section, 'Connect'));
    assert.deepEqual(calls.map(call => call[1]), ['GET', 'POST', 'GET']);
    assert.match(notices.at(-1).description, /unconfirmed/);
    assert.doesNotMatch(notices.at(-1).description, /Remove the connection/);
    assert.match(section.textContent, /Trial used/);
    assert.equal(action(section, 'Connect').disabled, true);
    assert.equal(section.querySelector('#company-trial').checked, true);
    assert.equal(section.querySelector('#company-all').checked, false);
  } finally { await React.act(async () => root.unmount()); }
});

test('a lost reply and a broken list response keep the connection unconfirmed', async () => {
  const root = await render([], [200, manage]);
  try {
    const section = companySection(), connect = action(section, 'Connect');
    await click(section.querySelector('#company-trial'));
    await choose(section.querySelector('#company-trial-seat'), chosen.id);
    await type(section.querySelector('#company-runner-code'), 'AAAA-BBBB');
    answers = [[0], [200]];
    await click(connect);
    assert.deepEqual(calls.map(call => call[1]), ['GET', 'POST', 'GET']);
    assert.match(notices.at(-1).description, /unconfirmed/);
    assert.doesNotMatch(section.textContent, /No company runner is connected/);
    assert.match(section.textContent, /Company runners could not be verified/);
    assert.equal(connect.disabled, true);
    assert.equal(section.querySelector('#company-runner-code').value, 'AAAA-BBBB');
    assert.equal(section.querySelector('#company-trial').checked, true);
    await click(section.querySelector('#company-all'));
    assert.equal(connect.disabled, true);
    assert.equal(calls.length, 3);
  } finally { await React.act(async () => root.unmount()); }
});

test('a late initial list cannot reopen company Connect after admission and recovery both fail', async () => {
  const initial = Promise.withResolvers();
  const root = await render([], [200, initial.promise]);
  try {
    await type(document.querySelector('#runner-code'), 'k7qf-m2xd');
    answers = [[201, { runner: personalAdmission, replaced: [] }], [200, { ...manage, runners: [mac] }]];
    await click(button('Connect'));
    const section = companySection(), connect = action(section, 'Connect');
    await click(section.querySelector('#company-all'));
    await type(section.querySelector('#company-runner-code'), 'AAAA-BBBB');
    answers = [[0], [503]];
    await click(connect);
    assert.equal(connect.disabled, true);
    await React.act(async () => initial.resolve(manage));
    assert.match(section.textContent, /Company runners could not be verified/);
    assert.doesNotMatch(section.textContent, /No company runner is connected/);
    assert.equal(section.querySelector('#company-all').checked, true);
    assert.equal(connect.disabled, true);
    await React.act(async () => section.querySelector('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })));
    assert.deepEqual(calls.map(call => call[1]), ['GET', 'POST', 'GET', 'POST', 'GET']);
  } finally { await React.act(async () => root.unmount()); }
});

test('a superseded list failure cannot clear a newer trial choice or show a load warning', async () => {
  const initial = Promise.withResolvers();
  const root = await render([], [200, initial.promise]);
  try {
    await type(document.querySelector('#runner-code'), 'k7qf-m2xd');
    answers = [[201, { runner: personalAdmission, replaced: [] }], [200, { ...manage, runners: [mac] }]];
    await click(button('Connect'));
    const section = companySection();
    await click(section.querySelector('#company-trial'));
    const select = section.querySelector('#company-trial-seat');
    await choose(select, chosen.id);
    await type(section.querySelector('#company-runner-code'), 'AAAA-BBBB');
    await React.act(async () => initial.reject(new SyntaxError()));
    assert.equal(select.value, chosen.id);
    assert.equal(action(section, 'Connect').disabled, false);
    assert.equal(notices.at(-1).title, 'mac is connected');
  } finally { await React.act(async () => root.unmount()); }
});

test('members see the allowance without receiving seat details', async () => {
  const root = await render([], [200, { runners: [], mayManageCompany: false, company: [
    { ...limited, trial: { usedAt: null } },
    { ...spent, id: 'r3', trial: { usedAt: '2026-12-12T12:05:00.123Z' } },
  ] }]);
  try {
    const section = companySection();
    assert.match(section.textContent, /1 run available.*Trial used/);
    assert.doesNotMatch(section.textContent, /MCN Planner|seat-1|Maestro Connect/);
    assert.equal(section.querySelector('button, input, select, form'), null);
  } finally { await React.act(async () => root.unmount()); }
});

test('members cannot manage a trial and used does not mean reusable', async () => {
  const view = { ...manage, company: [spent] };
  const root = await render([], [200, view]);
  try {
    const section = companySection();
    assert.match(section.textContent, /Trial used/);
    await click(action(section, 'Renew tokens'));
    const dialog = document.querySelector('[role=dialog]');
    assert.match(dialog.textContent, /does not reset the trial/);
    answers = [[200, { revokedTokens: 1 }], [200, view]];
    await click(action(dialog, 'Renew tokens'));
    assert.match(section.textContent, /Trial used/);
    assert.doesNotMatch(section.textContent, /1 run available/);
    assert.doesNotMatch(notices.at(-1).description, /fetches new ones/);
  } finally { await React.act(async () => root.unmount()); }
  const member = await render([], [200, { ...view, mayManageCompany: false }]);
  try {
    const section = companySection();
    assert.match(section.textContent, /Trial used/);
    assert.doesNotMatch(section.textContent, /MCN Planner|seat-1|Maestro Connect/);
    assert.equal(section.querySelector('button, input, select, form'), null);
  } finally { await React.act(async () => member.unmount()); }
});

test('Company runners: everyone who opens the tab sees the section; an Admin connects one by its code, and removes or renews it after a confirmation', async () => {
  const empty = { runners: [mac], company: [], mayManageCompany: true };
  const connected = { ...empty, company: [pool] };
  const url = '/api/workspaces/w/agent-runners';
  const root = await render([], [200, empty]);
  try {
    const section = companySection();
    assert.ok(section);
    assert.match(section.textContent, /No company runner/);
    const input = section.querySelector('#company-runner-code');
    await type(input, 'AAAA-BBBB');
    await click(section.querySelector('#company-all'));
    assert.match(section.textContent, /every eligible seat/);
    answers = [[404, { error: 'No runner is waiting with this code.' }]];
    await click(action(section, 'Connect'));
    assert.equal(notices.at(-1).description, 'No runner is waiting with this code.');
    answers = [[201, { runner: admitted, replaced: [] }], [200, connected]];
    await click(action(section, 'Connect'));
    assert.deepEqual(calls.slice(-2), [[url, 'POST', { code: 'AAAA-BBBB', kind: 'company' }], [url, 'GET', undefined]]);
    assert.equal(input.value, '');
    for (const value of [pool.name, 'working', '6 seats', new Date(pool.lastSeenAt).toLocaleString()]) {
      assert.ok(section.textContent.includes(value), value);
    }
    for (const [label, confirm, path, method, after] of [
      ['Renew tokens', 'Renew tokens', '/r2/renew', 'POST', connected],
      ['Remove', 'Remove runner', '/r2', 'DELETE', empty],
    ]) {
      const before = calls.length;
      await click(action(section, label));
      assert.equal(calls.length, before);
      const dialog = document.querySelector('[role=dialog]');
      assert.match(dialog.textContent, /stech-pool-1/);
      answers = [[200, { revokedTokens: 6 }], [200, after]];
      await click(action(dialog, confirm));
      assert.deepEqual(calls.slice(before), [[url + path, method, undefined], [url, 'GET', undefined]]);
    }
    assert.doesNotMatch(section.textContent, /stech-pool-1/);
  } finally { await React.act(async () => root.unmount()); }
});

test('Company runners: a member sees the list without the connect, remove and renew buttons', async () => {
  const root = await render([], [200, { runners: [], company: [pool], mayManageCompany: false }]);
  try {
    const section = companySection();
    assert.ok(section);
    assert.match(section.textContent, /stech-pool-1/);
    assert.equal(section.querySelector('form, input, button'), null);
    assert.match(document.body.textContent, /No personal runner is connected yet/);
    assert.ok(document.querySelector('#runner-code'));
  } finally { await React.act(async () => root.unmount()); }
});

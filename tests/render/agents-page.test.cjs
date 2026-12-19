const { assert, test, load } = require('../security/helpers.cjs');
const React = require('react');
const jsx = require('react/jsx-runtime');
const { renderToStaticMarkup } = require('react-dom/server');

const Empty = () => null;
const link = { default: ({ children, ...props }) => React.createElement('a', props, children) };
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

function sidebar(waiting, { views = [], apps = [] } = {}) {
  return load('src/components/layout/SimplifiedSidebar.tsx', {
    react: React, 'react/jsx-runtime': jsx, 'next/link': link, 'next/image': require('next/image'),
    'next/navigation': { useRouter: () => ({}) }, 'lucide-react': require('lucide-react'),
    '@/lib/sign-out': { signOutCurrentSession: () => { throw new Error('Unexpected sign out'); } },
    '@/components/ui/button': { Button: ({ children, variant: _variant, size: _size, ...props }) => React.createElement('button', props, children) },
    '@/components/ui/input': { Input: Empty }, '@/components/ui/scroll-area': { ScrollArea: Empty },
    '@/components/ui/dropdown-menu': Object.fromEntries(['DropdownMenu', 'DropdownMenuContent', 'DropdownMenuItem', 'DropdownMenuSeparator', 'DropdownMenuTrigger'].map(name => [name, Empty])),
    '@/components/ui/user-avatar': { UserAvatar: Empty },
    '@/hooks/queries/useUser': { useCurrentUser: () => ({ data: { name: 'Cem' } }) },
    '@/context/WorkspaceContext': { useWorkspace: () => ({ currentWorkspace: { id: 'workspace', slug: 'weezboo' } }) },
    '@/hooks/queries/useProjects': { useProjects: () => ({ data: [] }) },
    '@/hooks/queries/useViews': { useViews: () => ({ data: views }) },
    '@/hooks/queries/useInstalledApps': { useInstalledApps: () => ({ data: apps }) },
    '@/hooks/queries/useSeatsWaiting': { useSeatsWaiting: workspaceId => { assert.equal(workspaceId, 'workspace'); return { data: waiting }; } },
    '@/hooks/useAI': { useAIWidget: () => ({}), useAIAgents: () => ({}) },
    '@/lib/utils': { cn: (...args) => args.filter(Boolean).join(' ') },
    '@/hooks/use-toast': { useToast: () => ({}) },
    '@/components/workspace/WorkspaceSelector': { default: Empty },
    '@/components/modals/CreateViewModal': { default: Empty }, '@/components/modals/CreateProjectModal': { default: Empty },
    '@/components/layout/sidebar/NotificationPopover': { default: Empty },
  }).default;
}
const menu = (waiting, props) => renderToStaticMarkup(React.createElement(sidebar(waiting), props));

test('the left menu has an Agents group with Seats, Seat inbox and Floor where "Agent inbox" was', () => {
  const html = menu(3, { pathname: '/weezboo/agents/inbox' });
  assert.doesNotMatch(html, /Agent inbox/);
  for (const [name, href] of [['Agents', '/weezboo/agents'], ['Seats', '/weezboo/agents'], ['Seat inbox', '/weezboo/agents/inbox'], ['Floor', '/weezboo/agents/floor']]) {
    assert.match(html, new RegExp(`<a[^>]*href="${href}"[^>]*>(<svg.*?</svg>)?<span[^>]*>${name}</span>`), name);
  }
  // The group is the first line, opens and closes with its own button, and marks the tab being read.
  assert.ok(html.indexOf('>Agents<') < html.indexOf('>Home<'));
  assert.match(html, /<button[^>]*aria-label="Toggle agents menu"[^>]*aria-expanded="true"[^>]*aria-controls="sidebar-agents"/);
  assert.match(html, /<a[^>]*href="\/weezboo\/agents\/inbox"[^>]*aria-current="page"/);
  assert.doesNotMatch(html, /<a[^>]*href="\/weezboo\/agents"[^>]*aria-current="page"/);
  // The number is on the Seat inbox line only.
  assert.match(text(html), /Agents Seats Seat inbox 3 Floor Home/);
});

test('the number is hidden at zero and capped at 9+; the old handoff inbox still counts as the Agents section', () => {
  assert.match(text(menu(0, { pathname: '/weezboo/dashboard' })), /Seat inbox Floor Home/);
  assert.match(text(menu(12, { pathname: '/weezboo/dashboard' })), /Seat inbox 9\+ Floor/);
  assert.match(menu(0, { pathname: '/weezboo/agent-inbox' }), /<a[^>]*href="\/weezboo\/agents"[^>]*class="[^"]*bg-collab-800 text-white/);
  assert.doesNotMatch(menu(0, { pathname: '/weezboo/projects/agents' }), /<a[^>]*href="\/weezboo\/agents"[^>]*class="[^"]*bg-collab-800 text-white/);
});

test('the collapsed menu shows one Agents icon with the number', () => {
  const html = menu(4, { pathname: '/weezboo/agents', isCollapsed: true });
  assert.equal(html.match(/href="\/weezboo\/agents/g).length, 1);
  assert.match(html, /<a[^>]*href="\/weezboo\/agents"[^>]*title="Agents"[^>]*>.*?<span[^>]*>4<\/span><\/a>/);
  assert.doesNotMatch(html, /Seat inbox|agent-inbox/);
  assert.doesNotMatch(menu(0, { isCollapsed: true }), /<a[^>]*title="Agents"[^>]*>.*?<span/);
});

test('sidebar highlights only the current workspace section and matching item', () => {
  const data = { views: [{ id: 'v', slug: 'report', name: 'Report', isFavorite: true }], apps: [{ id: 'a', app: { slug: 'tool', name: 'Tool', hasPage: true } }] };
  const render = (pathname, isCollapsed = false) => renderToStaticMarkup(React.createElement(sidebar(0, data), { pathname, isCollapsed }));
  const active = (html, href) => {
    const link = [...html.matchAll(new RegExp(`<a\\s[^>]*href="${href}"[^>]*class="[^"]*"[^>]*>`, 'g'))].at(-1);
    assert.ok(link, href);
    const classes = link[0].match(/class="([^"]*)"/)[1].split(/\s+/);
    return classes.includes('bg-collab-800') && classes.includes('text-white');
  };
  // Context is the folder page; a Note opens inside it, so nothing under /notes lights the menu.
  for (const [path, selected] of [['projects/timeline', 'projects'], ['dashboard/detail', 'dashboard'], ['timeline/detail', 'timeline'], ['context', 'context'], ['features/detail', 'features']]) {
    for (const collapsed of [false, true]) {
      const html = render(`/weezboo/${path}`, collapsed);
      for (const section of ['dashboard', 'timeline', 'context', 'features']) assert.equal(active(html, `/weezboo/${section}`), section === selected, `${path}: ${section}`);
      if (!collapsed) assert.equal(active(html, '/weezboo/projects'), selected === 'projects');
    }
  }
  assert.equal(active(render('/weezboo/projects-extra'), '/weezboo/projects'), false);
  for (const [path, href, expected] of [['views/report/detail', '/weezboo/views/report', true], ['views/reporting', '/weezboo/views/report', false], ['projects/views/report', '/weezboo/views/report', false], ['apps/tool/detail', '/weezboo/apps/tool', true], ['apps/toolbox', '/weezboo/apps/tool', false], ['projects/apps/tool', '/weezboo/apps/tool', false]]) {
    assert.equal(active(render(`/weezboo/${path}`), href), expected, path);
  }
});

test('"Handoffs (old)" is a tab only while a project still uses handoffs', () => {
  const { AgentsTabs } = load('src/components/agents/AgentsTabs.tsx', { 'react/jsx-runtime': jsx, 'next/link': link });
  const tabs = props => renderToStaticMarkup(React.createElement(AgentsTabs, { base: '/team', ...props }));
  const mixed = tabs({ current: 'inbox', handoffs: true });
  assert.match(text(mixed), /Agents Seats Inbox Today Routines Floor Runners Handoffs \(old\)/);
  assert.match(mixed, /<a[^>]*href="\/team\/agent-inbox"[^>]*>Handoffs \(old\)<\/a>/);
  assert.match(mixed, /<a[^>]*aria-current="page"[^>]*>Inbox<\/a>/);
  for (const [name, href] of [['Seats', '/team/agents'], ['Inbox', '/team/agents/inbox'], ['Today', '/team/agents/today'], ['Routines', '/team/agents/routines'], ['Floor', '/team/agents/floor'], ['Runners', '/team/agents/runners']]) assert.match(mixed, new RegExp(`<a[^>]*href="${href}"[^>]*>${name}</a>`));
  const switched = tabs({ current: 'seats', handoffs: false });
  assert.match(text(switched), /Agents Seats Inbox Today Routines Floor Runners $/);
  assert.doesNotMatch(switched, /Handoffs|agent-inbox/);
});

const seats = [
  { id: 'seat-dev', name: 'Collab Developer', role: 'developer', isDefault: true, project: 'Collab', owner: 'Cem', ownerId: 'cem', runner: 'Cem\'s space',
    room: { kind: 'room', room: 60, program: 'Claude Code', at: new Date('2026-11-16T10:00:00.000Z') },
    working: [{ id: 'run-1', issueId: 'i9', issueKey: 'CLB-9', title: 'Being worked', since: '2026-11-16T10:00:00.000Z', lost: false }],
    waiting: [{ issueId: 'i1', issueKey: 'CLB-1', title: '<b>First</b>', priority: 'high', category: 'todo', reason: 'resume', lastRunAt: null }] },
  { id: 'seat-rel', name: 'Collab Release', role: 'release', isDefault: true, project: 'Collab', owner: null, ownerId: null, runner: null, room: null, working: [], waiting: [] },
];
function page({ user = 'alice', view = { workspace: { id: 'ws', slug: 'team' }, seats }, handoffs = false, manage = false, routinesView = null } = {}) {
  const calls = [];
  const tabs = load('src/components/agents/AgentsTabs.tsx', { 'react/jsx-runtime': jsx, 'next/link': link });
  const Page = load('src/app/(main)/[workspaceId]/agents/[[...tab]]/page.tsx', {
    'react/jsx-runtime': jsx,
    'next/navigation': { redirect: path => { throw new Error(`redirect:${path}`); }, notFound: () => { throw new Error('404'); } },
    '@/lib/request-session': { getServerSession: async () => user ? { user: { id: user } } : null },
    '@/lib/auth': { authOptions: {} },
    '@/lib/agents-page': { usesHandoffs: async workspaceId => { assert.equal(workspaceId, 'ws'); return handoffs; },
      readRunnersTab: async (userId, workspaceId) => { calls.push('runners'); assert.deepEqual([userId, workspaceId], ['alice', 'team']); return view && { workspace: view.workspace, people: [{ id: 'alice', name: 'Alice' }] }; },
      readSeats: async (userId, workspaceId) => { calls.push('seats'); assert.deepEqual([userId, workspaceId], ['alice', 'team']); return view && { projects: [], canManage: manage, ...view }; } },
    '@/lib/agent-floor': { readAgentFloor: async (userId, workspaceId) => { calls.push('floor'); assert.deepEqual([userId, workspaceId], ['alice', 'team']); return view && { workspace: { ...view.workspace, name: 'Team' } }; } },
    '@/lib/agents-today': { readToday: async () => { calls.push('today'); return null; } }, '@/components/agents/AgentsTodayView': {},
    '@/components/agents/AgentsTabs': tabs,
    './read-routines': { readRoutines: async (userId, workspaceId) => { calls.push('routines'); assert.deepEqual([userId, workspaceId], ['alice', 'team']); return routinesView; } },
    '@/components/agents/AgentRoutinesView': { AgentRoutinesView: props => React.createElement(routinesComponent(), props) },
    '@/components/agents/AgentSeatsView': load('src/components/agents/AgentSeatsView.tsx', { 'react/jsx-runtime': jsx, 'next/link': link,
      '@/components/ui/button': { Button: ({ children }) => children }, '@/components/agents/AgentsTabs': tabs,
      '@/components/agents/AgentOwnSeats': load('src/components/agents/AgentOwnSeats.tsx', { react: React, 'react/jsx-runtime': jsx, 'next/navigation': { useRouter: () => ({}) },
        '@/components/ui/alert-dialog': Object.fromEntries(['AlertDialog', 'AlertDialogAction', 'AlertDialogCancel', 'AlertDialogContent', 'AlertDialogDescription', 'AlertDialogFooter', 'AlertDialogHeader', 'AlertDialogTitle'].map(name => [name, Empty])),
        '@/components/ui/button': { Button: ({ children, variant: _variant, onClick: _click, ...props }) => React.createElement('button', props, children) },
        '@/components/ui/checkbox': { Checkbox: ({ onCheckedChange: _change, ...props }) => React.createElement('input', { type: 'checkbox', readOnly: true, ...props }) },
        '@/hooks/use-toast': { useToast: () => ({}) } }) }),
    '@/components/agents/SeatRuleSwitch': { SeatRuleSwitch: () => null },
    '@/components/agents/AgentRunnersView': { AgentRunnersView: props => React.createElement('section', null, `Runners of ${props.workspaceId} for ${props.me}, people: ${props.people.map(person => person.name)}`) },
    '@/components/agents/floor/OrganisationFloor': { OrganisationFloor: ({ initial }) => React.createElement('section', null, `Floor of ${initial.workspace.name}`) },
  }).default;
  return { calls, open: async (...tab) => renderToStaticMarkup(await Page({ params: Promise.resolve({ workspaceId: 'team', ...(tab.length && { tab }) }) })) };
}

test('the Agents page reads nothing for a visitor, a stranger to the workspace or an unknown tab', async () => {
  for (const [options, tab, error] of [[{ user: null }, [], /redirect:\/login/], [{ view: null }, [], /404/], [{ view: null }, ['inbox'], /404/], [{ view: null }, ['floor'], /404/], [{ view: null }, ['runners'], /404/], [{ routinesView: null }, ['routines'], /404/]]) {
    await assert.rejects(page(options).open(...tab), error);
  }
  for (const tab of [['handoffs'], ['seats'], ['seats', 'extra'], ['today', 'x'], ['routines', 'x'], ['inbox', 'x'], ['floor', 'x'], ['runners', 'x']]) {
    const f = page(); await assert.rejects(f.open(...tab), /404/); assert.deepEqual(f.calls, []);
  }
  const anonymous = page({ user: null }); await assert.rejects(anonymous.open('floor'), /redirect:\/login/); assert.deepEqual(anonymous.calls, []);
});

test('Seats tab: a card per person with the runner and the room, and each seat with its role, project, what it works on now and how many issues wait', async () => {
  const html = await page().open();
  assert.match(html, /<a[^>]*aria-current="page"[^>]*>Seats<\/a>/);
  // A person's seats run on that person's sign-in; seats without an owner say so, so nobody takes them for seats someone pays for.
  assert.match(text(html), /Cem Cem&#x27;s space 60% room next run on Claude Code Seat Project Works on now Waiting developer · default Collab Developer Collab CLB-9 Being worked 1 /);
  assert.match(text(html), /No owner \(API key\) no runner Room private Seat Project Works on now Waiting release · default Collab Release Collab Nothing 0 /);
  assert.match(html, /<section aria-label="Cem"[^>]*>.*<section aria-label="No owner \(API key\)"/s);
  assert.match(html, /href="\/team\/issues\/CLB-9"/);
  assert.match(html, /<a[^>]*href="\/team\/agents\/inbox#seat-seat-dev"[^>]*>1<\/a>/);
  // Each seat's name leads to its own page, where its instructions are.
  assert.match(html, /<a[^>]*href="\/team\/agents\/seats\/seat-dev"[^>]*>Collab Developer<\/a>/);
  assert.match(html, /<a[^>]*href="\/team\/agents\/seats\/seat-rel"[^>]*>Collab Release<\/a>/);
  // Creating and retiring stays under Settings, and only who may do it is led there.
  assert.doesNotMatch(html, /settings\/agent-tokens|Handoffs/);
  assert.match(await page({ manage: true, handoffs: true }).open(), /href="\/workspaces\/ws\/settings\/agent-tokens"[^>]*>Create or retire a seat<.*Handoffs \(old\)|Handoffs \(old\).*href="\/workspaces\/ws\/settings\/agent-tokens"/s);
  // A lost run stays open while the seat works the next issue: both are shown, the lost one with what to do.
  const lost = await page({ view: { workspace: { id: 'ws', slug: null }, seats: [{ ...seats[0], working: [{ ...seats[0].working[0], id: 'run-2', issueKey: 'CLB-12', title: 'Next' }, { ...seats[0].working[0], lost: true }] }] } }).open();
  assert.match(text(lost), /CLB-12 Next CLB-9 Being worked The run is lost: clear it on the issue&#x27;s Activity tab\. 1 /); assert.match(lost, /href="\/ws\/issues\/CLB-9"/);
  assert.match(await page({ view: { workspace: { id: 'ws', slug: 'team' }, seats: [] } }).open(), /No seats in the projects you can read/);
});

test('Seats tab: room is a bar with its words, "no room" or "unknown" with the reason, per seat where a person\'s seats differ, and private where it was withheld', async () => {
  const seat = (id, owner, room, more = {}) => ({ id, name: `Seat ${id}`, role: 'developer', isDefault: false, project: 'Collab', owner, ownerId: owner && owner.toLowerCase(),
    runner: owner && `${owner}'s space`, room, working: [], waiting: [], ...more });
  const number = (room, program = 'Claude Code') => ({ kind: 'room', room, program, at: new Date('2026-11-16T10:00:00.000Z') });
  const open = (list, manage = true) => page({ manage, view: { workspace: { id: 'ws', slug: 'team' }, seats: list } }).open();
  const card = (html, name) => html.match(new RegExp(`<section aria-label="${name}".*?</section>`, 's'))[0];

  // One figure for all of a person's seats: one bar under the name, none on the seats. People are in the order of their names.
  const html = await open([seat('b1', 'Bob', number(60)), seat('a1', 'Ada', number(6, 'Codex')), seat('b2', 'Bob', number(60), { role: 'reviewer', isDefault: true }),
    seat('c1', 'Cy', number(20, null)), seat('d1', 'Dee', { kind: 'no_room', reason: 'the runner is paused' }), seat('e1', 'Eve', { kind: 'unknown', reason: 'no figure was reported' }, { runner: null })]);
  assert.deepEqual([...html.matchAll(/<section aria-label="([^"]+)"/g)].map(match => match[1]), ['Ada', 'Bob', 'Cy', 'Dee', 'Eve']);
  const bob = card(html, 'Bob');
  assert.match(text(bob), /Bob Bob&#x27;s space 60% room next run on Claude Code Seat Project Works on now Waiting developer Seat b1 Collab Nothing 0 reviewer · default Seat b2 Collab Nothing 0 /);
  // The bar is a picture with its words as the label, as wide as the room, green from 30, amber from 10, red below.
  assert.equal(bob.match(/role="img"/g).length, 1);
  assert.match(bob, /<span role="img" aria-label="60 percent room, next run on Claude Code"[^>]*><span[^>]*><span class="[^"]*bg-emerald-500" style="width:60%">/);
  assert.match(card(html, 'Ada'), /aria-label="6 percent room, next run on Codex"[^>]*><span[^>]*><span class="[^"]*bg-red-500" style="width:6%">/);
  // A figure without a program says the percent alone.
  assert.match(card(html, 'Cy'), /aria-label="20 percent room"[^>]*><span[^>]*><span class="[^"]*bg-amber-500" style="width:20%">.*?20% room<\/span><\/span>/s);
  // No room: an empty bar and why. Unknown: the word and why, with no bar at all.
  assert.match(card(html, 'Dee'), /aria-label="no room, the runner is paused"[^>]*><span[^>]*><span class="[^"]*" style="width:0%">/);
  assert.match(text(card(html, 'Dee')), /Dee Dee&#x27;s space no room the runner is paused Seat /);
  assert.match(text(card(html, 'Eve')), /Eve no runner unknown no figure was reported Seat /);
  assert.doesNotMatch(card(html, 'Eve'), /role="img"|style="width/);
  assert.match(text(html), /Each runner reports it\. You see every person&#x27;s room; a member sees their own\./);

  // Seats of one person that read differently: no bar for the person, the figure on each seat.
  // Seats that are all unknown do not "differ": one "unknown" on the card, the reason on each seat.
  const unknowns = await open([seat('u1', 'Uma', { kind: 'unknown', reason: 'no figure was reported' }), seat('u2', 'Uma', { kind: 'unknown', reason: 'the seat is run by hand' })]);
  assert.doesNotMatch(unknowns, /do not have the same room/);
  assert.match(text(card(unknowns, 'Uma')), /^\s*Uma Uma&#x27;s space unknown Seat /);
  assert.match(text(card(unknowns, 'Uma')), /Seat u1 no figure was reported .* Seat u2 the seat is run by hand /);
  assert.equal(card(unknowns, 'Uma').match(/>unknown</g).length, 1);
  const mixed = await open([seat('m1', 'Mia', number(60)), seat('m2', 'Mia', number(60, 'Codex')), seat('m3', 'Mia', { kind: 'no_room', reason: 'its runner reports no room' }),
    seat('m4', 'Mia', { kind: 'unknown', reason: 'the seat is run by hand' })]);
  assert.match(text(mixed), /Mia Mia&#x27;s space These seats do not have the same room: each shows its own\. Seat Project Works on now Waiting developer Seat m1 60% room next run on Claude Code Collab Nothing 0 developer Seat m2 60% room next run on Codex Collab Nothing 0 developer Seat m3 no room its runner reports no room Collab Nothing 0 developer Seat m4 unknown the seat is run by hand Collab /);
  assert.deepEqual([...mixed.matchAll(/aria-label="([^"]*room[^"]*)"/g)].map(match => match[1]), ['60 percent room, next run on Claude Code', '60 percent room, next run on Codex', 'no room, its runner reports no room']);
  // The same number at another time is the same figure.
  assert.equal((await open([seat('s1', 'Sam', number(60)), seat('s2', 'Sam', { ...number(60), at: new Date('2026-11-16T10:05:00.000Z') })])).match(/role="img"/g).length, 1);

  // A member: their own figure, and "Room private" for everyone whose room the server withheld; the seats themselves stay.
  const member = await open([seat('b1', 'Bob', null), seat('d1', 'Deniz', { kind: 'no_room', reason: 'no runner is connected' }, { runner: null }), seat('n1', null, null)], false);
  assert.match(text(card(member, 'Bob')), /Bob Bob&#x27;s space Room private Seat Project Works on now Waiting developer Seat b1 Collab Nothing 0 /);
  assert.doesNotMatch(card(member, 'Bob'), /role="img"|% room|unknown/);
  assert.match(text(card(member, 'Deniz')), /Deniz no runner no room no runner is connected Seat /);
  assert.match(text(member), /No owner \(API key\) no runner Room private .*You see your own room; other people&#x27;s is private\./);
  // Nothing of it on the Inbox tab.
  assert.doesNotMatch(await page({ manage: true }).open('inbox'), /% room|Room private|role="img"/);
});

test('Seats tab: a person adds and removes their own seats per project, and who manages the workspace has the switch as well', async () => {
  const project = { id: 'p1', slug: 'collab', name: 'Collab', membersMayAddSeats: false, mine: [], addable: true };
  const open = (projects, manage = false, ...tab) => page({ manage, view: { workspace: { id: 'ws', slug: 'team' }, seats, projects } }).open(...tab);
  // Switched off: the button is there, cannot be pressed, and says why.
  const off = await open([project]);
  assert.match(text(off), /Collab You have no seats in this project\. Your seats run on your own runner and your own allowance\. The project owner has not switched this on\. Add my seats to this project/);
  assert.match(off, /<button disabled="">Add my seats to this project<\/button>/);
  assert.doesNotMatch(off, /Remove my seats|Members may add/);
  const on = await open([{ ...project, membersMayAddSeats: true }]);
  assert.match(on, /<button>Add my seats to this project<\/button>/);
  assert.doesNotMatch(on, /not switched this on|Remove my seats/);
  // With a seat of some roles the missing ones can still be added, and what is there can be removed even while adding is off.
  const some = await open([{ ...project, mine: ['reviewer'] }]);
  assert.match(text(some), /Your seats in this project: reviewer \. The project owner has not switched this on\. Add my seats to this project Remove my seats/);
  assert.match(some, /<button disabled="">Add my seats to this project<\/button><button>Remove my seats<\/button>/);
  const all = await open([{ ...project, mine: ['developer', 'reviewer', 'security'] }]);
  assert.match(text(all), /Your seats in this project: developer, reviewer, security \. Remove my seats/);
  assert.doesNotMatch(all, /Add my seats|not switched this on/);
  // A project that takes no new seats (it went back to handoffs, or was archived) still lets a member remove theirs, and offers nothing else.
  const closed = [{ ...project, name: 'Closed', addable: false, membersMayAddSeats: true, mine: ['developer'] }];
  assert.match(text(await open(closed)), /Closed Your seats in this project: developer \. Remove my seats/);
  assert.doesNotMatch(await open(closed), /Add my seats|not switched this on/);
  assert.doesNotMatch(await open(closed, true), /Closed|Members may add/);
  // Who manages the workspace gets the switch per project, as it stands, and the same buttons as anyone for their own seats.
  const managed = await open([{ ...project, membersMayAddSeats: true }, { ...project, id: 'p2', name: 'Other' }], true);
  assert.match(managed, /<input type="checkbox"[^>]*id="members-add-seats-p1"[^>]*checked=""[^>]*\/><label for="members-add-seats-p1">Members may add their own seats to this project<\/label>/);
  assert.doesNotMatch(managed.match(/<input[^>]*id="members-add-seats-p2"[^>]*>/)[0], /checked/);
  assert.match(text(managed), /Collab You have no seats in this project\..*Members may add their own seats to this project Add my seats to this project/);
  // The button follows the switch for a manager as for anyone: on for the first project, off for the second.
  assert.deepEqual([...managed.matchAll(/<button( disabled="")?>Add my seats to this project<\/button>/g)].map(match => !match[1]), [true, false]);
  // The switch is right there, so a manager is not told that the owner has not switched it on.
  assert.doesNotMatch(managed, /not switched this on|Remove my seats/);
  const own = await open([{ ...project, membersMayAddSeats: true, mine: ['developer', 'reviewer', 'security'] }], true);
  // A manager often owns a project's main seats, so there is no one-press removal beside the switch.
  assert.match(text(own), /Your seats in this project: developer, reviewer, security \..*Members may add their own seats to this project/);
  assert.doesNotMatch(own, /Add my seats|Remove my seats/);
  // Nothing of it on the Inbox tab, and nothing at all where no project uses seats.
  assert.doesNotMatch(await open([project], false, 'inbox'), /Add my seats/);
  assert.doesNotMatch(await page().open(), /Add my seats|Members may add|Your seats/);
});

test('Runners tab: any member of the workspace opens it, and a seat with no runner says so on the Seats tab', async () => {
  const f = page(), html = await f.open('runners');
  assert.deepEqual(f.calls, ['runners']);
  assert.match(html, /<a[^>]*aria-current="page"[^>]*>Runners<\/a>/);
  assert.match(text(html), /Runners of ws for alice, people: Alice/);
  const waiting = await page({ view: { workspace: { id: 'ws', slug: 'team' }, seats: [{ ...seats[0], noRunner: true }, seats[1]] } }).open();
  assert.equal(text(waiting).match(/No runner yet/g).length, 1);
  assert.match(waiting, /No runner yet. Work waits for a personal or company <a[^>]*href="\/team\/agents\/runners"[^>]*>runner<\/a>/);
  assert.doesNotMatch(await page().open(), /No runner yet/);
});

test('Inbox tab: per seat, the issues that wait for it, with the reason and without running their text', async () => {
  const html = await page().open('inbox');
  assert.match(html, /<a[^>]*aria-current="page"[^>]*>Inbox<\/a>/);
  assert.match(html, /<section id="seat-seat-dev"[^>]*>.*?href="\/team\/issues\/CLB-1"[^>]*>CLB-1 &lt;b&gt;First&lt;\/b&gt;<\/a>.*?To resume.*?high.*?<\/section>/s);
  assert.match(html, /<section id="seat-seat-rel"[^>]*>.*?0 waiting.*?Nothing waits for this seat\./s);
  assert.doesNotMatch(html, /<b>First/);
});

test('working and waiting issues without keys link by issue ID', async () => {
  const view = { workspace: { id: 'ws', slug: 'team' }, seats: [{ ...seats[0],
    working: [{ ...seats[0].working[0], issueId: 'working/id', issueKey: null, lost: true }],
    waiting: [{ ...seats[0].waiting[0], issueId: 'waiting/id', issueKey: null }] }] };
  assert.match(await page({ view }).open(), /href="\/team\/issues\/working%2Fid"[^>]*>Being worked<\/a>/);
  assert.match(await page({ view }).open('inbox'), /href="\/team\/issues\/waiting%2Fid"[^>]*>&lt;b&gt;First&lt;\/b&gt;<\/a>/);
});

test('Floor tab: the existing floor under the same tabs; its old address leads there', async () => {
  const f = page({ handoffs: true });
  const html = await f.open('floor');
  assert.match(html, /<a[^>]*aria-current="page"[^>]*>Floor<\/a>.*Handoffs \(old\).*Floor of Team/s);
  assert.deepEqual(f.calls, ['floor']);
  const Old = load('src/app/(main)/[workspaceId]/agent-inbox/floor/page.tsx', { 'next/navigation': { redirect: path => { throw new Error(`redirect:${path}`); } } }).default;
  await assert.rejects(Old({ params: Promise.resolve({ workspaceId: 'team' }) }), { message: 'redirect:/team/agents/floor' });
});

test('the menu is told the page being read, not only the workspace the layout knows', () => {
  const seen = [];
  const Layout = load('src/components/layout/LayoutWithSidebar.tsx', {
    react: React, 'react/jsx-runtime': jsx,
    'next/navigation': { usePathname: () => '/weezboo/agents/inbox' },
    '@/components/layout/SimplifiedSidebar': { default: ({ pathname }) => { seen.push(pathname); return null; } },
    '@/components/providers/SidebarProvider': { useSidebar: () => ({ isMdUp: true }) },
    '@/context/AIContext': { AIProvider: ({ children }) => children },
    '@heroicons/react/24/outline': { ChevronLeftIcon: Empty, ChevronRightIcon: Empty },
    '@/components/ui/button': { Button: Empty }, '@/components/ai/ChatBar': { ChatBar: Empty },
  }).default;
  renderToStaticMarkup(React.createElement(Layout, { pathname: '/weezboo' }, 'page'));
  assert.deepEqual(seen, ['/weezboo/agents/inbox', '/weezboo/agents/inbox']);
});

test("a seat with the organisation's own role is shown by that role's name on the Seats and Inbox tabs (CLB-628)", async () => {
  const qa = { ...seats[0], id: 'seat-qa', name: 'QA-1', role: 'developer', customRole: 'QA Tester', isDefault: false, working: [], waiting: [] };
  const view = { workspace: { id: 'ws', slug: 'team' }, seats: [qa] };
  const html = await page({ view }).open();
  assert.match(text(html), /Waiting QA Tester QA-1 Collab Nothing 0/);
  assert.doesNotMatch(text(html), /developer QA-1/);
  assert.match(text(await page({ view }).open('inbox')), /QA-1 QA Tester seat of Collab · 0 waiting/);
});

test('a seat of the whole workspace shows that scope on the Seats and Inbox tabs (CLB-613)', async () => {
  const wide = { ...seats[0], id: 'seat-ws', name: 'WS-1', role: 'developer', isDefault: false, project: null, working: [], waiting: [] };
  const view = { workspace: { id: 'ws', slug: 'team' }, seats: [wide] };
  assert.match(text(await page({ view }).open()), /developer WS-1 Whole workspace Nothing 0/);
  assert.match(text(await page({ view }).open('inbox')), /WS-1 developer seat of the whole workspace · 0 waiting/);
});

test('the Seats tab names the project of each issue a seat of the whole workspace works on now (CLB-951)', async () => {
  const run = (id, issueKey, project) => ({ id, issueId: id, issueKey, title: `Work ${issueKey}`, since: '2026-11-16T10:00:00.000Z', lost: false, project });
  const wide = { ...seats[0], id: 'seat-ws', name: 'WS-1', role: 'developer', isDefault: false, project: null, working: [run('r5', 'AA-5', 'Alpha')], waiting: [] };
  const view = { workspace: { id: 'ws', slug: 'team' }, seats: [wide, seats[0]] };
  const html = text(await page({ view }).open());
  assert.match(html, /developer WS-1 Whole workspace AA-5 Work AA-5 Alpha 0/);
  // A project seat's issues are all of its project, which its Project column names already.
  assert.match(html, /Collab Developer Collab CLB-9 Being worked 1/);
});

test('the Inbox tab names the project of each issue that waits for a seat of the whole workspace (CLB-615)', async () => {
  const item = (issueId, issueKey, project) => ({ issueId, issueKey, title: `Work ${issueKey}`, priority: 'medium', category: 'todo', reason: 'assigned', lastRunAt: null, project });
  const wide = { ...seats[0], id: 'seat-ws', name: 'WS-1', role: 'developer', isDefault: false, project: null, working: [],
    waiting: [item('i5', 'AA-5', 'Alpha'), item('i7', 'BB-7', 'Beta')] };
  const view = { workspace: { id: 'ws', slug: 'team' }, seats: [wide, seats[0]] };
  const inbox = text(await page({ view }).open('inbox'));
  assert.match(inbox, /WS-1 developer seat of the whole workspace · 2 waiting AA-5 Work AA-5 Alpha Assigned medium BB-7 Work BB-7 Beta Assigned medium/);
  // A project seat's issues are all of its project, which its heading names already.
  assert.match(inbox, /Collab Developer developer seat of Collab · 1 waiting CLB-1 &lt;b&gt;First&lt;\/b&gt; To resume high/);
  assert.match(text(await page({ view }).open()), /developer WS-1 Whole workspace Nothing 2/);
});

const day = {
  workspace: { id: 'ws', slug: 'team' }, day: '2026-12-11', costShown: false,
  seats: [{ id: 'seat-dev', name: 'Collab Developer', role: 'developer', customRole: null, project: 'Collab', runs: 6,
    outcomes: { done: 2, in_review: 1, blocked: 0, lost: 1, open: 1, stopped: 1 } }],
  questions: [{ runId: 'run-2', issueId: 'i2', issueKey: 'CLB-2', title: '<b>Asked</b>', seatId: 'seat-dev', seat: 'Collab Developer', question: null, since: '2026-12-11T09:00:00.000Z' }],
  routines: [{ id: 'r1', title: 'Nightly triage', seatId: 'seat-dev', seat: 'Collab Developer', project: 'Collab', reason: 'Paused after three failed runs' }],
};
function todayPage(view = day) {
  const calls = [];
  const tabs = load('src/components/agents/AgentsTabs.tsx', { 'react/jsx-runtime': jsx, 'next/link': link });
  const Page = load('src/app/(main)/[workspaceId]/agents/[[...tab]]/page.tsx', {
    'react/jsx-runtime': jsx,
    'next/navigation': { redirect: path => { throw new Error(`redirect:${path}`); }, notFound: () => { throw new Error('404'); } },
    '@/lib/request-session': { getServerSession: async () => ({ user: { id: 'alice' } }) }, '@/lib/auth': { authOptions: {} },
    '@/lib/agents-page': { usesHandoffs: async () => false },
    '@/lib/agents-today': { readToday: async (userId, workspaceId) => { calls.push('today'); assert.deepEqual([userId, workspaceId], ['alice', 'team']); return view; } },
    './read-routines': {}, '@/components/agents/AgentRoutinesView': {},
    '@/lib/agent-floor': {}, '@/components/agents/AgentsTabs': tabs, '@/components/agents/AgentSeatsView': {}, '@/components/agents/AgentRunnersView': {},
    '@/components/agents/SeatRuleSwitch': {}, '@/components/agents/floor/OrganisationFloor': {},
    '@/components/agents/AgentsTodayView': load('src/components/agents/AgentsTodayView.tsx', { 'react/jsx-runtime': jsx, 'next/link': link, '@/components/agents/AgentsTabs': tabs }),
  }).default;
  return { calls, open: async () => renderToStaticMarkup(await Page({ params: Promise.resolve({ workspaceId: 'team', tab: ['today'] }) })) };
}

test('the Today tab lists a paused routine with its reason (criterion 3)', async () => {
  const f = todayPage(), html = await f.open();
  assert.deepEqual(f.calls, ['today']);
  assert.match(html, /<a[^>]*aria-current="page"[^>]*>Today<\/a>/);
  assert.match(html, /<section aria-label="Paused routines"[^>]*>.*Nightly triage.*Collab Developer.*Collab.*Paused after three failed runs.*<\/section>/s);
  // Per seat, today's runs by how they ended; the open questions each lead to their issue, without running its text.
  assert.match(text(html), /Collab Developer Collab 6 2 1 0 1 1 1 /);
  assert.match(html, /<a[^>]*href="\/team\/issues\/CLB-2"[^>]*>CLB-2 &lt;b&gt;Asked&lt;\/b&gt;<\/a>/);
  assert.doesNotMatch(html, /<b>Asked/);
  // No dollar figure for who may not see spend; an owner or admin sees the day's cost per seat.
  assert.doesNotMatch(html, /Cost|\$/);
  const billed = await todayPage({ ...day, costShown: true, seats: [{ ...day.seats[0], costUSD: 2.5 }, { ...day.seats[0], id: 'seat-2', name: 'Other', costUSD: null }] }).open();
  assert.match(text(billed), /Cost.*Collab Developer Collab 6 2 1 0 1 1 1 \$2\.50 .*Other Collab 6 2 1 0 1 1 1 not reported/);
  // A day with nothing to show says so in one line.
  assert.match(text(await todayPage({ ...day, seats: [], questions: [], routines: [] }).open()), /Nothing happened today\./);
  await assert.rejects(todayPage(null).open(), /404/);
});

const routinesView = {
  workspace: { id: 'ws', slug: 'team' },
  limits: { minMinutes: 60, maxMinutes: 525600, maxDailyCap: 24 },
  projects: [{ id: 'project', slug: 'collab', name: 'Collab', seats: [{ id: 'seat-dev', name: 'Collab Developer' }] }],
  routines: [
    { id: 'r1', projectId: 'project', project: 'Collab', seatId: 'seat-dev', seat: 'Collab Developer', title: 'Nightly triage', body: 'Triage new issues.',
      everyMinutes: 1440, dailyCap: 2, spendCapUSD: 8.5, nextDueAt: '2026-12-12T12:00:00.000Z', enabled: true, pausedReason: null },
    { id: 'r2', projectId: 'project', project: 'Collab', seatId: 'seat-rel', seat: 'Collab Release', title: 'Release sweep', body: 'Check releases.',
      everyMinutes: 60, dailyCap: 3, spendCapUSD: null, nextDueAt: '2026-12-12T13:00:00.000Z', enabled: false, pausedReason: 'Daily spend cap reached' },
  ],
};

function routinesComponent({ fetch, refresh } = {}) {
  const element = tag => props => React.createElement(tag, props);
  return load('src/components/agents/AgentRoutinesView.tsx', {
    react: React, 'react/jsx-runtime': jsx,
    'next/navigation': { useRouter: () => ({ refresh }) },
    '@/components/ui/button': { Button: ({ variant: _variant, size: _size, ...props }) => React.createElement('button', props) },
    '@/components/ui/input': { Input: element('input') }, '@/components/ui/textarea': { Textarea: element('textarea') },
  }, { fetch, FormData: global.window?.FormData }).AgentRoutinesView;
}

test('the Routines list shows each routine with its seat, interval, caps and state', async () => {
  const viewer = page({ routinesView: { ...routinesView, projects: [] } });
  const html = await viewer.open('routines');
  assert.deepEqual(viewer.calls, ['routines']);
  assert.match(html, /<a[^>]*aria-current="page"[^>]*>Routines<\/a>/);
  assert.match(text(html), /Nightly triage.*Collab Developer.*1,440 minutes.*Daily cap 2.*Spend cap \$8\.50.*Next due 2026-12-12 12:00 UTC.*On/);
  assert.match(text(html), /Release sweep.*Collab Release.*60 minutes.*Daily cap 3.*Spend cap None.*Next due 2026-12-12 13:00 UTC.*Off.*Daily spend cap reached/);
  assert.doesNotMatch(html, /<form|Add routine|>Edit<|Switch (on|off)/);
  const editable = await page({ routinesView }).open('routines');
  assert.match(text(editable), /Add routine.*Nightly triage.*Edit.*Switch off.*Release sweep.*Edit.*Switch on/);
});

test('an enabled routine in an inactive project offers its eligible viewer only Switch off', async () => {
  const [routine, stopped] = routinesView.routines.map(row => ({ ...row, body: null }));
  const view = { ...routinesView, projects: [], routines: [{ ...routine, stopProjectSlug: 'collab' }, stopped] };
  const document = new (require('jsdom').JSDOM)(await page({ routinesView: view }).open('routines')).window.document;
  const rows = [...document.querySelectorAll('ul[aria-label="Routines"] > li')];
  assert.deepEqual(rows.map(row => [...row.querySelectorAll('button')].map(button => button.textContent)), [['Switch off'], []]);
  assert.doesNotMatch(document.body.textContent, /Add routine/);
});

test('a refused save shows which template section is missing', async () => {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('<div id="root"></div>');
  const savedGlobals = { window: global.window, document: global.document, IS_REACT_ACT_ENVIRONMENT: global.IS_REACT_ACT_ENVIRONMENT };
  Object.assign(global, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const root = require('react-dom/client').createRoot(document.getElementById('root'));
  const calls = [];
  let refreshed = false;
  try {
    const View = routinesComponent({
      fetch: async (url, { method, body }) => {
        calls.push([url, method, JSON.parse(body)]);
        return { ok: false, json: async () => ({ error: 'template_required', missingSections: ['Done when'] }) };
      },
      refresh: () => { refreshed = true; },
    });
    await React.act(async () => root.render(React.createElement(View, { view: routinesView })));
    const button = label => [...document.querySelectorAll('button')].find(node => node.textContent === label);
    await React.act(async () => button('Add routine').click());
    const form = document.querySelector('form');
    form.elements.title.value = 'Check labels';
    form.elements.body.value = '## What\n\nReview the labels.';
    form.elements.spendCapUSD.value = '0';
    await React.act(async () => button('Save routine').click());
    assert.deepEqual(calls, []);
    assert.match(form.querySelector('[role="alert"]').textContent, /greater than zero/);
    form.elements.spendCapUSD.value = '';
    await React.act(async () => button('Save routine').click());
    assert.deepEqual(calls, [['/api/workspaces/ws/projects/collab/routines', 'POST', {
      seatId: 'seat-dev', title: 'Check labels', body: '## What\n\nReview the labels.', everyMinutes: 60, dailyCap: 3, spendCapUSD: null,
    }]]);
    assert.match(form.querySelector('[role="alert"]').textContent, /Done when/);
    assert.equal(form.elements.title.value, 'Check labels');
    assert.equal(form.elements.body.value, '## What\n\nReview the labels.');
    assert.equal(refreshed, false);
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
    Object.assign(global, savedGlobals);
  }
});

function seatsReader(seats, sources, connected, afterSeats = () => {}) {
  const prisma = { workspace: { findFirst: async () => ({ id: 'ws', slug: 'team' }) }, agentSeat: { findMany: async () => {
      const rows = seats.map(row => ({ user: { _count: { workspaceMemberships: 1 } }, ...row, owner: row.owner && { _count: { workspaceMemberships: 1, ownedWorkspaces: 0 }, ...row.owner } }));
      afterSeats();
      return rows;
    } },
    project: { findMany: async () => [] }, agentRunner: { findMany: async ({ where }) => connected.filter(row => where.ownerId.in.includes(row.ownerId)) },
    $queryRaw: async () => sources,
    $transaction: async (read, options) => {
      if (options?.isolationLevel !== 'RepeatableRead') return read(prisma);
      const readings = sources.slice();
      const people = connected.slice();
      return read({ ...prisma, $queryRaw: async () => readings,
        agentRunner: { findMany: async ({ where }) => people.filter(row =>
          where.trialSeatId ? where.trialSeatId.in.includes(row.trialSeatId) : where.ownerId.in.includes(row.ownerId)) } });
    } };
  const deps = { '@/lib/prisma': { prisma }, '@/lib/agent-handoffs': {}, '@/lib/agent-tokens': {}, '@/lib/issue-assignee': {} };
  const room = load('src/lib/agent-seats.ts', deps, { Date });
  const runners = load('src/lib/agent-runners.ts', { ...deps, '@/lib/agent-seats': room }, { Date });
  const { readSeats } = load('src/lib/agents-page.ts', {
    ...deps, '@/lib/post-access': { postWorkspaceAccessWhere: () => ({}) },
    '@/lib/issue-finder': { issueAccessWhere: () => ({}), issueReadAccessWhere: () => ({}) },
    '@/lib/agent-runs': { inboxOf: async () => ({ items: [] }) },
    '@/lib/agent-runners': runners, '@/lib/agent-seats': room,
    '@/lib/permissions': { Permission: {}, checkUserPermission: async id => ({ hasPermission: id === 'manager' }) },
    '@/lib/workspace-authority': {},
  }, { Date });
  return readSeats;
}

test('Seats tab: positive capacity requires an eligible owner, project, account and live holder', async () => {
  const now = new Date();
  const membership = { workspaceMemberships: 0, ownedWorkspaces: 0 };
  const seat = { id: 'A', name: 'Seat A', role: 'developer', userId: 'account-A', byRunner: true, ownerId: 'ada',
    owner: { name: 'Ada', _count: membership }, runs: [], project: null, projectId: null };
  const source = { seatId: 'A', id: 'pool', name: 'Pool', kind: 'company', admittedAt: now, lastSeenAt: now,
    state: 'working', room: 80, roomAt: now, roomProgram: 'TrialProgram', tokens: 1, active: true, unexpired: 1,
    eligible: true, trial: true, onTrialSeat: true, legacy: false, shared: false };
  const read = seatsReader([seat], [source], []);
  const verify = async (eligible, state = 'held') => {
    const view = await read('manager', 'team');
    const row = view.seats[0];
    assert.equal(row.runners[0].tokenState, state);
    assert.equal(row.room?.room, eligible ? 80 : undefined);
    assert.equal(row.runners[0].room?.room, eligible ? 80 : undefined);
    assert.equal((await page({ view }).open()).includes('80%'), eligible);
    assert.equal(JSON.stringify(view).includes('TrialProgram'), eligible);
  };
  await verify(false);
  membership.ownedWorkspaces = 1;
  await verify(true);
  membership.ownedWorkspaces = 0;
  membership.workspaceMemberships = 1;
  await verify(true);
  seat.project = { name: 'Old', isArchived: true };
  await verify(false);
  seat.project = null;
  source.active = false;
  await verify(false);
  source.active = true;
  source.unexpired = 0;
  await verify(false, 'expired');
});

test('Seats tab: an older personal runner without a seat membership keeps only its own legacy figure', async () => {
  const now = new Date();
  const seat = { id: 'A', name: 'Seat A', role: 'developer', userId: 'account-A', byRunner: true, ownerId: 'ada',
    owner: { name: 'Ada' }, runs: [], project: null, projectId: null, user: { _count: { workspaceMemberships: 0 } } };
  const personal = { id: 'laptop', ownerId: 'ada', name: 'Ada laptop', kind: 'person', admittedAt: now, lastSeenAt: now, state: 'working' };
  const source = { ...personal, seatId: 'A', cached: 61, cachedProgram: 'EarlyProgram', cachedAt: now,
    active: false, eligible: true, legacy: true, room: null, roomAt: null, roomProgram: null, tokens: 0, unexpired: 0 };
  const connected = [personal];
  const read = seatsReader([seat], [source], connected);
  const current = async (id = 'ada') => (await read(id, 'team')).seats[0];
  const initial = await current();
  assert.equal(initial.room.room, 61);
  assert.equal('user' in initial, false);
  assert.equal((await current('member')).room, null);
  connected.push({ trialSeatId: 'A', removedAt: now });
  assert.equal((await current()).room.kind, 'no_room');
  connected.pop();
  source.legacy = false;
  assert.equal((await current()).room.kind, 'no_room');
  source.legacy = true;
  seat.user._count.workspaceMemberships = 1;
  assert.equal((await current()).room.kind, 'no_room');
  seat.user._count.workspaceMemberships = 0;
  source.tokens = source.unexpired = 1;
  const inactive = await current();
  assert.equal(inactive.room.kind, 'no_room');
  assert.equal(inactive.runners[0].room, null);
});

test('Seats tab: checkout drops trial room even while its token is held', async () => {
  const now = new Date();
  const seat = { id: 'A', name: 'Seat A', role: 'developer', userId: 'account-A', byRunner: true, ownerId: 'ada',
    owner: { name: 'Ada' }, runs: [], project: null, projectId: null, room: 80, roomAt: now, roomProgram: 'TrialProgram' };
  const trial = { id: 'pool', trialSeatId: seat.id, trialUsedAt: null };
  const source = { seatId: seat.id, id: trial.id, name: 'Pool', kind: 'company', admittedAt: now, lastSeenAt: now,
    state: 'working', room: 80, roomAt: now, roomProgram: 'TrialProgram', tokens: 1, active: true, unexpired: 1,
    eligible: true, trial: true, onTrialSeat: true, legacy: false, shared: false };
  const sources = [source];
  const read = seatsReader([seat], sources, [trial]);
  const before = (await read('ada', 'team')).seats[0];
  assert.equal(before.room.room, 80);
  assert.equal(before.runners[0].room.room, 80);

  trial.trialUsedAt = now;
  const spent = (await read('ada', 'team')).seats[0];
  assert.equal(spent.room.kind, 'no_room');
  assert.equal(spent.noRunner, false);
  assert.equal(spent.runners[0].tokenState, 'held');
  assert.equal(spent.runners[0].room, null);

  sources.push({ ...source, id: 'laptop', name: 'Ada laptop', kind: 'person', trial: false, onTrialSeat: false,
    shared: true, room: 35, roomProgram: 'PersonalProgram' });
  const view = await read('manager', 'team');
  assert.equal(view.seats[0].room.room, 35);
  const html = await page({ view }).open();
  assert.match(text(html), /Pool: held.*Ada laptop: held.*35%/);
  assert.doesNotMatch(html, /80%|TrialProgram/);
  assert.doesNotMatch(JSON.stringify(view), /TrialProgram/);
});

test('Seats tab: a spent or removed trial cannot supply cached room', async () => {
  const now = new Date();
  const seat = { id: 'A', name: 'Seat A', role: 'developer', userId: 'account-A', byRunner: true, ownerId: 'ada',
    owner: { name: 'Ada' }, runs: [], project: null, projectId: null, room: 80, roomProgram: 'TrialProgram', roomAt: now };
  const personal = { id: 'laptop', ownerId: 'ada', name: 'Ada laptop', kind: 'person', admittedAt: now, lastSeenAt: now, state: 'working' };
  // The last trial token was revoked. The personal runner has no token or report yet.
  const row = { ...personal, seatId: seat.id, cached: 80, cachedProgram: 'TrialProgram', cachedAt: now, legacy: false,
    eligible: true, shared: true, room: null, roomAt: null, roomProgram: null, tokens: 0, active: true, unexpired: 0 };
  const readSeats = seatsReader([seat], [row], [personal]);
  const view = await readSeats('ada', 'team');
  assert.equal(view.seats[0].noRunner, true);
  assert.doesNotMatch(await page({ view }).open(), /80%|TrialProgram/);
  assert.equal(view.seats[0].room.kind, 'unknown');
  Object.assign(row, { room: 0, roomProgram: 'PersonalProgram', roomAt: now });
  const empty = await readSeats('manager', 'team');
  assert.equal(empty.seats[0].room.kind, 'no_room');
  const html = await page({ view: empty }).open();
  assert.match(html, /no room/);
  assert.doesNotMatch(html, /80%|TrialProgram/);
  Object.assign(row, { room: 35, roomProgram: 'PersonalProgram', roomAt: now });
  const current = await readSeats('manager', 'team');
  assert.match(await page({ view: current }).open(), /35%/);
  assert.doesNotMatch(JSON.stringify(current), /TrialProgram/);
  assert.equal((await readSeats('member', 'team')).seats[0].room, null);
});

test('Seats tab: reusing the seat ID between reads never puts the new owner’s readings on the old card', async () => {
  const now = new Date();
  const seats = [{ id: 'A', name: 'Planner', userId: 'account-A', ownerId: 'ada', owner: { name: 'Ada' },
    byRunner: true, role: 'planner', projectId: null, project: null, runs: [] }];
  const sources = [{ seatId: 'A', id: 'ada-mac', name: 'Ada laptop', kind: 'person', admittedAt: now, lastSeenAt: now,
    state: 'working', tokens: 1, active: true, unexpired: 1, room: 35, roomAt: now, roomProgram: 'AdaProgram',
    eligible: true, onTrialSeat: false, shared: true, legacy: false }];
  const readSeats = seatsReader(seats, sources, [], () => {
    seats[0] = { ...seats[0], ownerId: 'bob', owner: { name: 'Bob' } };
    sources[0] = { ...sources[0], id: 'bob-mac', name: 'Bob laptop', room: 15, roomProgram: 'BobProgram' };
  });
  const [before] = (await readSeats('ada', 'team')).seats;
  assert.equal(seats[0].ownerId, 'bob');
  assert.equal(before.owner, 'Ada');
  assert.equal(before.runner, 'Ada laptop');
  assert.equal(before.room.room, 35);
  assert.equal(before.runners[0].room.room, 35);
  assert.doesNotMatch(JSON.stringify(before), /Bob/);
  const [after] = (await readSeats('ada', 'team')).seats;
  assert.equal(after.runner, 'Bob laptop');
  assert.equal(after.room, null);
  assert.equal(after.runners[0].room, null);
  assert.doesNotMatch(JSON.stringify(after), /BobProgram/);
});

test('Seats tab: a replacement after the readings cannot change the personal runner, holders or room in that snapshot', async () => {
  const now = new Date(), earlier = new Date(now.getTime() - 60_000);
  const seat = { id: 'A', name: 'Seat A', role: 'developer', userId: 'account-A', byRunner: true, ownerId: 'ada',
    owner: { name: 'Ada' }, runs: [], project: null, projectId: null };
  const hand = { ...seat, id: 'H', byRunner: false, userId: 'account-H' };
  const other = { ...hand, id: 'B', userId: 'account-B', ownerId: 'bob', owner: { name: 'Bob' } };
  const first = { seatId: 'A', id: 'first', name: 'Ada laptop', kind: 'person', admittedAt: new Date(now.getTime() - 120_000), lastSeenAt: now,
    state: 'working', tokens: 1, active: true, unexpired: 1, room: 35, roomAt: now, roomProgram: 'PrivateProgram', eligible: true, onTrialSeat: false, legacy: false, shared: true };
  const replacement = { ...first, id: 'second', name: 'Ada desktop', admittedAt: earlier, room: 15, roomAt: earlier };
  const sources = [first];
  const readSeats = seatsReader([seat, hand, other], sources, [
    { ...replacement, ownerId: 'ada' }, { id: 'third', ownerId: 'bob', name: 'Bob laptop' },
  ]);
  const [current, manual, bob] = (await readSeats('ada', 'team')).seats;
  assert.equal(current.runner, 'Ada laptop');
  assert.equal(current.room.room, 35);
  assert.deepEqual(Array.from(current.runners, r => [r.name, r.tokenState, r.room.room]), [['Ada laptop', 'held', 35]]);
  assert.equal(manual.runner, 'Ada laptop');
  assert.equal(manual.room.kind, 'unknown');
  assert.equal(bob.runner, 'Bob laptop');

  sources.push({ ...first, id: 'pool', name: 'Pool', kind: 'company', room: 25 }, replacement);
  const updated = (await readSeats('manager', 'team')).seats[0];
  assert.equal(updated.runner, 'Ada desktop');
  assert.equal(updated.room.room, 25);
  assert.deepEqual(Array.from(updated.runners, r => [r.name, r.room.room]), [['Pool', 25], ['Ada desktop', 15]]);
  assert.doesNotMatch(JSON.stringify(await readSeats('member', 'team')), /PrivateProgram/);

  sources.splice(1, 1);
  replacement.unexpired = 0;
  const expired = (await readSeats('ada', 'team')).seats[0];
  assert.equal(expired.tokenExpired, true);
  assert.equal(expired.room.kind, 'no_room');
  assert.equal(expired.runners[0].room, null);
  replacement.tokens = 0;
  const renewing = (await readSeats('ada', 'team')).seats[0];
  assert.equal(renewing.noRunner, true);
  assert.equal(renewing.tokenExpired, false);
  assert.equal(renewing.room.room, 15);
});

test("Seats tab: each seat lists every runner that holds its token, with that runner's token state and room, and room stays private where it was withheld", async () => {
  const rows = ['A', 'B', 'C', 'D'].map(id => ({ id, name: 'Seat ' + id, role: 'developer', userId: 'account-' + id,
    byRunner: true, ownerId: 'ada', user: { _count: { workspaceMemberships: 1 } },
    owner: { name: 'Ada', _count: { ownedWorkspaces: 1, workspaceMemberships: 0 } }, runs: [], project: null, projectId: null }));
  const holder = (name, room, tokenState = 'held') => ({ runnerId: name, name, tokenState, kind: name === 'Ada laptop' ? 'person' : 'company',
    room: { kind: 'room', room, program: 'PrivateProgram', at: new Date() } });
  const holders = new Map([['A', [holder('Ada laptop', 40), holder('stech-pool-1', 90)]],
    ['B', [holder('pool-2', 10, 'renewing')]], ['C', [holder('pool-3', 15, 'expired')]], ['D', []]]);
  const prisma = { workspace: { findFirst: async () => ({ id: 'ws', slug: 'team' }) }, agentSeat: { findMany: async () => rows },
    project: { findMany: async () => [] }, agentRunner: { findMany: async () => [] }, $transaction: async read => read(prisma) };
  const { readSeats } = load('src/lib/agents-page.ts', {
    '@/lib/prisma': { prisma }, '@/lib/post-access': { postWorkspaceAccessWhere: () => ({}) },
    '@/lib/issue-finder': { issueAccessWhere: () => ({}), issueReadAccessWhere: () => ({}) },
    '@/lib/agent-runs': { inboxOf: async () => ({ items: [] }) },
    // An older account snapshot disagrees after renewal on A and revocation on D.
    '@/lib/agent-runners': { fetchedBy: async () => new Map(rows.map(row => [row.userId, { state: row.id === 'A' ? 'expired' : 'held' }])),
      seatRunnerHolders: () => holders },
    '@/lib/agent-seats': { MEMBER_ROLES: [], seatRoom: () => ({ kind: 'no_room', reason: 'no runner is connected' }),
      runnerRooms: async (db, ids) => { assert.equal(db, prisma); assert.deepEqual([...ids], ['A', 'B', 'C', 'D']); return new Map(ids.map(id => [id, [{ kind: 'company', active: true }]])); } },
    '@/lib/permissions': { Permission: {}, checkUserPermission: async id => ({ hasPermission: id === 'manager' }) },
    '@/lib/workspace-authority': {},
  });
  for (const reader of ['ada', 'manager', 'member']) {
    const view = await readSeats(reader, 'team');
    const html = await page({ view }).open();
    const [a, b, c, d] = html.match(/<tr\b[^>]*><th scope="row".*?<\/tr>/gs).map(text);
    assert.match(a, /Seat A .*Ada laptop: held.*stech-pool-1: held/);
    assert.match(b, /Seat B .*pool-2: renewing/);
    assert.doesNotMatch(a + b, /Token expired|No runner yet/);
    assert.match(c, /Seat C .*pool-3: expired.*Token expired/);
    assert.doesNotMatch(c, /15%/);
    assert.match(d, /Seat D .*No runner yet/);
    if (reader === 'member') {
      assert.ok(view.seats.every(seat => seat.room === null && seat.runners.every(runner => runner.room === null)));
      assert.doesNotMatch(JSON.stringify(view), /PrivateProgram/);
      assert.doesNotMatch(html, /%|PrivateProgram|percent room/);
    } else {
      assert.match(a, /Ada laptop: held.*40%.*stech-pool-1: held.*90%/);
      assert.doesNotMatch(a + b + c, /no runner is connected/);
    }
  }
});

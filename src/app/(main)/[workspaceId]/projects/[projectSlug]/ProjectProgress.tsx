'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { EpicProgress } from '@/app/api/projects/[projectId]/progress/route';
import type { ProjectSummary } from '@/hooks/queries/useProjects';
import { cn } from '@/lib/utils';

type Card = EpicProgress['cards'][number];
type Related = Card['dependsOn'][number];
type Work = ProjectSummary['overview']['work'];
const groups = ['done', 'in_review', 'in_progress', 'blocked', 'todo', 'cancelled'] as const;
const labels = { done: 'done', in_review: 'in review', in_progress: 'in progress', blocked: 'blocked', todo: 'to do', cancelled: 'cancelled' };
const ink = {
  done: 'text-teal-300', in_review: 'text-blue-300', in_progress: 'text-amber-300',
  blocked: 'text-rose-300', todo: 'text-collab-400', cancelled: 'text-zinc-400',
};
const panel = 'min-w-0 rounded-xl border border-white/[.12] bg-collab-800';
const line = 'border-white/[.10]';
const link = 'text-teal-300 hover:underline';
const action = 'rounded-lg border border-white/20 px-3 py-2 text-[13px] font-medium hover:bg-white/5';
const order = { in_progress: 0, blocked: 1, in_review: 2, todo: 3, done: 4, cancelled: 5 };
const open = (issue: Related) => issue.group !== 'done' && issue.group !== 'cancelled';

function Status({ issue }: { issue: Related }) {
  return <span className={cn('inline-flex min-w-0 items-center gap-1.5 break-words text-xs', ink[issue.group])}>
    <span aria-hidden="true">{issue.group === 'in_review' ? '◆' : issue.group === 'todo' ? '□' : issue.group === 'cancelled' ? '×' : '■'}</span>
    {issue.status}
  </span>;
}

export function ProjectProgress({ projectId, epics, base, selected, select }: {
  projectId: string; epics: Work; base: string; selected: string | null; select: (epic: string) => void;
}) {
  const epic = selected !== null ? epics.find(item => item.issueKey === selected || item.id === selected)
    : epics.find(item => !item.done) ?? epics[0];
  useEffect(() => {
    if (selected === null && epic) select(epic.issueKey ?? epic.id);
  }, [selected, epic, select]);
  const query = useQuery<EpicProgress>({
    queryKey: ['projectSummary', projectId, 'progress', epic?.id],
    enabled: Boolean(epic), gcTime: 0, retry: false,
    queryFn: async ({ signal }) => {
      if (!epic) throw new Error('Choose an epic');
      const response = await fetch('/api/projects/' + encodeURIComponent(projectId) + '/progress?epicId=' + encodeURIComponent(epic.id),
        { signal, cache: 'no-store' });
      if (!response.ok) throw new Error('Progress unavailable');
      return response.json();
    },
  });
  if (!epics.length) return <p role="status" className="py-5 text-collab-400">No epics in this project yet.</p>;
  const data = epic && query.data?.epic.id === epic.id ? query.data : undefined;
  return (
    <div className="mt-4 [&_button:focus-visible]:!outline [&_button:focus-visible]:!outline-2 [&_button:focus-visible]:!outline-teal-200">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[13px]">
        <label className="flex min-w-0 max-w-full items-center gap-2 text-collab-400">
          Epic
          <select className="min-w-0 max-w-md truncate rounded-lg border border-white/15 bg-collab-800 px-2 py-2 text-collab-50"
            value={epic?.issueKey ?? epic?.id ?? ''} onChange={event => select(event.target.value)}>
            {!epic && <option value="" disabled>Choose an epic</option>}
            {epics.map(item => <option key={item.id} value={item.issueKey ?? item.id}>{item.issueKey} · {item.title}</option>)}
          </select>
        </label>
        <div className="flex items-center gap-3 text-collab-400">
          {data && !query.isError && Boolean(query.dataUpdatedAt) && <span>Fetched {new Date(query.dataUpdatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>}
          <button type="button" className={action} disabled={!epic || query.isFetching} onClick={() => query.refetch()}>
            {query.isFetching ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>
      {!epic ? <p role="status" className="py-5 text-collab-400">This epic is unavailable. Choose another epic.</p>
        : query.isError ? <p role="alert" className="py-5 text-rose-300">Could not load progress. Refresh to try again.</p>
        : !data ? <p role="status" className="py-5 text-collab-400">Loading progress…</p>
          : <Split key={epic.id} data={data} issueBase={base.slice(0, base.lastIndexOf('/projects/')) + '/issues/'} />}
    </div>
  );
}

function Totals({ cards, selected, choose }: { cards: Card[]; selected?: string; choose: (id: string) => void }) {
  const pulls = cards.flatMap(card => card.pulls);
  const counts = groups.map(group => ({ group, items: cards.filter(card => card.group === group) })).filter(row => row.items.length);
  return (
    <div className="min-w-0 space-y-3">
      <p className="text-collab-400"><strong className="text-[26px] font-semibold tracking-tight text-collab-50">
        {cards.filter(card => card.group === 'done').length} of {cards.length}</strong> issues marked done</p>
      <div className="flex gap-[min(0.25rem,0.65%)]" aria-label="Issue progress">
        {counts.map(({ group, items }) => cards.length > 60
          ? <span key={group} style={{ flex: items.length }} className={cn('h-4 rounded-sm bg-current', ink[group])} />
          : items.map(item => <button key={item.id} type="button" title={(item.issueKey ?? item.title) + ' · ' + item.status}
            aria-label={'Show ' + (item.issueKey ?? item.title)} aria-pressed={item.id === selected} onClick={() => choose(item.id)}
            className={cn('h-4 min-w-0 flex-1 rounded-sm border border-current hover:brightness-125', ink[group],
              group !== 'todo' && group !== 'cancelled' && 'bg-current', 'aria-pressed:![outline:1px_solid_white] !outline-offset-2')} />))}
      </div>
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-[13px]">
        {counts.map(({ group, items }) => <li key={group} className={ink[group]}>{items.length} {labels[group]}</li>)}
      </ul>
      <details className="text-[13px] text-collab-400">
        <summary className="cursor-pointer list-none">
          {pulls.length ? pulls.filter(pr => pr.state === 'MERGED').length + ' of ' + pulls.length + ' pull requests merged' : 'Pull requests unverified'}
          <span className={cn('ml-3', link)}>Why the difference?</span>
        </summary>
        <p className="mt-2">Each direct child counts once, including release work. Cancelled work stays separate.
          A card can have several linked pull requests or none. Merging code does not close an issue or confirm a release.
          Check counts reflect the last results recorded in Collab. Open GitHub for the latest results.</p>
      </details>
    </div>
  );
}

function Hold({ cards, epic, choose, issueUrl }: EpicProgress & Pick<Navigate, 'choose' | 'issueUrl'>) {
  const epicWaiting = open(epic) && epic.dependsOn.some(open);
  const epicHeld = epic.group === 'blocked' || epicWaiting;
  const waiting = cards.filter(card => card.group === 'blocked' || (open(card) && card.dependsOn.some(open)));
  const blocked = waiting.filter(card => card.group === 'blocked');
  const focus = epicWaiting ? epic : blocked[0] ?? waiting[0];
  const blocker = focus?.dependsOn.find(open);
  const releases = [epic, ...cards].filter(card => card.releaseChecks);
  const checks = releases.flatMap(card => card.releaseChecks ?? []);
  const verified = checks.length > 0 && releases.every(card => card.releaseChecks?.length) && checks.every(check => check.checked !== null);
  return (
    <details className={cn(panel, 'group mb-5')}>
      <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2 p-4">
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <strong className={cn('font-medium', (blocked.length || epicHeld) && 'text-amber-300')}>
            {epicHeld ? 'Epic on hold' : blocked.length ? blocked.length + ' blocked' :
              waiting.length ? 'Waiting on prerequisites' : 'No open blockers recorded'}
          </strong>
          {focus && <span className="text-[13px] text-collab-400">{focus.issueKey ?? focus.title}
            {blocker ? ' needs ' + (blocker.issueKey ?? blocker.title) + ' · ' + blocker.status : ' · ' + focus.title}</span>}
        </span>
        <span className={cn(link, 'text-[13px]')}>
          {verified ? checks.filter(item => item.checked).length + ' of ' + checks.length + ' release checks marked done' : 'Release checks unverified'}
          <span aria-hidden="true" className="ml-2 group-open:hidden">+</span>
          <span aria-hidden="true" className="ml-2 hidden group-open:inline">−</span>
        </span>
      </summary>
      <div className={cn('space-y-3 border-t p-4 text-[13px]', line)}>
        {epic.dependsOn.map(item => <a key={item.id} className={cn(link, 'block')} href={issueUrl(item)}>
          {open(epic) && open(item) ? (epic.issueKey ?? epic.title) + ' needs' : 'Epic prerequisite ·'} {item.issueKey ?? item.title} · {item.status} ↗</a>)}
        {epic.blocks.map(item => <a key={item.id} className={cn(link, 'block')} href={issueUrl(item)}>
          {open(epic) && open(item) ? (epic.issueKey ?? epic.title) + ' blocks' : 'Downstream work ·'} {item.issueKey ?? item.title} · {item.status} ↗</a>)}
        {waiting.map(card =>
          <div key={card.id} className="flex flex-wrap gap-x-2">
            <button type="button" className={cn(link, 'text-left')} onClick={() => choose(card.id)}>{card.issueKey} · {card.title}</button>
            <span className="text-collab-400">{card.dependsOn.filter(open).map(dep => 'Waiting on ' + (dep.issueKey ?? dep.title)).join(' · ') || card.status}</span>
          </div>)}
        {!releases.length && <p className="text-collab-400">No release checklist is recorded for these issues.</p>}
        {releases.map(card => <div key={card.id}>
          {card.id === epic.id ? <a href={issueUrl(epic)} className={link}>{epic.issueKey} · {epic.title} ↗</a>
            : <button type="button" className={cn(link, 'text-left')} onClick={() => choose(card.id)}>{card.issueKey} · {card.title}</button>}
          {!!card.releaseChecks?.length && <ul className="mt-2 space-y-1.5">{card.releaseChecks.map((check, i) =>
            <li key={i} className="flex items-start gap-3">
              <span className={cn('shrink-0', check.checked ? 'text-teal-300' : 'text-collab-400')}>{check.checked === null ? 'Unverified' : check.checked ? 'Done' : 'Pending'}</span>{check.text}
            </li>)}</ul>}
        </div>)}
        {!!releases.length && <p className="text-collab-400">Checks reflect the recorded checklists. Deployment needs separate evidence.</p>}
      </div>
    </details>
  );
}

type Navigate = { issueUrl: (issue: Related) => string; local: Set<string>; choose: (id: string) => void };

function Dependencies({ card, local, choose, issueUrl }: { card: Card } & Navigate) {
  const sides = [card.dependsOn, card.blocks];
  const connected = sides.some(items => items.length);
  const completed = card.dependsOn.filter(item => item.group === 'done').length;
  const follow = (item: Related, className: string, text: string) => local.has(item.id)
    ? <button key={item.id} type="button" className={className} onClick={() => choose(item.id)}>{text}</button>
    : <a key={item.id} className={className} href={issueUrl(item)}>{text} ↗</a>;
  return (
    <div className={cn('space-y-4 border-t p-4 sm:p-5', line)}>
      <h4 className="font-medium">{card.dependsOn.length ? completed + ' of ' + card.dependsOn.length + ' prerequisites done' : 'No recorded prerequisites'}</h4>
      {connected && <>
        <div className="grid grid-cols-[minmax(0,1fr)_10%_minmax(0,1fr)_10%_minmax(0,1fr)] items-center gap-y-2 text-center text-[11px] text-collab-400">
          <span>Depends on</span><span className="col-start-3">Selected</span><span className="col-start-5">Blocks</span>
          {sides.map((items, side) => <div key={side} className={cn('relative row-start-2 flex flex-col gap-2', side ? 'col-start-5' : 'col-start-1')}>
            {items.slice(0, 3).map(item => follow(item,
              'flex min-h-12 items-center justify-center rounded-md border border-white/25 bg-collab-900 px-1 py-2 font-mono text-xs text-collab-50 hover:border-teal-300',
              item.issueKey ?? item.title))}
            {!items.length && <span>None</span>}
            {!!items.length && <svg aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none"
              className={cn('absolute top-0 h-full w-[37.5%] overflow-visible', side ? 'right-full -scale-x-100' : 'left-full')}>
              {items.slice(0, 3).map((item, index) => {
                const y = (index + .5) * 100 / Math.min(3, items.length);
                return <path key={item.id} d={'M0 ' + y + ' C55 ' + y + ' 45 50 100 50'} fill="none" stroke="currentColor" strokeWidth="1.2" vectorEffect="non-scaling-stroke" />;
              })}
            </svg>}
          </div>)}
          <span className={cn('col-start-3 row-start-2 rounded-md border border-current bg-collab-900 px-1 py-2 font-mono text-xs', ink[card.group])}>
            {card.issueKey ?? card.title}<span className="mt-1 block font-sans text-[11px]">{card.status}</span></span>
        </div>
        <ul>{sides.flatMap((items, side) => items.map(item => (
          <li key={side + item.id} className={cn('flex flex-wrap items-center justify-between gap-1 border-t py-2.5 text-[13px]', line)}>
            <div className="min-w-0">
              {follow(item, cn(link, 'text-left'), (item.issueKey ? item.issueKey + ' · ' : '') + item.title)}
              <p className="mt-1 text-xs text-collab-400">{side ? 'Blocks' : 'Depends on'} · {item.status}</p>
            </div>
            <span aria-hidden="true" className="text-teal-300">→</span>
          </li>
        )))}</ul>
      </>}
    </div>
  );
}

function Split({ data: { cards, epic }, issueBase }: { data: EpicProgress; issueBase: string }) {
  const [filter, setFilter] = useState('All');
  const [search, setSearch] = useState('');
  const [selection, setSelection] = useState<{ id: string }>();
  const selectedPanel = useRef<HTMLElement>(null);
  const selectedRow = useRef<HTMLButtonElement>(null);
  const searchField = useRef<HTMLInputElement>(null);
  const issueUrl = (item: Related) => issueBase + encodeURIComponent(item.id);
  const local = new Set(cards.map(item => item.id));
  const term = search.trim().toLowerCase();
  const visible = cards.filter(card => {
    if (filter === 'Done' && card.group !== 'done') return false;
    if (filter === 'Current & next' && !open(card)) return false;
    return !term || [card.issueKey, card.title, ...card.pulls.map(pr => 'PR #' + pr.number)]
      .some(text => text?.toLowerCase().includes(term));
  }).sort((a, b) => order[a.group] - order[b.group] || (a.wave ?? Infinity) - (b.wave ?? Infinity));

  const card = visible.find(item => item.id === selection?.id) ?? visible[0];
  const choose = (id: string) => {
    if (!visible.some(item => item.id === id)) { setSearch(''); setFilter('All'); }
    setSelection({ id });
  };
  useLayoutEffect(() => {
    if (!selection) return;
    selectedPanel.current?.focus({ preventScroll: true });
    selectedPanel.current?.scrollIntoView?.({ block: 'nearest' });
  }, [selection]);
  return (
    <div className="[overflow-wrap:anywhere]">
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,25rem),1fr))] items-center gap-5 py-6">
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <a className={cn(link, 'font-mono uppercase tracking-wide')} href={issueUrl(epic)}>Epic {epic.issueKey} ↗</a>
            <Status issue={epic} />
          </div>
          <h2 className="text-[clamp(1.6rem,3vw,2.5rem)] font-semibold leading-tight tracking-[-0.04em]">{epic.title}</h2>
          {epic.brief && <p className="max-w-xl leading-relaxed text-collab-400">{epic.brief}</p>}
        </div>
        {!!cards.length && <Totals cards={cards} selected={card?.id} choose={choose} />}
      </div>
      <Hold cards={cards} epic={epic} choose={choose} issueUrl={issueUrl} />
      {!cards.length ? <p role="status" className="text-collab-400">No direct children to show for this epic.</p> : <>
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,27rem),1fr))] items-start gap-4">
          <section aria-label="Work list" className={cn(panel, 'overflow-hidden')}>
            <div className="flex flex-wrap items-center justify-between gap-1 px-4 pt-4">
              <h3 className="text-lg font-semibold tracking-tight">Work list</h3>
              <span role="status" className="text-xs text-collab-400">{visible.length} of {cards.length} shown</span>
            </div>
            <div className={cn('mt-1 flex flex-wrap gap-4 border-b px-4', line)}>
              {['All', 'Current & next', 'Done'].map(name =>
                <button type="button" key={name} aria-pressed={filter === name} onClick={() => setFilter(name)}
                  className={cn('border-b-2 py-2.5 text-[13px] font-medium', filter === name ? 'border-teal-300' : 'border-transparent text-collab-400 hover:text-white')}>{name}</button>)}
            </div>
            <div className="p-4">
              <input ref={searchField} type="search" aria-label="Find a card or PR" placeholder="Find a card or PR"
                className="w-full rounded-lg border border-white/[.12] bg-collab-700 px-3 py-2 text-[13px] placeholder:text-collab-400"
                value={search} onChange={event => setSearch(event.target.value)} />
            </div>
            <div className="grid grid-cols-[2.5rem_1fr_26%] gap-2 bg-collab-700 px-4 py-2 text-xs text-collab-400">
              <span>Wave</span><span>Issue</span><span>Status</span>
            </div>
            <ul className="max-h-[min(52vh,36rem)] overflow-y-auto">
              {visible.map(item => (
                <li key={item.id}>
                  <button type="button" ref={item.id === card.id ? selectedRow : undefined} onClick={() => choose(item.id)}
                    aria-pressed={item.id === card.id}
                    className={cn('grid w-full grid-cols-[2.5rem_1fr_26%] items-center gap-2 border-b px-4 py-3 text-left text-[13px] hover:bg-white/5 focus-visible:-outline-offset-2',
                      line, item.id === card.id && 'bg-teal-400/10 shadow-[inset_3px_0_#5eead4]')}>
                    <span className="font-mono text-xs text-collab-400">{item.wave?.toString().padStart(2, '0') ?? '—'}</span>
                    <span className="min-w-0">
                      <span className={cn('mb-1 block font-mono text-xs', item.id === card.id ? 'text-teal-300' : 'text-collab-400')}>{item.issueKey}</span>
                      {item.title}
                    </span>
                    <Status issue={item} />
                  </button>
                </li>
              ))}
            </ul>
            {!visible.length && <p className="p-4 text-collab-400">No matching cards. <button type="button" className={link}
              onClick={() => { setSearch(''); setFilter('All'); searchField.current?.focus(); }}>Clear filters</button></p>}
          </section>
          <section ref={selectedPanel} tabIndex={-1} aria-label="Selected issue" className={cn(panel, 'scroll-mt-3 focus-visible:outline-teal-200')}>
            {card ? <>
              <div className="space-y-3 p-4 sm:p-5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-mono uppercase tracking-wide text-teal-300">{card.issueKey}{card.wave != null && ' · Wave ' + card.wave}</span>
                  <Status issue={card} />
                </div>
                <h3 className="text-xl font-semibold leading-snug tracking-tight">{card.title}</h3>
                {card.brief && <p className="leading-relaxed text-collab-400">{card.brief}</p>}
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <a className="rounded-lg bg-teal-300 px-3 py-2 text-[13px] font-semibold text-collab-950 hover:bg-teal-200" href={issueUrl(card)}>Open in Collab ↗</a>
                  {!card.pulls.length && <span className="text-xs text-collab-400">Pull requests unverified</span>}
                  {card.pulls.map(pr => <div key={pr.number} className="flex flex-wrap items-center gap-2">
                    <a className={action} href={pr.url}>PR #{pr.number} · {pr.state.charAt(0) + pr.state.slice(1).toLowerCase()} ↗</a>
                    <a className="text-xs text-collab-400 hover:underline" href={pr.url + '/checks'}>
                      {!pr.checks ? 'No checks recorded'
                        : pr.unverified === pr.checks ? pr.checks + (pr.checks === 1 ? ' check unverified' : ' checks unverified')
                          : pr.passed + ' of ' + pr.checks + ' checks passed' + (pr.unverified ? ' · ' + pr.unverified + ' unverified' : '')} ↗</a>
                  </div>)}
                </div>
              </div>
              <Dependencies card={card} choose={choose} local={local} issueUrl={issueUrl} />
              <div className={cn('border-t px-4 py-3', line)}>
                <button type="button" className={cn(link, 'text-[13px]')} onClick={() => selectedRow.current?.focus()}>Back to work list</button>
              </div>
            </> : <p className="p-4 text-collab-400">Choose a matching card to see its details.</p>}
          </section>
        </div>
      </>}
    </div>
  );
}

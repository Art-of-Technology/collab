"use client";

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useToast } from '@/hooks/use-toast';

interface Runner {
  id: string; name: string; admittedAt: string | null; lastSeenAt: string | null; seats: number;
  trial?: { seatId?: string; usedAt: string | null };
}
interface TrialSeat { id: string; name: string; role: string; customRole: string | null; project: { id: string; name: string } | null }
const seatLabel = (seat: TrialSeat) => [seat.project?.name ?? 'Whole workspace', seat.name, seat.customRole ?? seat.role].join(' · ');
const sameSeat = (a: TrialSeat, b: TrialSeat) => a.id === b.id && a.name === b.name && a.role === b.role &&
  a.customRole === b.customRole && a.project?.id === b.project?.id && a.project?.name === b.project?.name;
const hasText = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
interface RunnerList {
  runners: (Runner & { ownerId: string; ownerName: string | null })[];
  company: (Runner & { state: string | null })[] | null;
  mayManageCompany: boolean;
  trialSeats?: TrialSeat[];
}
// The runner may use its one start between admission and the first refresh.
function trialAccess(runner: Runner, list: RunnerList) {
  if (!runner.trial) return;
  const { usedAt } = runner.trial;
  const seatId = list.mayManageCompany && hasText(runner.trial.seatId) ? runner.trial.seatId : undefined;
  const seat = seatId ? list.trialSeats?.find(row => row.id === seatId) : undefined;
  const label = seat ? seatLabel(seat) : seatId ?? 'One-seat trial';
  const available = usedAt === null && runner.seats === 1 && (list.mayManageCompany === false || !!seat);
  const time = runner.seats === 0 && typeof usedAt === 'string' ? new Date(usedAt) : null;
  const iso = time?.toJSON();
  return { seat, label, available, usedAt: iso && (usedAt === iso || usedAt === iso.replace('.000Z', 'Z')) ? time : null };
}
interface Props {
  workspaceId: string;
  me: string;
  /** The people a runner can be connected for: filled only for the workspace's owner. */
  people: { id: string; name: string }[];
}

/** The Runners tab of the Agents page: connect the runner that shows a code, see the connected ones, remove one. */
export function AgentRunnersView(props: Props) {
  return <Runners key={`${props.workspaceId}-${props.me}`} {...props} />;
}

function Runners({ workspaceId, me, people }: Props) {
  const { toast } = useToast();
  const url = `/api/workspaces/${workspaceId}/agent-runners`;
  const [list, setList] = useState<RunnerList | null>(null);
  const runners = list?.runners ?? null;
  const [companyCode, setCompanyCode] = useState('');
  const [scope, setScope] = useState<'trial' | 'all' | null>(null);
  const [selected, setSelected] = useState<TrialSeat | null>(null);
  const choices = list?.mayManageCompany ? list.trialSeats ?? [] : [];
  const ready = list?.mayManageCompany && list.company !== null && (scope === 'all' || selected) && companyCode.replace(/[^a-z0-9]/gi, '').length >= 8;
  const [code, setCode] = useState('');
  const [ownerId, setOwnerId] = useState(me);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<Runner | null>(null);
  const [renewing, setRenewing] = useState<Runner | null>(null);
  const failed = (description: string) => toast({ title: 'Error', description, variant: 'destructive' });

  const latestLoad = useRef<symbol | null>(null);
  const load = useCallback(async () => {
    const request = Symbol();
    latestLoad.current = request;
    const next: RunnerList | null = await fetch(url).then(r => r.ok ? r.json() : null).catch(() => null);
    if (request !== latestLoad.current) return;
    if (!next || !Array.isArray(next.runners) || (next.mayManageCompany && !Array.isArray(next.company))) {
      setSelected(null);
      setList(current => current && { ...current, company: null, trialSeats: undefined });
      failed('The runners could not be loaded. Refresh the page before trying again.');
      return;
    }
    setList(next);
    setSelected(previous => previous && next.mayManageCompany && next.trialSeats?.some(seat => sameSeat(seat, previous)) ? previous : null);
    return next;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url]);
  useEffect(() => {
    void load();
    return () => { latestLoad.current = null; };
  }, [load]);

  const call = async (request: Promise<Response>, fallback: string, connection?: 'company' | 'personal') => {
    const connectingCompany = connection === 'company';
    setBusy(true);
    try {
      const response = await request;
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (connectingCompany && response.status === 422) setSelected(null);
        if (connectingCompany && (response.status === 422 || response.status >= 500)) await load();
        failed(body?.error ?? fallback);
        return null;
      }
      const refreshed = await load();
      if (connection && (!hasText(body?.runner?.id) || !hasText(body.runner.name) ||
        !Array.isArray(body.replaced) || !body.replaced.every(hasText))) {
        failed(fallback);
        return null;
      }
      return body ? { body, refreshed } : null;
    } catch {
      if (connectingCompany) await load();
      failed(fallback);
      return null;
    } finally {
      setBusy(false);
    }
  };

  const connect = async (event: React.FormEvent, company = false) => {
    event.preventDefault();
    if (busy || (company && !ready)) return;
    const trial = company ? selected : null;
    const request = company
      ? { code: companyCode, kind: 'company', ...(trial && { trial: { seatId: trial.id } }) }
      : { code, ...(ownerId !== me && { ownerId }) };
    const unconfirmed = 'Connection unconfirmed. Check the runner list before trying again.';
    const result = await call(fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request) }), unconfirmed, company ? 'company' : 'personal');
    if (!result) return;
    const { body, refreshed } = result;
    const admitted = body.runner;
    const runner = company
      ? refreshed?.mayManageCompany && refreshed.company?.find(row => row.id === admitted.id)
      : refreshed?.runners.find(row => row.id === admitted.id && row.ownerId === ownerId);
    if (trial && (admitted.trial?.seatId !== trial.id || (runner && runner.trial?.seatId !== trial.id))) {
      failed('The runner did not confirm the selected trial seat. Remove the connection before using it.');
      return;
    }
    if (admitted.kind !== (company ? 'company' : 'person') || admitted.ownerId !== (company ? null : ownerId) ||
      (company && body.replaced.length !== 0) ||
      (trial ? admitted.trial.usedAt !== null : admitted.trial !== undefined) ||
      !runner || runner.name !== admitted.name || !Number.isInteger(runner.seats) || runner.seats < 0 ||
      (!trial && runner.trial !== undefined)) {
      failed(unconfirmed);
      return;
    }
    if (trial) {
      const access = refreshed && trialAccess(runner, refreshed);
      if (!access?.seat || (!access.available && !access.usedAt)) {
        failed('Trial unconfirmed. Verify the runner and its seat before using it.');
        return;
      }
      const { seat, label, usedAt } = access;
      if (!sameSeat(seat, trial)) {
        toast({ title: 'Seat details changed', description: `Verify ${label} before using this runner.`, variant: 'destructive' });
      } else {
        toast({ title: `${runner.name} is connected`, description: usedAt
          ? `Trial already used for ${label}.` : `One run for ${label}.` });
      }
    } else {
      toast({ title: `${runner.name} is connected`, description: body.replaced.length
        ? `It replaces ${body.replaced.join(', ')}, whose tokens were revoked.` : 'It fetches its seats the next time it asks.' });
    }
    if (company) {
      setCompanyCode('');
      setSelected(null);
      setScope(null);
    } else setCode('');
  };

  const remove = async () => {
    if (!removing) return;
    const result = await call(fetch(`${url}/${removing.id}`, { method: 'DELETE' }), 'The runner could not be removed.');
    const body = result?.body;
    setRemoving(null);
    if (body) toast({ title: `${removing.name} is removed`, description: `${body.revokedTokens === 1 ? '1 token it fetched was' : `${body.revokedTokens} tokens it fetched were`} revoked.` });
  };

  const renew = async () => {
    if (!renewing) return;
    const result = await call(fetch(`${url}/${renewing.id}/renew`, { method: 'POST', headers: { 'Content-Type': 'application/json' } }), 'The tokens could not be renewed.');
    const body = result?.body;
    setRenewing(null);
    if (body) toast({ title: `${renewing.name} renews its tokens`, description: renewing.trial
      ? 'The previous tokens were revoked. Renewal does not reset the trial.'
      : `${body.revokedTokens === 1 ? '1 token it fetched was' : `${body.revokedTokens} tokens it fetched were`} revoked. It fetches new ones the next time it asks.` });
  };

  const opener = useRef<HTMLButtonElement | null>(null);
  const restoreFocus = (event: Event) => {
    if (opener.current?.isConnected && !opener.current.disabled) {
      event.preventDefault();
      opener.current.focus();
    }
  };
  const actions = (runner: Runner) => <div className="flex flex-wrap justify-end gap-2">
    <Button variant="outline" size="sm" className="text-foreground" disabled={busy} onClick={event => { opener.current = event.currentTarget; setRenewing(runner); }}>Renew tokens</Button>
    <Button variant="outline" size="sm" className="text-foreground" disabled={busy} onClick={event => { opener.current = event.currentTarget; setRemoving(runner); }}>Remove</Button>
  </div>;

  return <>
    <div className="flex flex-wrap items-start justify-between gap-4">
      <p className="max-w-2xl text-sm text-muted-foreground">
        A runner works seats on one machine. A personal runner fetches tokens for one person&apos;s seats. A company runner can work seats across the workspace.
      </p>
      <Button asChild variant="outline"><Link href="/docs/agents/runner-contract#a-runner-fetches-its-seats">How a runner pairs</Link></Button>
    </div>

    <form onSubmit={connect} className="space-y-3 rounded-lg border p-4">
      <h2 className="font-medium">Connect a personal runner</h2>
      <ol className="list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
        <li>Start the pairing on the runner&apos;s machine. It shows a code such as <code>K7QF-M2XD</code>.</li>
        <li>Type the code here within 15 minutes. Only type a code your own runner shows you.</li>
      </ol>
      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor="runner-code">Code</Label>
          <Input id="runner-code" value={code} maxLength={32} placeholder="K7QF-M2XD" autoComplete="off" className="w-40 font-mono uppercase" onChange={event => setCode(event.target.value)} />
        </div>
        {people.length > 0 && <div className="space-y-1">
          <Label htmlFor="runner-owner">Whose runner</Label>
          <Select value={ownerId} onValueChange={setOwnerId}>
            <SelectTrigger id="runner-owner" className="w-56"><SelectValue /></SelectTrigger>
            <SelectContent>{people.map(person => <SelectItem key={person.id} value={person.id}>{person.id === me ? `${person.name} (me)` : person.name}</SelectItem>)}</SelectContent>
          </Select>
        </div>}
        <Button type="submit" disabled={busy || code.replace(/[^a-z0-9]/gi, '').length < 8}>Connect</Button>
      </div>
      <p className="text-xs text-muted-foreground">A person has one runner per workspace. Connecting another removes the one before and revokes the tokens it fetched.</p>
    </form>

    {runners === null ? <p className="text-sm text-muted-foreground">Loading...</p> : runners.length === 0
      ? <p className="rounded-lg border p-6 text-sm text-muted-foreground">No personal runner is connected yet.</p>
      : <div className="overflow-x-auto rounded-lg border">
        <table className="w-full text-left text-sm">
          <thead><tr className="border-b"><th className="p-3">Runner</th><th className="p-3">Runs under</th><th className="p-3">Seats</th><th className="p-3">Connected</th><th className="p-3">Last asked</th><th className="p-3"><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>{runners.map(runner => <tr key={runner.id} className="border-b last:border-0">
            <th scope="row" className="p-3 font-medium">{runner.name}</th>
            <td className="p-3">{runner.ownerName ?? 'Unknown'}{runner.ownerId === me && ' (me)'}</td>
            <td className="p-3">{runner.seats}</td>
            <td className="p-3">{runner.admittedAt ? new Date(runner.admittedAt).toLocaleDateString() : ''}</td>
            <td className="p-3">{runner.lastSeenAt ? new Date(runner.lastSeenAt).toLocaleString() : <span className="text-muted-foreground">Never</span>}</td>
            <td className="p-3">{actions(runner)}</td>
          </tr>)}</tbody>
        </table>
      </div>}

    <section className="space-y-3">
      <h2 className="font-medium">Company runners</h2>
      {list?.mayManageCompany && <form onSubmit={event => connect(event, true)} className="space-y-3 rounded-lg border p-4">
        <fieldset className="min-w-0 space-y-2" disabled={busy}>
          <legend className="text-sm font-medium">Which seats can this runner use?</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="flex cursor-pointer items-start gap-3 rounded-md border p-3 text-sm has-[:checked]:border-blue-600 dark:has-[:checked]:border-blue-400 has-[:checked]:bg-muted/40">
              <input id="company-trial" type="radio" name="company-scope" checked={scope === 'trial'} onChange={() => setScope('trial')}
                className="mt-1 h-4 w-4 shrink-0 accent-blue-700 focus-visible:ring-2 focus-visible:ring-blue-600 dark:accent-blue-400" />
              <span><span className="block font-medium">One-seat trial</span>
                <span className="text-muted-foreground dark:text-collab-400">One run for the seat you choose. The first start uses the trial, even if the run stops early.</span></span>
            </label>
            <label className="flex cursor-pointer items-start gap-3 rounded-md border p-3 text-sm has-[:checked]:border-blue-600 dark:has-[:checked]:border-blue-400 has-[:checked]:bg-muted/40">
              <input id="company-all" type="radio" name="company-scope" checked={scope === 'all'} onChange={() => { setScope('all'); setSelected(null); }}
                className="mt-1 h-4 w-4 shrink-0 accent-blue-700 focus-visible:ring-2 focus-visible:ring-blue-600 dark:accent-blue-400" />
              <span><span className="block font-medium">All eligible seats</span>
                <span className="text-muted-foreground dark:text-collab-400">The runner can work every eligible seat across this workspace, including seats added later.</span></span>
            </label>
          </div>
          {scope === 'trial' && <div className="min-w-0 space-y-2 pt-2">
            <Label htmlFor="company-trial-seat">Trial seat</Label>
            <select id="company-trial-seat" required value={selected?.id ?? ''} onChange={event => setSelected(choices.find(seat => seat.id === event.target.value) ?? null)}
              className="block h-10 w-full min-w-0 max-w-full rounded-md border border-input bg-background px-3 text-sm focus-visible:ring-2 focus-visible:ring-blue-600"
              disabled={!choices.length}>
              <option value="">Choose one seat</option>
              {choices.map(seat => <option key={seat.id} value={seat.id}>{seatLabel(seat)} · {seat.id}</option>)}
            </select>
            <p role="status" className="break-words text-sm text-muted-foreground dark:text-collab-400">
              {selected ? <><strong className="font-medium text-foreground">{seatLabel(selected)}</strong>
                <span className="block break-all font-mono text-xs">{selected.id}</span></>
                : !list.trialSeats ? 'Refresh the page to check eligible seats.'
                  : !choices.length ? 'No eligible seats. Check that a runner-managed seat has an active owner and an active project.'
                    : 'Check the project, seat and role before connecting.'}
            </p>
          </div>}
        </fieldset>
        <p className="text-sm text-muted-foreground dark:text-collab-400">Enter a code only from a trusted company machine. Other runners stay connected.</p>
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1">
            <Label htmlFor="company-runner-code">Company runner code</Label>
            <Input id="company-runner-code" disabled={busy} value={companyCode} maxLength={32} placeholder="K7QF-M2XD" autoComplete="off" className="w-40 font-mono uppercase" onChange={event => setCompanyCode(event.target.value)} />
          </div>
          <Button type="submit" variant="primary" className="bg-blue-700 hover:bg-blue-800" disabled={busy || !ready}>Connect</Button>
        </div>
      </form>}
      {list && (list.company === null
        ? <p role="status" className="rounded-lg border p-4 text-sm">Company runners could not be verified. Refresh the page before connecting again.</p>
        : !list.company?.length
        ? <p className="rounded-lg border p-6 text-sm text-muted-foreground dark:text-collab-400">No company runner is connected yet.</p>
        : <div className="overflow-x-auto rounded-lg border">
          <table className="block w-full text-left text-sm lg:table">
            <thead className="sr-only lg:not-sr-only lg:table-header-group"><tr className="border-b">
              <th className="p-3">Runner</th><th className="p-3">Access</th><th className="p-3">Last seen</th><th className="p-3">State</th>
              {list.mayManageCompany && <th className="p-3"><span className="sr-only">Actions</span></th>}
            </tr></thead>
            <tbody className="block lg:table-row-group">{list.company.map(runner => {
              const access = trialAccess(runner, list);
              return <tr key={runner.id} className="grid grid-cols-2 gap-3 border-b p-3 last:border-0 lg:table-row">
                <th scope="row" className="col-span-2 min-w-0 font-medium [overflow-wrap:anywhere] lg:max-w-56 lg:p-3">{runner.name}
                  {access && <span className="block text-xs font-normal text-muted-foreground dark:text-collab-400">{access.label}</span>}
                </th>
                <td className="col-span-2 lg:p-3">{access
                  ? access.usedAt ? <><span className="block font-medium">Trial used</span>
                    <span className="text-xs text-muted-foreground dark:text-collab-400">{access.usedAt.toLocaleString()}</span></>
                    : access.available ? '1 run available' : 'Seat unavailable'
                  : <>{runner.seats} {runner.seats === 1 ? 'seat' : 'seats'}</>}</td>
                <td className="lg:p-3"><span aria-hidden className="block text-xs text-muted-foreground dark:text-collab-400 lg:hidden">Last seen</span>
                  {runner.lastSeenAt ? new Date(runner.lastSeenAt).toLocaleString() : 'Never'}</td>
                <td className="lg:p-3"><span aria-hidden className="block text-xs text-muted-foreground dark:text-collab-400 lg:hidden">State</span>
                  {runner.state ?? 'Unknown'}</td>
                {list.mayManageCompany && <td className="col-span-2 lg:p-3">{actions(runner)}</td>}
              </tr>;
            })}</tbody>
          </table>
        </div>)}
    </section>

    <AlertDialog open={!!renewing} onOpenChange={open => !open && setRenewing(null)}>
      <AlertDialogContent onCloseAutoFocus={restoreFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>Renew the tokens of {renewing?.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            Every token it fetched is revoked at once. {renewing?.trial
              ? 'Renewal does not reset the trial or change its seat.'
              : 'It fetches a new token for each of its seats the next time it asks, about a minute later.'} Other runners keep their tokens.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={renew}>Renew tokens</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>

    <AlertDialog open={!!removing} onOpenChange={open => !open && setRemoving(null)}>
      <AlertDialogContent onCloseAutoFocus={restoreFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove {removing?.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            Its credential stops working and every token it fetched is revoked at once. Other runners keep their tokens.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={remove}>Remove runner</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </>;
}

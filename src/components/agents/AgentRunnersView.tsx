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
interface RunnerList {
  runners: (Runner & { ownerId: string; ownerName: string | null })[];
  company: (Runner & { state: string | null })[] | null;
  mayManageCompany: boolean;
  trialSeats?: TrialSeat[];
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

  const latestLoad = useRef(0);
  const load = useCallback(async () => {
    const request = ++latestLoad.current;
    const next: RunnerList | null = await fetch(url).then(r => r.ok ? r.json() : null).catch(() => null);
    if (request !== latestLoad.current) return;
    if (!next || !Array.isArray(next.runners) || (next.mayManageCompany && !Array.isArray(next.company))) {
      setSelected(null);
      setList(current => current && { ...current, company: null, trialSeats: undefined });
      failed('The runners could not be loaded. Refresh the page before trying again.');
      return;
    }
    setList(next);
    setSelected(previous => previous && next.mayManageCompany && next.trialSeats?.some(seat =>
      seat.id === previous.id && seat.name === previous.name && seat.role === previous.role && seat.customRole === previous.customRole &&
      seat.project?.id === previous.project?.id && seat.project?.name === previous.project?.name) ? previous : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url]);
  useEffect(() => {
    void load();
    return () => { latestLoad.current += 1; };
  }, [load]);

  const call = async (request: Promise<Response>, fallback: string, connectingCompany = false) => {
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
      await load();
      if (connectingCompany && !body?.runner?.id) { failed(fallback); return null; }
      return body;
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
    const request = company
      ? { code: companyCode, kind: 'company', ...(selected && { trial: { seatId: selected.id } }) }
      : { code, ...(ownerId !== me && { ownerId }) };
    const body = await call(fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request) }), 'Connection unconfirmed. Check the runner list before trying again.', company);
    if (!body) return;
    if (company && selected && body.runner.trial?.seatId !== selected.id) {
      failed('The runner did not confirm the selected trial seat. Remove the connection before using it.');
      return;
    }
    if (company) {
      setCompanyCode('');
      setSelected(null);
      setScope(null);
    } else setCode('');
    if (company && selected) {
      toast({ title: `${body.runner.name} is connected`, description: `One run for ${seatLabel(selected)}.` });
      return;
    }
    toast({ title: `${body.runner.name} is connected`, description: body.replaced.length
      ? `It replaces ${body.replaced.join(', ')}, whose tokens were revoked.` : 'It fetches its seats the next time it asks.' });
  };

  const remove = async () => {
    if (!removing) return;
    const body = await call(fetch(`${url}/${removing.id}`, { method: 'DELETE' }), 'The runner could not be removed.');
    setRemoving(null);
    if (body) toast({ title: `${removing.name} is removed`, description: `${body.revokedTokens === 1 ? '1 token it fetched was' : `${body.revokedTokens} tokens it fetched were`} revoked.` });
  };

  const renew = async () => {
    if (!renewing) return;
    const body = await call(fetch(`${url}/${renewing.id}/renew`, { method: 'POST', headers: { 'Content-Type': 'application/json' } }), 'The tokens could not be renewed.');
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
              const bound = runner.trial && choices.find(seat => seat.id === runner.trial?.seatId);
              return <tr key={runner.id} className="grid grid-cols-2 gap-3 border-b p-3 last:border-0 lg:table-row">
                <th scope="row" className="col-span-2 min-w-0 font-medium [overflow-wrap:anywhere] lg:max-w-56 lg:p-3">{runner.name}
                  {runner.trial && <span className="block text-xs font-normal text-muted-foreground dark:text-collab-400">
                    {bound ? seatLabel(bound) : list.mayManageCompany && runner.trial.seatId ? runner.trial.seatId : 'One-seat trial'}
                  </span>}
                </th>
                <td className="col-span-2 lg:p-3">{runner.trial
                  ? runner.trial.usedAt ? <><span className="block font-medium">Trial used</span>
                    <span className="text-xs text-muted-foreground dark:text-collab-400">{new Date(runner.trial.usedAt).toLocaleString()}</span></>
                    : runner.seats === 1 ? '1 run available' : 'Seat unavailable'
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

import Link from 'next/link';
import { AgentsTabs } from '@/components/agents/AgentsTabs';
import type { TodayView } from '@/lib/agents-today';

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const COLUMNS = [['done', 'Done'], ['in_review', 'In review'], ['blocked', 'Blocked'], ['lost', 'Lost'], ['open', 'Still open'], ['stopped', 'Stopped']] as const;
/** A seat's scope when it has no project (CLB-613). */
const WHOLE_WORKSPACE = 'Whole workspace';

/**
 * The Today tab of the Agents page: what the seats did today (UTC), the questions that wait for an answer, and the
 * routines switched off with a reason. Each row leads to its issue; nothing is answered or cleared from here.
 */
export function AgentsTodayView({ view, handoffs }: { view: TodayView; handoffs: boolean }) {
  const { workspace, day, costShown, seats, questions, routines } = view;
  const base = `/${encodeURIComponent(workspace.slug || workspace.id)}`;
  const cell = 'px-3 py-2 text-right tabular-nums';
  return <main className="w-full space-y-6 p-6">
    <AgentsTabs base={base} current="today" handoffs={handoffs} />
    <p className="max-w-2xl text-sm text-muted-foreground">What the seats did on {day} (UTC), in the projects you can read. Opening this page changes nothing.</p>
    {!seats.length && !questions.length && !routines.length ? <p className="text-sm">Nothing happened today.</p> : <>
      <section aria-label="Runs today" className="space-y-2">
        <h2 className="font-medium">Runs started today</h2>
        {!seats.length ? <p className="text-sm text-muted-foreground">No run started today.</p> : <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-sm">
            <thead className="text-muted-foreground"><tr>
              <th className="px-3 py-2 text-left font-normal">Seat</th><th className="px-3 py-2 text-left font-normal">Project</th>
              <th className={`${cell} font-normal`}>Runs</th>
              {COLUMNS.map(([key, label]) => <th key={key} className={`${cell} font-normal`}>{label}</th>)}
              {costShown && <th className={`${cell} font-normal`}>Cost</th>}
            </tr></thead>
            <tbody>{seats.map(seat => <tr key={seat.id} className="border-t">
              <td className="px-3 py-2"><Link className="text-primary underline-offset-4 hover:underline" href={`${base}/agents/seats/${encodeURIComponent(seat.id)}`}>{seat.name}</Link></td>
              <td className="px-3 py-2">{seat.project ?? WHOLE_WORKSPACE}</td>
              <td className={cell}>{seat.runs}</td>
              {COLUMNS.map(([key]) => <td key={key} className={`${cell} ${key === 'lost' && seat.outcomes.lost ? 'font-medium text-red-600' : ''}`}>{seat.outcomes[key]}</td>)}
              {costShown && <td className={cell}>{seat.costUSD != null ? usd.format(seat.costUSD) : <span className="text-muted-foreground">not reported</span>}</td>}
            </tr>)}</tbody>
          </table>
        </div>}
      </section>
      <section aria-label="Open questions" className="space-y-2">
        <h2 className="font-medium">Questions waiting for an answer</h2>
        {!questions.length ? <p className="text-sm text-muted-foreground">No run waits for an answer.</p> : <ul className="divide-y rounded-lg border text-sm">
          {questions.map(row => <li key={row.runId} className="space-y-1 px-3 py-2">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <Link className="text-primary underline-offset-4 hover:underline" href={`${base}/issues/${encodeURIComponent(row.issueKey || row.issueId)}`}>{row.issueKey && `${row.issueKey} `}{row.title}</Link>
              <span className="text-xs text-muted-foreground">{row.seat}</span>
            </div>
            {row.question && <p className="whitespace-pre-wrap text-muted-foreground">{row.question}</p>}
          </li>)}
        </ul>}
      </section>
      <section aria-label="Paused routines" className="space-y-2">
        <h2 className="font-medium">Routines switched off</h2>
        {!routines.length ? <p className="text-sm text-muted-foreground">No routine is switched off with a reason.</p> : <ul className="divide-y rounded-lg border text-sm">
          {routines.map(routine => <li key={routine.id} className="space-y-1 px-3 py-2">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="font-medium">{routine.title}</span>
              <span className="text-xs text-muted-foreground">{[routine.seat, routine.project].filter(Boolean).join(' · ')}</span>
            </div>
            <p className="text-muted-foreground">{routine.reason}</p>
          </li>)}
        </ul>}
      </section>
    </>}
  </main>;
}

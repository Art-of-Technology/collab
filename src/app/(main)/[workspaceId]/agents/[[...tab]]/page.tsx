import { notFound, redirect } from 'next/navigation';
import { getServerSession } from '@/lib/request-session';
import { authOptions } from '@/lib/auth';
import { readRunnersTab, readSeats, usesHandoffs } from '@/lib/agents-page';
import { readAgentFloor } from '@/lib/agent-floor';
import { readToday } from '@/lib/agents-today';
import { AgentSeatsView } from '@/components/agents/AgentSeatsView';
import { AgentRunnersView } from '@/components/agents/AgentRunnersView';
import { AgentsTodayView } from '@/components/agents/AgentsTodayView';
import { SeatRuleSwitch } from '@/components/agents/SeatRuleSwitch';
import { AgentRoutinesView } from '@/components/agents/AgentRoutinesView';
import { readRoutines } from './read-routines';
import { AgentsTabs } from '@/components/agents/AgentsTabs';
import { OrganisationFloor } from '@/components/agents/floor/OrganisationFloor';

export const dynamic = 'force-dynamic';

// The Agents page: /agents is the Seats tab, /agents/inbox, /agents/today, /agents/routines, /agents/floor and /agents/runners the others. The old handoff inbox stays at /agent-inbox.
export default async function AgentsPage({ params }: { params: Promise<{ workspaceId: string; tab?: string[] }> }) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) redirect('/login');
  // No segment is the Seats tab; "seats" is not a second address for it.
  const { workspaceId, tab: [segment, ...rest] = [] } = await params;
  const tab = segment ?? 'seats';
  if (rest.length || segment === 'seats') notFound();
  if (tab === 'floor') {
    const snapshot = await readAgentFloor(session.user.id, workspaceId);
    if (!snapshot) notFound();
    const base = `/${encodeURIComponent(snapshot.workspace.slug || snapshot.workspace.id)}`;
    return <>
      <AgentsTabs base={base} current="floor" handoffs={await usesHandoffs(snapshot.workspace.id)} className="w-full px-4 pt-4 md:px-6 md:pt-6" />
      <OrganisationFloor initial={snapshot} />
    </>;
  }
  if (tab === 'runners') {
    const view = await readRunnersTab(session.user.id, workspaceId);
    if (!view) notFound();
    return <main className="w-full space-y-6 p-6">
      <AgentsTabs base={`/${encodeURIComponent(view.workspace.slug || view.workspace.id)}`} current="runners" handoffs={await usesHandoffs(view.workspace.id)} />
      <SeatRuleSwitch workspaceId={view.workspace.id} />
      <AgentRunnersView workspaceId={view.workspace.id} me={session.user.id} people={view.people} />
    </main>;
  }
  if (tab === 'today') {
    const view = await readToday(session.user.id, workspaceId);
    if (!view) notFound();
    return <AgentsTodayView view={view} handoffs={await usesHandoffs(view.workspace.id)} />;
  }
  if (tab === 'routines') {
    const view = await readRoutines(session.user.id, workspaceId);
    if (!view) notFound();
    return <main className="w-full space-y-6 p-6">
      <AgentsTabs base={`/${encodeURIComponent(view.workspace.slug || view.workspace.id)}`} current="routines" handoffs={await usesHandoffs(view.workspace.id)} />
      <AgentRoutinesView view={view} />
    </main>;
  }
  if (tab !== 'seats' && tab !== 'inbox') notFound();
  const view = await readSeats(session.user.id, workspaceId);
  if (!view) notFound();
  return <AgentSeatsView {...view} tab={tab} handoffs={await usesHandoffs(view.workspace.id)} />;
}

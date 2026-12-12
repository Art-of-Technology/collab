import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { postWorkspaceAccessWhere } from '@/lib/post-access';
import { issueAccessWhere, issueReadAccessWhere } from '@/lib/issue-finder';
import { listRoutines } from '@/lib/agent-routines';
import { getWorkspaceAuthority, may } from '@/lib/workspace-authority';

/** How a run started today ended, or where it stands now. A run ended without an outcome was stopped, or was lost and cleared. */
export type TodayOutcome = 'done' | 'in_review' | 'blocked' | 'lost' | 'open' | 'stopped';
const OUTCOMES = ['done', 'in_review', 'blocked'];

type Question = { id?: unknown; text?: unknown; answer?: unknown };

/**
 * The Today tab of the Agents page: per seat, the runs started today (UTC) and how each ended; the runs that wait for
 * an answer now, each with its issue; and the routines switched off with a reason. Only seats of the projects the person
 * can read, and only runs on issues the person can read, are shown or counted. Null when the workspace is not the
 * person's. It changes nothing.
 *
 * The day's cost per seat is in the reply only for whom Project Burn shows spend (`spend.view`, CLB-826): for anyone
 * else the runs' usage is not even read. A question's text is its seat owner's to read, as on the issue's page.
 */
export async function readToday(userId: string, workspaceIdOrSlug: string, now = new Date()) {
  const workspace = await prisma.workspace.findFirst({ where: postWorkspaceAccessWhere(userId, workspaceIdOrSlug), select: { id: true, slug: true } });
  if (!workspace) return null;
  const costShown = may(await getWorkspaceAuthority(userId, workspace.id), 'spend.view');
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  // A seat of the whole workspace (no project, CLB-613) is everyone's to see who may see the workspace.
  const seat = { workspaceId: workspace.id, OR: [{ projectId: null }, { project: { workspaceId: workspace.id, ...issueAccessWhere(userId) } }] } satisfies Prisma.AgentSeatWhereInput;
  const where = { workspaceId: workspace.id, seat, issue: issueReadAccessWhere(userId) } satisfies Prisma.AgentRunWhereInput;
  const seatSelect = { select: { id: true, name: true, role: true, ownerId: true, project: { select: { name: true } }, customRole: { select: { name: true } } } } as const;
  const runs = await prisma.agentRun.findMany({
    where: { ...where, startedAt: { gte: start, lte: now } },
    select: { state: true, outcome: true, endedAt: true, leaseUntil: true, usage: costShown, seat: seatSelect },
  });
  const seats = new Map<string, { id: string; name: string; role: string; customRole: string | null; project: string | null; runs: number;
    outcomes: Record<TodayOutcome, number>; costUSD?: number | null }>();
  for (const run of runs) {
    if (!run.seat) continue;
    let row = seats.get(run.seat.id);
    if (!row) {
      row = { id: run.seat.id, name: run.seat.name, role: run.seat.role, customRole: run.seat.customRole?.name ?? null, project: run.seat.project?.name ?? null,
        runs: 0, outcomes: { done: 0, in_review: 0, blocked: 0, lost: 0, open: 0, stopped: 0 }, ...(costShown && { costUSD: null }) };
      seats.set(run.seat.id, row);
    }
    row.runs++;
    // A lapsed lease is a lost run whether or not a seat has read its inbox since and marked it.
    const outcome: TodayOutcome = run.state === 'lost' || (!run.endedAt && !!run.leaseUntil && run.leaseUntil < now) ? 'lost'
      : !run.endedAt ? 'open' : OUTCOMES.includes(run.outcome ?? '') ? run.outcome as TodayOutcome : 'stopped';
    row.outcomes[outcome]++;
    if (costShown) {
      const usage = run.usage;
      const amount = usage && typeof usage === 'object' && !Array.isArray(usage) ? usage.estimatedUSD : undefined;
      if (typeof amount === 'number' && Number.isFinite(amount) && amount > 0) row.costUSD = (row.costUSD ?? 0) + amount;
    }
  }
  // The questions open now, whenever their run started: a run that waits for an answer and whose lease still holds.
  const waiting = await prisma.agentRun.findMany({
    where: { ...where, state: 'waiting', endedAt: null, OR: [{ leaseUntil: null }, { leaseUntil: { gte: now } }] },
    select: { id: true, startedAt: true, ask: true, seat: seatSelect, issue: { select: { id: true, issueKey: true, title: true } } },
    orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
  });
  const questions = waiting.flatMap(run => {
    const asked = (Array.isArray(run.ask) ? run.ask : []).at(-1) as Question | undefined;
    if (!run.seat || !asked || asked.answer !== null) return [];
    return [{ runId: run.id, issueId: run.issue.id, issueKey: run.issue.issueKey, title: run.issue.title, seatId: run.seat.id, seat: run.seat.name,
      question: run.seat.ownerId === userId && typeof asked.text === 'string' ? asked.text : null, since: run.startedAt.toISOString() }];
  });
  // The routines switched off with a reason, through the routines' own read (CLB-960), for the projects the person can read.
  const projects = await prisma.project.findMany({ where: { workspaceId: workspace.id, ...issueAccessWhere(userId) }, select: { id: true, name: true } });
  const routines = (await listRoutines(prisma, projects.map(project => project.id))).filter(routine => !routine.enabled && routine.pausedReason);
  const names = new Map((routines.length ? await prisma.agentSeat.findMany({ where: { id: { in: routines.map(routine => routine.seatId) } }, select: { id: true, name: true } }) : [])
    .map(row => [row.id, row.name]));
  const projectNames = new Map(projects.map(project => [project.id, project.name]));
  return {
    workspace, day: start.toISOString().slice(0, 10), costShown,
    seats: [...seats.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    questions,
    routines: routines.map(routine => ({ id: routine.id, title: routine.title, seatId: routine.seatId, seat: names.get(routine.seatId) ?? null,
      project: projectNames.get(routine.projectId) ?? null, reason: routine.pausedReason! })),
  };
}

export type TodayView = NonNullable<Awaited<ReturnType<typeof readToday>>>;

import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { inboxOf, NOT_DONE } from '@/lib/agent-runs';
import { isStopIssueDone, lastAssigned } from '@/lib/agent-stop-boundary';
import { issueReadAccessWhere } from '@/lib/issue-finder';

const INTERVAL = 10 * 60_000;
const HOUR = 60 * 60_000;

/** Facts about the current assignment only. A request can also have a blocking link. */
export function waitsOn(issue: {
  running?: boolean;
  askedUser?: string;
  answered?: boolean;
  openRequest?: boolean;
  openBlocker?: boolean;
  leadBlocked?: boolean;
  heldChild?: boolean;
}) {
  if (issue.running) return { kind: 'running' } as const;
  if (issue.askedUser && !issue.answered) return { kind: 'person', userId: issue.askedUser } as const;
  if (issue.openRequest) return { kind: 'seat' } as const;
  if (issue.openBlocker || (issue.leadBlocked && issue.heldChild)) return { kind: 'issue' } as const;
  return { kind: 'nobody' } as const;
}

const status = { status: true, statusValue: true, projectStatus: { select: { category: true, isFinal: true } } } as const;
const linked = { select: { ...status, agentRequestRole: true, reporterId: true } } as const;
const project = { agentMode: 'seats', OR: [{ isArchived: false }, { isArchived: null }] };

async function sweepSeat(tx: Prisma.TransactionClient, workspaceId: string,
  seat: { userId: string; projectId: string | null; role: string }, now: Date) {
  const { userId, projectId } = seat;
  const cutoff = new Date(+now - HOUR);
  const scope = {
    workspaceId, assigneeId: userId, ...(projectId && { projectId }), project: { workspaceId, ...project },
    AND: [issueReadAccessWhere(userId), { OR: [{ lastProgressAt: null }, { lastProgressAt: { lte: cutoff } }] }], ...NOT_DONE,
    agentWakes: { none: { userId, reason: 'stalled', runId: null } },
  };
  const candidates = await tx.issue.findMany({ where: { ...scope, createdAt: { lte: cutoff },
    agentRuns: { none: { endedAt: null } } }, select: { id: true } });
  if (!candidates.length) return;

  // As at checkout, lock the seat before the issue. Busy work can wait for the next tick.
  const held = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "AgentSeat" WHERE "workspaceId" = ${workspaceId}
    AND "userId" = ${userId} AND "retiredAt" IS NULL AND "projectId" IS NOT DISTINCT FROM ${projectId}
    AND "role" = ${seat.role} FOR SHARE SKIP LOCKED`;
  if (!held.length) return;
  const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Issue" WHERE "workspaceId" = ${workspaceId}
    AND id = ANY(${candidates.map(row => row.id)}::text[]) ORDER BY id FOR UPDATE SKIP LOCKED`;
  if (!locked.length) return;
  const ids = locked.map(row => row.id);
  const issues = await tx.issue.findMany({
    where: { ...scope, id: { in: ids } },
    select: {
      ...status, id: true, projectId: true, assigneeId: true, createdAt: true, updatedAt: true, lastProgressAt: true,
      helpers: { where: { userId }, select: { userId: true, assignedAt: true, approvedAt: true } },
      comments: { orderBy: { createdAt: 'desc' }, take: 1, select: { createdAt: true } },
      agentRuns: { orderBy: { startedAt: 'desc' }, take: 1, select: { id: true, userId: true, outcome: true, endedAt: true } },
      agentWakes: { where: { userId, reason: 'stalled' }, orderBy: { createdAt: 'desc' }, take: 1,
        select: { createdAt: true, run: { select: { endedAt: true } } } },
      sourceRelations: { where: { targetIssue: { workspaceId } }, select: { relationType: true, targetIssue: linked } },
      targetRelations: { where: { sourceIssue: { workspaceId } }, select: { relationType: true, sourceIssue: linked } },
      children: { where: { workspaceId, assigneeId: { not: null }, ...NOT_DONE }, select: { ...status, projectId: true } },
    },
  });

  // Keep targeted replies, completions and lead offers with the normal inbox, including early answers.
  const inbox = await inboxOf(workspaceId, userId, seat, tx);
  const offered = new Map(inbox.items.map(item => [item.issueId, item.reason]));
  const finishes = await tx.issueActivity.findMany({ where: { workspaceId, itemType: 'ISSUE', itemId: { in: ids },
    action: 'AGENT_RUN_FINISHED', userId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], distinct: ['itemId'],
    select: { itemId: true, details: true } });
  const asked = new Map<string, string>();
  for (const finish of finishes) {
    try {
      const facts = JSON.parse(finish.details ?? 'null');
      if (typeof facts?.askedUser === 'string') asked.set(facts.runId, facts.askedUser);
    } catch { /* Historical entries without exit facts. */ }
  }
  // NOT IN alone would also exempt historical runs with a null reason.
  const starts = await tx.agentRun.groupBy({ by: ['issueId'], _count: true, where: { workspaceId, issueId: { in: ids },
    startedAt: { gt: new Date(+now - 24 * HOUR), lte: now },
    OR: [{ reason: null }, { reason: { notIn: ['assigned', 'reply', 'resume'] } }] } });
  const capped = new Set(starts.filter(row => row._count >= 3).map(row => row.issueId));

  const pending: string[] = [];
  for (const issue of issues) {
    if (isStopIssueDone(issue) || capped.has(issue.id)) continue;
    const assigned = lastAssigned(issue);
    const last = issue.agentRuns[0];
    const current = last?.userId === userId && last.endedAt && last.endedAt >= assigned ? last : undefined;
    if (current?.outcome === 'done') continue;
    const progress = Math.max(+assigned, +(issue.lastProgressAt ?? issue.updatedAt), +(last?.endedAt ?? 0), +(issue.comments[0]?.createdAt ?? 0));
    const wake = issue.agentWakes[0];
    // Checkout and finish stamp progress themselves. Only later activity starts a new quiet spell.
    if (progress > +cutoff || (wake && progress <= +(wake.run?.endedAt ?? wake.createdAt))) continue;

    const open = [
      ...issue.sourceRelations.map(row => ({ blocks: row.relationType === 'BLOCKED_BY', other: row.targetIssue })),
      ...issue.targetRelations.map(row => ({ blocks: row.relationType === 'BLOCKS', other: row.sourceIssue })),
    ].filter(({ other }) => !isStopIssueDone(other));
    const reason = offered.get(issue.id);
    const wait = waitsOn({
      running: last?.endedAt === null, askedUser: current && asked.get(current.id), answered: reason === 'reply',
      openRequest: open.some(({ blocks, other }) => other.agentRequestRole && (blocks || other.reporterId === userId)),
      openBlocker: open.some(row => row.blocks),
      leadBlocked: seat.role === 'lead' && current?.outcome === 'blocked',
      heldChild: issue.children.some(child => child.projectId === issue.projectId && !isStopIssueDone(child)),
    });
    if (wait.kind !== 'nobody' || (reason && reason !== 'assigned')) continue;
    pending.push(issue.id);
  }

  // The visibility extension rejects createMany for issue links. Insert from the already locked,
  // access-checked issues in one statement, enforcing the live parent and assignment again here.
  if (pending.length) await tx.$executeRaw`
    INSERT INTO "AgentWake" ("id", "workspaceId", "issueId", "userId", "reason", "createdAt")
    SELECT gen_random_uuid()::text, "workspaceId", "id", "assigneeId", 'stalled', ${now}
    FROM "Issue" WHERE "id" = ANY(${pending}::text[]) AND "deletedAt" IS NULL
      AND "workspaceId" = ${workspaceId} AND "assigneeId" = ${userId}
      AND (${projectId}::text IS NULL OR "projectId" = ${projectId})`;
}

export async function sweepHeartbeat(now = new Date()) {
  if (process.env.COLLAB_HEARTBEAT !== 'enabled') return;
  const interval = Math.floor(+now / INTERVAL);
  const workspaces = await prisma.project.findMany({ where: project, distinct: ['workspaceId'], select: { workspaceId: true } });
  const errors: unknown[] = [];
  let swept = false;
  for (const { workspaceId } of workspaces) {
    try {
      // The claim commits first, on its own: one sweep per interval and workspace. Each seat is then checked in its
      // own short transaction, so its row and its issues are held only while that seat is checked and a runner's
      // seat sync never waits for the rest of the workspace (CLB-1823). A seat whose check fails keeps no wakes and
      // is checked again at the next interval; the other seats keep theirs.
      const claim = await prisma.appAuditLog.createMany({ skipDuplicates: true, data: [{
        id: `heartbeat:${interval}:${workspaceId}`, workspaceId, action: 'agent.heartbeat', createdAt: now,
      }] });
      if (!claim.count) continue;
      swept = true;
      const seats = await prisma.agentSeat.findMany({ where: { workspaceId, retiredAt: null },
        select: { userId: true, projectId: true, role: true } });
      for (const seat of seats) {
        await prisma.$transaction(tx => sweepSeat(tx, workspaceId, seat, now)).catch(error => errors.push(error));
      }
    } catch (error) {
      errors.push(error);
    }
  }
  // Home uses waitsOn above. Load the mail path only when due, outside the wake transactions.
  if (swept && now.getUTCHours() >= 8 && process.env.RESEND_API_KEY?.trim()) {
    try {
      const { sendHeartbeatSummaries } = await import('@/lib/agent-heartbeat-summary');
      await sendHeartbeatSummaries(workspaces.map(row => row.workspaceId), now);
    } catch {
      errors.push(new Error('Needs you summary failed'));
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Heartbeat failed in one or more workspaces');
}

export function startHeartbeat() {
  if (process.env.COLLAB_HEARTBEAT !== 'enabled') return;
  const tick = () => void sweepHeartbeat().catch(error => console.error('Seat heartbeat failed', error));
  tick();
  return setInterval(tick, INTERVAL).unref();
}

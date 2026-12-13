import { NOT_DONE } from '@/lib/agent-runs';
import { isStopIssueDone, PERSON } from '@/lib/agent-stop-boundary';
import { loadNeedsYou } from '@/lib/dashboard/needs-you';
import { escapeHtml, sendEmail } from '@/lib/email';
import { issueReadAccessWhere } from '@/lib/issue-finder';
import { checkUserPermission, Permission } from '@/lib/permissions';
import { prisma } from '@/lib/prisma';
import { productOwnersOf } from '@/lib/product-owners';
import type { NeedsYouItem } from '@/types/workspace-dashboard';

const active = { OR: [{ isArchived: false }, { isArchived: null }] };
const off = { emailNotificationsEnabled: false };
const footer = 'You get this email once a day while you have issues waiting for you. To stop these emails, turn off email notifications in your Collab settings.';

// Discover candidates only. Neither a finish nor a product owner record grants issue access.
async function candidates(workspaceIds: string[]) {
  const people = new Map<string, Set<string>>();
  const named = new Map<string, string>();
  function include(userId: string, workspaceId: string) {
    const ids = people.get(userId) ?? new Set<string>();
    ids.add(workspaceId);
    people.set(userId, ids);
  }
  const issues = await prisma.issue.findMany({
    where: { workspaceId: { in: workspaceIds }, project: active, assigneeId: { not: null }, ...NOT_DONE },
    select: { id: true, workspaceId: true, projectId: true, assigneeId: true, assignee: { select: { agentSeat: { select: { id: true } } } } },
  });
  const seats = issues.filter(row => row.assignee?.agentSeat);
  const owners = await productOwnersOf(prisma, [...new Set(seats.map(row => row.projectId))]);
  for (const issue of issues) {
    if (!issue.assignee?.agentSeat && issue.assigneeId) include(issue.assigneeId, issue.workspaceId);
    for (const owner of owners.get(issue.projectId) ?? []) include(owner, issue.workspaceId);
  }
  const fallbackIds = seats.filter(row => !owners.get(row.projectId)?.length).map(row => row.id);
  if (!fallbackIds.length) return { people, named };
  const finishes = await prisma.issueActivity.findMany({
    where: { workspaceId: { in: workspaceIds }, itemType: 'ISSUE', itemId: { in: fallbackIds }, action: 'AGENT_RUN_FINISHED' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], distinct: ['itemId'],
    select: { workspaceId: true, details: true },
  });
  for (const finish of finishes) {
    try {
      const facts = JSON.parse(finish.details ?? 'null');
      if (typeof facts?.askedUser !== 'string' || typeof facts.runId !== 'string') continue;
      named.set(facts.runId, facts.askedUser);
      include(facts.askedUser, finish.workspaceId);
    } catch { /* Historical finishes without exit facts. */ }
  }
  return { people, named };
}

async function sendSummary(id: string, userId: string, workspaceIds: Set<string>, named: Map<string, string>, now: Date, address: string) {
  const rows = new Map<string, NeedsYouItem & { workspaceId: string }>();
  for (const workspaceId of workspaceIds) {
    const home = await loadNeedsYou({ actorId: userId, workspaceId, scope: 'mine', now });
    if (home.kind === 'unavailable') throw new Error('Needs you unavailable');
    if (home.kind === 'ready') for (const row of home.items) rows.set(row.issue.id, { ...row, workspaceId });
  }
  if (!rows.size) return;

  // Home also shows asks to seat owners and named people alongside project owners.
  // Mail routes seat work to project owners, falling back only to the person named on that run.
  const owners = await productOwnersOf(prisma, [...new Set(Array.from(rows.values(), row => row.issue.project.id))]);
  const allowed: string[] = [];
  for (const workspaceId of new Set(Array.from(rows.values(), row => row.workspaceId))) {
    const permission = await checkUserPermission(userId, workspaceId, Permission.VIEW_TASKS);
    if (permission.reason === 'Internal error') throw new Error('Needs you permission check unavailable');
    if (permission.hasPermission) allowed.push(workspaceId);
  }
  if (!allowed.length) return;
  const person = { id: userId, ...PERSON, notificationPreferences: { none: { workspaceId: null, ...off } } };
  const issues = await prisma.issue.findMany({
    where: { id: { in: [...rows.keys()] }, workspaceId: { in: allowed }, project: active, AND: [issueReadAccessWhere(userId)],
      workspace: { OR: [{ owner: person }, { members: { some: { status: true, user: person } } }],
        notificationPreferences: { none: { userId, ...off } } } },
    select: { id: true, issueKey: true, title: true, projectId: true, workspaceId: true, assigneeId: true,
      assignee: { select: { agentSeat: { select: { id: true, retiredAt: true, workspaceId: true, projectId: true } } } },
      agentRuns: { orderBy: [{ startedAt: 'desc' }, { id: 'desc' }], take: 1,
        select: { id: true, seatId: true, state: true, endedAt: true } },
      status: true, statusValue: true, projectStatus: { select: { category: true, isFinal: true } },
      workspace: { select: { slug: true, owner: { select: { id: true, email: true } },
        members: { where: { userId, status: true }, select: { user: { select: { email: true } } } } } } },
  });
  const visible = issues.filter(issue => {
    const row = rows.get(issue.id);
    if (!row || row.workspaceId !== issue.workspaceId || row.issue.project.id !== issue.projectId || isStopIssueDone(issue)) return false;
    if (row.kind === 'due' || row.kind === 'own_issue') return issue.assigneeId === userId;
    const seat = issue.assignee?.agentSeat;
    if (!seat || seat.retiredAt || seat.id !== row.seat?.id || seat.workspaceId !== issue.workspaceId
      || (seat.projectId && seat.projectId !== issue.projectId)) return false;
    const run = issue.agentRuns[0];
    if (!run || run.seatId !== seat.id) return false;
    // Home identifies stalled and capped rows by the run's end time instead of a run ID.
    if (row.kind === 'stalled' || row.kind === 'over_cap') {
      if (run.endedAt?.toISOString() !== row.since) return false;
    } else {
      if (run.id !== row.runId) return false;
      if (row.kind === 'failed' ? run.endedAt !== null : run.state !== 'finished') return false;
    }
    const recipients = owners.get(issue.projectId);
    if (recipients?.length) return recipients.includes(userId);
    return (row.kind === 'question' || row.kind === 'review') && row.runId && named.get(row.runId) === userId;
  });
  if (!visible.length) return;
  const { workspaceId, workspace } = visible[0];
  const to = workspace.owner.id === userId ? workspace.owner.email : workspace.members[0]?.user.email;
  if (!to) return;
  const links = visible.map(issue => {
    const key = issue.issueKey ?? issue.id;
    const url = new URL(`/${encodeURIComponent(issue.workspace.slug)}/issues/${encodeURIComponent(key)}`, address).href;
    return { label: `${key} — ${issue.title}`, url };
  });

  // One durable claim across workspaces. A timeout after handoff may mean the provider accepted it.
  const claim = await prisma.appAuditLog.createMany({ skipDuplicates: true, data: [{
    id, workspaceId, action: 'agent.heartbeat.summary', createdAt: now,
  }] });
  if (!claim.count) return;
  const subject = links.length === 1
    ? '1 issue in Collab is waiting for you'
    : `${links.length} issues in Collab are waiting for you`;
  const opening = `Open ${links.length === 1 ? 'the issue' : 'each issue'} below to answer, review or take action.`;
  const { success } = await sendEmail({ to, subject,
    text: [opening, ...links.map(link => `${link.label}\n${link.url}`), footer].join('\n\n'),
    html: `<p>${opening}</p><ul>${links.map(link => `<li><a href="${escapeHtml(link.url)}">${escapeHtml(link.label)}</a></li>`).join('')}</ul><p>${footer}</p>`,
  });
  if (!success) throw new Error('Summary delivery failed');
}

export async function sendHeartbeatSummaries(workspaceIds: string[], now: Date) {
  const address = process.env.NEXT_PUBLIC_APP_URL || process.env.NEXTAUTH_URL;
  if (!address || !workspaceIds.length) return;
  const { people, named } = await candidates(workspaceIds);
  if (!people.size) return;
  const prefix = `heartbeat-summary:${now.toISOString().slice(0, 10)}:`;
  const claims = await prisma.appAuditLog.findMany({
    where: { id: { in: Array.from(people.keys(), userId => prefix + userId) } }, select: { id: true },
  });
  for (const claim of claims) people.delete(claim.id.slice(prefix.length));
  if (!people.size) return;
  // Skip expensive Home reads on every tick for muted recipients. Recheck before sending above.
  const muted = await prisma.notificationPreferences.findMany({
    where: { ...off, userId: { in: [...people.keys()] }, OR: [{ workspaceId: null }, { workspaceId: { in: workspaceIds } }] },
    select: { userId: true, workspaceId: true },
  });
  for (const { userId, workspaceId } of muted) {
    if (workspaceId === null) people.delete(userId);
    else people.get(userId)?.delete(workspaceId);
  }
  for (const [userId, ids] of people) {
    try {
      await sendSummary(prefix + userId, userId, ids, named, now, address);
    } catch {
      console.error('Needs you summary was not confirmed');
    }
  }
}

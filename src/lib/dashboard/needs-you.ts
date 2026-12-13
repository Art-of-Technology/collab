import 'server-only';
import { createHash } from 'crypto';
import type { Prisma } from '@prisma/client';
import { waitsOn } from '@/lib/agent-heartbeat';
import { AUTOMATIC_RUN_LIMIT, automaticRunCounts, NOT_DONE } from '@/lib/agent-runs';
import { productOwnersOf } from '@/lib/product-owners';
import { earlyAnswers, isStopIssueDone, lastAssigned } from '@/lib/agent-stop-boundary';
import { readForgeBindings } from '@/lib/forge/reader';
import { repositoryAccessWhere } from '@/lib/github/access';
import { issueReadAccessWhere } from '@/lib/issue-finder';
import { checkUserPermission, Permission } from '@/lib/permissions';
import { postWorkspaceAccessWhere } from '@/lib/post-access';
import { prisma } from '@/lib/prisma';
import type { DashboardScope, NeedsYouFilter, NeedsYouItem, NeedsYouKind, NeedsYouOverview } from '@/types/workspace-dashboard';

const day = 86_400_000;
const projectSelect = { id: true, slug: true, name: true, color: true } as const;
const kindOrder = { question: 0, review: 0, failed: 1, stalled: 1, over_cap: 1, due: 2, own_issue: 2 };
const filterOf = (kind: NeedsYouKind) => kind === 'own_issue' ? 'due'
  : kind === 'stalled' || kind === 'over_cap' ? 'question' : kind;
const statusSelect = { status: true, statusValue: true, projectStatus: { select: { category: true, isFinal: true } } } as const;
const issueKeyPattern = '[A-Z][A-Z0-9]*-\\d+';
const issueKey = new RegExp(`^${issueKeyPattern}$`, 'i');
const listItem = /^[ \t]*(?:\d+[.)]|[-*+])[ \t]+/;
const replyListItem = /^[ \t]*(?:\d+[.)]|[-*+])[ \t]+`([^`]+)`/;
const replyMarker = /\brepl(?:y|ies)\b|\bas a comment on\b|\b(?:reply|comment)\s+`[^`]+`\s+on\b/i;
const recommendation = /\b(?:recommend(?:ed)?|suggest\w*)\b/i;
const replyLead = '(?:repl(?:y|ies)(?:\\s+belongs?)?|(?:as a )?comment)';
// "Reply on", "as a comment on" and "comment `word` on" name a destination anywhere in the comment;
// a bare "comment on" does so only in the reply part, so a remark like "I left a comment on X" is not one.
const destinationLead = new RegExp(`\\b(?:${replyLead}\\s+\`[^\`]+\`|repl(?:y|ies)(?:\\s+belongs?)?|as a comment)\\s+on\\s+`, 'gi');
const replyPartLead = new RegExp(`\\b${replyLead}(?:\\s+\`[^\`]+\`)?\\s+on\\s+`, 'gi');
const destinationKey = new RegExp(
  `^(?:\`?(${issueKeyPattern})\\b|\\[[^\\]\\r\\n]*\\]\\([^\\s)]*/(${issueKeyPattern})\\b[^\\s)]*\\))`, 'i',
);

/** What a finish says it asks the person (`askOf` in src/lib/agent-runs.ts). */
type Ask = { kind: 'decision'; questions: Array<{ question: string; options: string[]; suggested?: string }> }
  | { kind: 'hands'; steps: string; doneWord: string };
type ExitFacts = { askedUser: string; pullRequest: string | null; nextStep: string | null; ask: Ask | null };
type Repository = { provider: string; baseUrl: string; repositoryPath: string };

function readFinish(details: string | null) {
  try {
    const facts = JSON.parse(details ?? 'null');
    if (typeof facts?.runId !== 'string' || typeof facts.askedUser !== 'string' || !facts.askedUser) return null;
    const { ask } = facts;
    // The finish checked it. One written any other way is not shown: the row falls back to the seat's comment.
    const declared = ask?.kind === 'hands' ? typeof ask.steps === 'string' && typeof ask.doneWord === 'string'
      : ask?.kind === 'decision' && Array.isArray(ask.questions) && ask.questions.length > 0 && ask.questions.every((item: Record<string, unknown> | null) =>
        typeof item?.question === 'string' && Array.isArray(item.options) && item.options.every(option => typeof option === 'string')
        && (item.suggested === undefined || typeof item.suggested === 'string'));
    return {
      ask: declared ? ask as Ask : null,
      runId: facts.runId as string,
      askedUser: facts.askedUser as string,
      pullRequest: typeof facts.pullRequest === 'string' && facts.pullRequest ? facts.pullRequest as string : null,
      nextStep: typeof facts.nextStep === 'string' ? facts.nextStep as string : null,
    };
  } catch {
    return null;
  }
}

function isReplyWord(word: string) {
  return !!word && word.length <= 40 && !/[/\\]/.test(word) && !issueKey.test(word) && !/^[a-f0-9]{7,40}$/i.test(word);
}

function replyDetails(content: string) {
  const lines = content.split(/\r\n?|\n/);
  // Include instructions written as a list, even when each item repeats "Reply".
  let start = lines.findLastIndex(line => {
    const listedWord = replyListItem.exec(line)?.[1].trim();
    return replyMarker.test(line) || (listedWord && isReplyWord(listedWord));
  });
  if (start >= 0 && listItem.test(lines[start])) {
    for (let i = start - 1; i >= 0 && (listItem.test(lines[i]) || !lines[i].trim()); i--) {
      if (listItem.test(lines[i])) start = i;
    }
  }

  const options: string[] = [];
  let suggested: string | null = null;
  const replyPart = start < 0 ? '' : lines.slice(start).join('\n');
  for (const item of start < 0 ? [] : replyPart.split(/\n(?=\s*(?:\d+[.)]|[-*+])\s+)/)) {
    const matches = [...item.matchAll(/(?<!`)`([^`\r\n]+)`(?!`)/g)];
    for (const [index, match] of matches.entries()) {
      const word = match[1].trim();
      if (!isReplyWord(word)) continue;
      if (!options.includes(word) && options.length < 4) options.push(word);
      if (suggested || !options.includes(word)) continue;
      const offset = match.index;
      const lineStart = item.lastIndexOf('\n', offset - 1) + 1;
      const nextLine = item.indexOf('\n', offset);
      const lineEnd = nextLine < 0 ? item.length : nextLine;
      const previous = matches[index - 1];
      const next = matches[index + 1];
      const prefix = item.slice(Math.max(lineStart, previous ? previous.index + previous[0].length : 0), offset);
      const suffix = item.slice(offset + match[0].length, Math.min(lineEnd, next?.index ?? item.length));
      if ((matches.length === 1 && listItem.test(item) && recommendation.test(item))
        || recommendation.test(prefix.split(/\b(?:or|and)\b|,/i).at(-1) ?? '')
        || recommendation.test(suffix.split(/\b(?:or|and)\b|,/i)[0])) suggested = word;
    }
  }

  const destinations = new Set<string>();
  const leads = [
    ...[...content.matchAll(destinationLead)].map(lead => content.slice(lead.index + lead[0].length)),
    ...[...replyPart.matchAll(replyPartLead)].map(lead => replyPart.slice(lead.index + lead[0].length)),
  ];
  for (let rest of leads) {
    for (let match = destinationKey.exec(rest); match; match = destinationKey.exec(rest)) {
      destinations.add((match[1] || match[2]).toUpperCase());
      rest = rest.slice(match[0].length).replace(/^`/, '');
      const separator = /^(?:[ \t]+(?:or|and)[ \t]+|,[ \t]*)/i.exec(rest);
      if (!separator) break;
      rest = rest.slice(separator[0].length);
    }
  }
  return { options, suggested, destinations: [...destinations] };
}

function redactDestinations(text: string, keys: string[]) {
  return text.replace(new RegExp(`\\b(?:${keys.join('|')})\\b`, 'gi'), '[issue unavailable]');
}

// Apply the repository overview's HTTP(S) and credential checks to the configured instance.
function safeUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function reviewUrl(reference: string, repositories: Repository[]): string | null {
  const match = /^([\w.-]{1,100}\/[\w.-]{1,100})#([1-9]\d{0,9})$/.exec(reference);
  if (!match) return null;
  const [, path, number] = match;
  if (path.split('/').some(segment => segment === '.' || segment === '..')) return null;
  const matches = new Map<string, Repository>();
  for (const repository of repositories) {
    if (repository.repositoryPath.toLowerCase() !== path.toLowerCase()) continue;
    const provider = repository.provider.toLowerCase();
    const baseUrl = repository.baseUrl.replace(/\/+$/, '');
    // The GitHub sign-in and a provider connection can name the same repository.
    const key = `${provider} ${baseUrl}`;
    if (!matches.has(key)) matches.set(key, { ...repository, provider, baseUrl });
  }
  if (matches.size !== 1) return null;
  const [{ provider, baseUrl, repositoryPath }] = matches.values();
  const base = safeUrl(baseUrl);
  if (!base || base.search || base.hash) return null;
  const [owner, repo] = repositoryPath.split('/').map(encodeURIComponent);
  const repository = `${owner}/${repo}`;
  const routes: Record<string, string> = {
    github: `${repository}/pull/${number}`,
    forgejo: `${repository}/pulls/${number}`,
    gitlab: `${repository}/-/merge_requests/${number}`,
    bitbucket: `${repository}/pull-requests/${number}`,
    'bitbucket-dc': `projects/${owner}/repos/${repo}/pull-requests/${number}/overview`,
  };
  const route = Object.hasOwn(routes, provider) ? routes[provider] : null;
  return route ? safeUrl(`${base.href.replace(/\/+$/, '')}/${route}`)?.href ?? null : null;
}

// Use only the latest run of the current assignment. A pending wake is not an escalation.
async function heartbeatCandidates(workspaceId: string, readableIssues: Prisma.IssueWhereInput, now: Date) {
  if (process.env.COLLAB_HEARTBEAT !== 'enabled') return [];
  const linked = { select: { ...statusSelect, agentRequestRole: true, reporterId: true } } as const;
  return prisma.issue.findMany({
    where: {
      workspaceId, project: { agentMode: 'seats' }, AND: [readableIssues, NOT_DONE],
      assignee: { agentSeat: { workspaceId, retiredAt: null } },
      OR: [
        { agentRuns: { some: { workspaceId, startedAt: { gt: new Date(+now - day) } } } },
        { agentWakes: { some: { workspaceId, reason: 'stalled', runId: { not: null } } } },
      ],
    },
    select: {
      id: true, issueKey: true, title: true, project: { select: projectSelect }, ...statusSelect,
      assigneeId: true, createdAt: true, updatedAt: true, lastProgressAt: true,
      helpers: { select: { userId: true, approvedAt: true, assignedAt: true } },
      comments: { orderBy: { createdAt: 'desc' }, take: 1, select: { createdAt: true } },
      agentRuns: { orderBy: [{ startedAt: 'desc' }, { id: 'desc' }], take: 1, select: {
        id: true, workspaceId: true, userId: true, state: true, outcome: true, endedAt: true,
        seat: { select: { id: true, workspaceId: true, projectId: true, userId: true, name: true, role: true, ownerId: true } },
      } },
      agentWakes: { where: { workspaceId, reason: 'stalled' }, orderBy: { createdAt: 'desc' }, take: 1,
        select: { userId: true, runId: true } },
      sourceRelations: { where: { targetIssue: { workspaceId } }, select: { relationType: true, targetIssue: linked } },
      targetRelations: { where: { sourceIssue: { workspaceId } }, select: { relationType: true, sourceIssue: linked } },
      children: { where: { workspaceId, assigneeId: { not: null } }, select: { ...statusSelect, projectId: true } },
    },
  });
}

export async function loadNeedsYou({
  actorId, workspaceId, scope, kind, offset = 0, prefixHash, now = new Date(),
}: {
  actorId: string;
  workspaceId: string;
  scope: DashboardScope;
  kind?: NeedsYouFilter;
  offset?: number;
  prefixHash?: string;
  now?: Date;
}): Promise<NeedsYouOverview> {
  if (!actorId || !workspaceId) return { kind: 'denied' };
  try {
    const workspaceAccess = postWorkspaceAccessWhere(actorId);
    const workspace = await prisma.workspace.findFirst({ where: { ...workspaceAccess, id: workspaceId }, select: { id: true } });
    if (!workspace) return { kind: 'denied' };
    const permission = await checkUserPermission(actorId, workspaceId, Permission.VIEW_TASKS);
    if (permission.reason === 'Internal error') return { kind: 'unavailable' };
    if (!permission.hasPermission) return { kind: 'denied' };

    const projectWhere = { workspaceId, workspace: workspaceAccess, OR: [{ isArchived: false }, { isArchived: null }] };
    const readableIssues = { workspaceId, project: projectWhere, AND: [issueReadAccessWhere(actorId)] };
    const dueBefore = new Date(now.getTime() + 7 * day);
    // Probe the issue/start index for the latest run, so past finishes cannot put old issues in the candidate set.
    // This returns IDs only. All issue and run data below is read through issueReadAccessWhere.
    const runCandidates = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT issue.id
      FROM "Issue" issue
      JOIN "Project" project ON project.id = issue."projectId"
      JOIN LATERAL (
        SELECT id, "workspaceId", "seatId", state, outcome, "endedAt", "leaseUntil"
        FROM "AgentRun"
        WHERE "issueId" = issue.id
        ORDER BY "startedAt" DESC, id DESC
        LIMIT 1
      ) run ON run."workspaceId" = issue."workspaceId"
      WHERE issue."workspaceId" = ${workspaceId} AND issue."deletedAt" IS NULL
        AND project."workspaceId" = issue."workspaceId" AND project."isArchived" IS NOT TRUE
        AND (
          (run."endedAt" IS NULL AND (run.state = 'lost' OR run."leaseUntil" < ${now}))
          OR (issue."assigneeId" IS NOT NULL AND run."seatId" IS NOT NULL AND run."endedAt" IS NOT NULL
            AND run.state = 'finished' AND run.outcome IN ('blocked', 'in_review'))
        )
    `;
    const issues = await prisma.issue.findMany({
      where: { ...readableIssues, id: { in: runCandidates.map(row => row.id) } },
      select: {
        id: true, issueKey: true, title: true, project: { select: projectSelect }, assigneeId: true, createdAt: true, type: true,
        ...statusSelect,
        helpers: { select: { userId: true, approvedAt: true, assignedAt: true } },
        // An open run is unique per issue and is always the latest. Fetch the latest before testing its outcome.
        agentRuns: { orderBy: [{ startedAt: 'desc' }, { id: 'desc' }], take: 1, select: {
          id: true, workspaceId: true, userId: true, state: true, outcome: true, startedAt: true, endedAt: true, leaseUntil: true,
          seat: { select: { id: true, role: true, retiredAt: true, name: true, userId: true, ownerId: true, projectId: true, workspaceId: true } },
        } },
      },
    });
    const rows: NeedsYouItem[] = [];
    const waiting = new Map<string, {
      issue: NeedsYouItem['issue'];
      seat: { id: string; name: string; ownerId: string | null; userId: string };
      runId: string;
      startedAt: Date;
      endedAt: Date;
    }>();
    const leadEpics = new Map<string, NeedsYouItem['issue']>();
    const due: Array<{ issue: NeedsYouItem['issue']; since: Date }> = [];
    const add = (kind: NeedsYouKind, issue: NeedsYouItem['issue'], since: Date, details: Partial<NeedsYouItem> = {}) => {
      rows.push({ kind, id: `${kind}:${issue.id}`, issue, since: since.toISOString(), seat: null,
        text: null, question: null, ask: 'none', replyOn: null, options: [], suggested: null,
        pullRequestUrl: null, runId: null, canAct: false, ...details });
    };

    for (const { id, issueKey, title, project, assigneeId, createdAt, type, status, statusValue, projectStatus, helpers, agentRuns } of issues) {
      const issue = { id, issueKey, title, project };
      const done = isStopIssueDone({ projectStatus, statusValue, status });
      const run = agentRuns[0];
      if (!run || run.workspaceId !== workspaceId) continue;
      if (!done && type === 'EPIC' && run.state === 'finished' && run.outcome === 'blocked' && run.endedAt
        && run.seat?.role === 'lead' && !run.seat.retiredAt && run.seat.workspaceId === workspaceId
        && (run.seat.projectId === null || run.seat.projectId === project.id)
        && assigneeId === run.seat.userId && run.userId === assigneeId
        && run.endedAt >= lastAssigned({ assigneeId, createdAt, helpers })) {
        leadEpics.set(id, issue);
      }
      if (!run.endedAt && (run.state === 'lost' || (run.leaseUntil && run.leaseUntil < now))) {
        const seat = run.seat?.workspaceId === workspaceId && run.seat.projectId === project.id ? run.seat : null;
        if (scope === 'all' || assigneeId === actorId || seat?.ownerId === actorId) {
          add('failed', issue, run.leaseUntil ?? run.startedAt, { runId: run.id, seat: seat && { id: seat.id, name: seat.name } });
        }
      }

      const seat = run.seat;
      if (done || !seat || seat.workspaceId !== workspaceId || (seat.projectId !== null && seat.projectId !== project.id)
        || assigneeId !== seat.userId || run.userId !== seat.userId || run.state !== 'finished'
        || !run.endedAt || (run.outcome !== 'blocked' && run.outcome !== 'in_review')) continue;
      if (run.endedAt >= lastAssigned({ assigneeId, createdAt, helpers })) {
        waiting.set(id, { issue, seat, runId: run.id, startedAt: run.startedAt, endedAt: run.endedAt });
      }
    }

    // Read only link endpoints here. An unreadable blocker cannot establish readiness,
    // and an unreadable waiter must neither appear nor cause an assignment to appear.
    const assignments = await prisma.issue.findMany({
      where: {
        ...readableIssues, assigneeId: actorId,
        OR: [
          { dueDate: { lt: dueBefore } },
          { parentId: { in: [...leadEpics.keys()] } },
          { sourceRelations: { some: { relationType: 'BLOCKS' } } },
          { targetRelations: { some: { relationType: 'BLOCKED_BY' } } },
        ],
      },
      select: {
        id: true, issueKey: true, title: true, project: { select: projectSelect }, parentId: true, dueDate: true,
        ...statusSelect, assigneeId: true, createdAt: true,
        helpers: { where: { userId: actorId }, select: { userId: true, approvedAt: true, assignedAt: true } },
        sourceRelations: { where: { relationType: { in: ['BLOCKS', 'BLOCKED_BY'] } }, select: { relationType: true, targetIssueId: true } },
        targetRelations: { where: { relationType: { in: ['BLOCKS', 'BLOCKED_BY'] } }, select: { relationType: true, sourceIssueId: true } },
      },
    });
    const personal = assignments.filter(row => !isStopIssueDone(row) && !row.projectStatus?.isFinal).map(row => {
      const blockers = new Set<string>();
      const waiters = new Set<string>();
      for (const link of row.sourceRelations) (link.relationType === 'BLOCKS' ? waiters : blockers).add(link.targetIssueId);
      for (const link of row.targetRelations) (link.relationType === 'BLOCKED_BY' ? waiters : blockers).add(link.sourceIssueId);
      return { row, blockers, waiters };
    });
    const linkedIds = [...new Set(personal.flatMap(({ blockers, waiters }) => [...blockers, ...waiters]))];
    const linked = linkedIds.length ? await prisma.issue.findMany({
      where: { ...readableIssues, id: { in: linkedIds } },
      select: {
        id: true, issueKey: true, title: true, projectId: true, ...statusSelect,
        assignee: { select: { agentSeat: { select: { workspaceId: true, projectId: true, retiredAt: true } } } },
      },
    }) : [];
    const byId = new Map(linked.map(row => [row.id, row]));
    for (const { row, blockers, waiters } of personal) {
      if ([...blockers].some(id => {
        const blocker = byId.get(id);
        return !blocker || !isStopIssueDone(blocker);
      })) continue;
      const { id, issueKey, title, project, parentId, dueDate } = row;
      const issue = { id, issueKey, title, project };
      const visible: NonNullable<NeedsYouItem['waiters']> = [];
      const epic = parentId && leadEpics.get(parentId);
      if (epic && epic.project.id === project.id) visible.push({ id: epic.id, issueKey: epic.issueKey, title: epic.title });
      for (const waiterId of waiters) {
        const waiter = byId.get(waiterId);
        const seat = waiter?.assignee?.agentSeat;
        if (!waiter || !seat || seat.retiredAt || seat.workspaceId !== workspaceId || (seat.projectId && seat.projectId !== waiter.projectId)
          || isStopIssueDone(waiter) || (epic && epic.id === waiterId)) continue;
        visible.push({ id: waiter.id, issueKey: waiter.issueKey, title: waiter.title });
      }
      if (visible.length) {
        visible.sort((a, b) => (a.issueKey ?? a.id).localeCompare(b.issueKey ?? b.id));
        add('own_issue', issue, lastAssigned(row), { waiters: visible, dueDate: dueDate?.toISOString() ?? null });
      } else if (dueDate && dueDate < dueBefore) {
        due.push({ issue, since: dueDate });
      }
    }

    const waitingIds = [...waiting.keys()];
    const dueProjects = [...new Set(due.map(row => row.issue.project.id))];
    const oldestStart = [...waiting.values()].reduce((earliest, row) => Math.min(earliest, row.startedAt.getTime()), now.getTime());
    const [finishes, comments, activeProjects] = await Promise.all([
      waitingIds.length ? prisma.issueActivity.findMany({
        where: { workspaceId, itemType: 'ISSUE', itemId: { in: waitingIds }, action: 'AGENT_RUN_FINISHED' },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { itemId: true, projectId: true, userId: true, details: true },
      }) : [],
      waitingIds.length ? prisma.issueComment.groupBy({
        by: ['issueId', 'authorId'],
        where: { issueId: { in: waitingIds }, issue: readableIssues, createdAt: { gte: new Date(oldestStart) } },
        _max: { createdAt: true },
      }) : [],
      dueProjects.length ? prisma.issue.groupBy({
        by: ['projectId'],
        where: { ...readableIssues, projectId: { in: dueProjects }, updatedAt: { gte: new Date(now.getTime() - 30 * day) } },
      }) : [],
    ]);

    const answered = new Set<string>();
    const during = new Set<string>();
    for (const reply of comments) {
      const current = waiting.get(reply.issueId);
      const latest = reply._max.createdAt;
      if (!current || !latest || latest < current.startedAt || reply.authorId === current.seat.userId) continue;
      if (latest > current.endedAt) answered.add(reply.issueId);
      else during.add(reply.issueId);
    }
    // Somebody else commented during the run: a person's comment that is later than the seat's last comment of that run
    // answers it, since the seat asks and finishes a moment later. The seat's inbox and its next run's context read the same rule.
    for (const issueId of (await earlyAnswers(prisma, [...during].filter(issueId => !answered.has(issueId)).map(issueId => {
      const { seat, startedAt, endedAt } = waiting.get(issueId)!;
      return { issueId, seatUserId: seat.userId, startedAt, endedAt };
    }))).keys()) answered.add(issueId);
    const factsByIssue = new Map<string, ExitFacts>();
    for (const activity of finishes) {
      const current = waiting.get(activity.itemId);
      if (!current || answered.has(activity.itemId) || factsByIssue.has(activity.itemId)
        || activity.projectId !== current.issue.project.id || activity.userId !== current.seat.userId) continue;
      const facts = readFinish(activity.details);
      if (facts?.runId === current.runId) factsByIssue.set(activity.itemId, facts);
    }

    const candidates = await heartbeatCandidates(workspaceId, readableIssues, now);
    const ownerProjects = scope === 'mine' ? [
      ...Array.from(waiting.values(), row => row.issue.project.id), ...candidates.map(row => row.project.id),
    ] : [];
    const [owners, starts] = await Promise.all([
      productOwnersOf(prisma, ownerProjects),
      automaticRunCounts(prisma, workspaceId, candidates.map(row => row.id), now),
    ]);
    const owns = (projectId: string) => owners.get(projectId)?.includes(actorId);
    for (const row of candidates) {
      const { id, issueKey, title, project, assigneeId } = row;
      const run = row.agentRuns[0];
      // Finish facts and answers belong to the earlier run snapshot. Defer a changed
      // stop to the next refresh rather than showing an old ask or escalating a new one.
      const stop = waiting.get(id);
      if ((stop || run?.state === 'finished') && stop?.runId !== run?.id) {
        waiting.delete(id);
        continue;
      }
      const seat = run?.seat;
      if (!seat || run.workspaceId !== workspaceId || seat.workspaceId !== workspaceId
        || (seat.projectId && seat.projectId !== project.id) || run.userId !== assigneeId || seat.userId !== assigneeId
        || isStopIssueDone(row) || run.outcome === 'done' || answered.has(id)
        || (scope === 'mine' && seat.ownerId !== actorId && !owns(project.id))) continue;

      const open = [
        ...row.sourceRelations.map(link => ({ blocks: link.relationType === 'BLOCKED_BY', other: link.targetIssue })),
        ...row.targetRelations.map(link => ({ blocks: link.relationType === 'BLOCKS', other: link.sourceIssue })),
      ].filter(({ other }) => !isStopIssueDone(other));
      const wait = waitsOn({
        running: !run.endedAt, askedUser: factsByIssue.get(id)?.askedUser,
        openRequest: open.some(({ blocks, other }) => other.agentRequestRole && (blocks || other.reporterId === assigneeId)),
        openBlocker: open.some(link => link.blocks),
        leadBlocked: seat.role === 'lead' && run.outcome === 'blocked',
        heldChild: row.children.some(child => child.projectId === project.id && !isStopIssueDone(child)),
      });
      // Finish stamps progress itself. A later assignment, update or comment supersedes the stop.
      const progress = Math.max(+lastAssigned(row), +(row.lastProgressAt ?? row.updatedAt), +(row.comments[0]?.createdAt ?? 0));
      if (wait.kind !== 'nobody' || !run.endedAt || progress > +run.endedAt) continue;
      const wake = row.agentWakes[0];
      const capped = (starts.get(id) ?? 0) >= AUTOMATIC_RUN_LIMIT;
      if (!capped && (wake?.runId !== run.id || wake.userId !== assigneeId || +now - +run.endedAt < 60 * 60_000)) continue;
      add(capped ? 'over_cap' : 'stalled', { id, issueKey, title, project }, run.endedAt,
        { seat: { id: seat.id, name: seat.name } });
    }

    const waitingSeats = new Map<string, { seatId: string; issueKey: string | null }>();
    const orderedWaiting = [...waiting.values()].sort((a, b) => a.endedAt.getTime() - b.endedAt.getTime() || a.issue.id.localeCompare(b.issue.id));
    const seatRows = orderedWaiting.flatMap(row => {
      const { issue, seat } = row;
      const facts = factsByIssue.get(issue.id);
      if (!facts) return [];
      if (!waitingSeats.has(seat.id)) waitingSeats.set(seat.id, { seatId: seat.id, issueKey: issue.issueKey });
      return scope === 'all' || owns(issue.project.id) || facts.askedUser === actorId || seat.ownerId === actorId || seat.userId === actorId
        ? [{ ...row, facts }] : [];
    });

    // Read replies as well as top-level comments, only for visible runs without a declaration.
    const runFilters = seatRows.filter(row => !row.facts.ask).map(({ issue, seat, startedAt, endedAt }) => ({
      issueId: issue.id, authorId: seat.userId, createdAt: { gte: startedAt, lte: endedAt },
    }));
    const runComments = runFilters.length ? await prisma.issueComment.findMany({
      where: { issue: readableIssues, OR: runFilters },
      select: { issueId: true, content: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    }) : [];
    const commentsByIssue = new Map<string, string[]>();
    for (const { issueId, content } of runComments) {
      const list = commentsByIssue.get(issueId) ?? [];
      list.push(content);
      commentsByIssue.set(issueId, list);
    }
    const parsedRows = seatRows.map(row => {
      const contents = commentsByIssue.get(row.issue.id) ?? [];
      const replies = contents.map(replyDetails);
      // Check destinations in every comment, but only offer inline choices for a single comment.
      const destinations = new Set(replies.flatMap(reply => reply.destinations));
      const single = replies.length === 1 ? replies[0] : null;
      return { ...row, contents, hasReplyWords: replies.some(reply => reply.options.length > 0),
        options: single?.options ?? [], suggested: single?.suggested ?? null,
        destinations: [...destinations].filter(key => key !== row.issue.issueKey?.toUpperCase()) };
    });
    const targetKeys = [...new Set(parsedRows.flatMap(row => row.destinations))];
    const targets = targetKeys.length ? await prisma.issue.findMany({
      where: { workspaceId, project: { workspaceId }, AND: [issueReadAccessWhere(actorId)], issueKey: { in: targetKeys } },
      select: { id: true, issueKey: true },
    }) : [];
    const targetByKey = new Map<string, NeedsYouItem['replyOn']>();
    for (const target of targets) {
      if (!target.issueKey) continue;
      targetByKey.set(target.issueKey, targetByKey.has(target.issueKey) ? null : { id: target.id, issueKey: target.issueKey });
    }
    for (const { issue, seat, runId, endedAt, facts, contents, hasReplyWords, options, suggested, destinations } of parsedRows) {
      if (facts.ask) {
        const declared = facts.ask;
        // One question is answered here. Several are answered on the issue, and work for the person's hands waits on them.
        add(facts.pullRequest ? 'review' : 'question', issue, endedAt, { seat: { id: seat.id, name: seat.name }, runId, text: facts.nextStep,
          ...(declared.kind === 'hands' ? { question: `${declared.steps}\n\nWhen it is done, reply: ${declared.doneWord}` }
            : declared.questions.length > 1 ? { ask: 'issue', question: declared.questions.map((item, index) =>
              `${index + 1}. ${item.question}\nReply words: ${item.options.join(', ')}.${item.suggested ? ` Suggested: ${item.suggested}.` : ''}`).join('\n\n') }
            : { ask: 'here', question: declared.questions[0].question, options: declared.questions[0].options, suggested: declared.questions[0].suggested ?? null }) });
        continue;
      }
      const [destination] = destinations;
      const target = destinations.length === 1 ? targetByKey.get(destination) : null;
      const ask = !hasReplyWords ? 'none' : contents.length > 1 ? 'issue'
        : destinations.length > 0 && !target ? 'none' : target ? 'elsewhere' : 'here';
      const hiddenKeys = destinations.filter(key => !targetByKey.get(key));
      const visible = (text: string) => hiddenKeys.length ? redactDestinations(text, hiddenKeys) : text;
      const visibleComments = contents.length === 1 ? [visible(contents[0]).slice(0, 2000)] : contents.map(visible);
      const text = facts.nextStep && visible(facts.nextStep);
      add(facts.pullRequest ? 'review' : 'question', issue, endedAt, {
        seat: { id: seat.id, name: seat.name },
        runId,
        text,
        runComments: visibleComments,
        question: contents.length > 1 ? null : visibleComments[0] ?? text?.slice(0, 2000) ?? null,
        ask,
        replyOn: ask === 'elsewhere' ? target ?? null : null,
        options: ask === 'none' ? [] : options,
        suggested: ask === 'none' ? null : suggested,
      });
    }
    const activeIds = new Set(activeProjects.map(project => project.projectId));
    for (const row of due) if (activeIds.has(row.issue.project.id)) add('due', row.issue, row.since);

    const counts = { question: 0, review: 0, failed: 0, due: 0 };
    const byProject = new Map<string, number>();
    for (const row of rows) {
      counts[filterOf(row.kind)]++;
      const projectId = row.issue.project.id;
      byProject.set(projectId, (byProject.get(projectId) ?? 0) + 1);
    }
    const oldest = rows.find(row => row.ask !== 'none');
    const matching = rows.filter(row => !kind || filterOf(row.kind) === kind)
      .sort((a, b) => kindOrder[a.kind] - kindOrder[b.kind] || Number(a.ask === 'none') - Number(b.ask === 'none')
        || (a.dueDate ?? a.since).localeCompare(b.dueDate ?? b.since) || a.id.localeCompare(b.id));
    // A replacement earlier in the list can leave both counts and the last visible ID unchanged.
    const fingerprint = (end: number) => createHash('sha256').update(JSON.stringify(
      matching.slice(0, end).map(row => [row.id, row.runId, row.since, row.dueDate]),
    )).digest('hex');
    const items = offset === 0 || fingerprint(offset) === prefixHash ? matching.slice(offset, offset + 20) : [];
    const reviewProjects = [...new Set(items.filter(item => item.kind === 'review').map(item => item.issue.project.id))];
    const repoProjects = { ...projectWhere, id: { in: reviewProjects } } satisfies Prisma.ProjectWhereInput;
    const [connections, github, assign, forgeBindings] = await Promise.all([
      reviewProjects.length ? prisma.gitConnection.findMany({
        where: { isActive: true, project: repoProjects },
        select: { projectId: true, provider: true, baseUrl: true, repositoryPath: true },
      }) : [],
      reviewProjects.length ? prisma.repository.findMany({
        where: { isActive: true, AND: [repositoryAccessWhere(actorId), { project: repoProjects }] },
        select: { projectId: true, fullName: true },
      }) : [],
      items.some(item => item.kind === 'failed') ? checkUserPermission(actorId, workspaceId, Permission.ASSIGN_TASK) : null,
      items.some(item => item.kind === 'question' || item.kind === 'review') ? readForgeBindings().catch(() => {
        console.error('Workspace Needs you could not read Forge bindings');
        return null;
      }) : null,
    ]);
    const repositories = [...github.map(row => ({ projectId: row.projectId, provider: 'github',
      baseUrl: 'https://github.com', repositoryPath: row.fullName })), ...connections];
    const forgeProjects = forgeBindings && new Set(forgeBindings.map(binding => binding.projectId));
    for (const item of items) {
      // An answer and Continue are both a comment on the issue, which a project worked on the Forge board does not take here.
      if (forgeProjects && (item.kind === 'question' || item.kind === 'review')) item.canAct = !forgeProjects.has(item.issue.project.id);
      if (item.kind === 'failed') item.canAct = assign?.hasPermission ?? false;
      const reference = factsByIssue.get(item.issue.id)?.pullRequest;
      if (item.kind === 'review' && reference) {
        item.pullRequestUrl = reviewUrl(reference, repositories.filter(repo => repo.projectId === item.issue.project.id));
      }
    }

    return {
      kind: 'ready', generatedAt: now.toISOString(),
      oldestQuestion: oldest?.seat ? { seatName: oldest.seat.name, since: oldest.since } : null,
      items, prefixHash: fingerprint(offset + items.length), counts, byProject: Object.fromEntries(byProject), waitingSeats: [...waitingSeats.values()],
    };
  } catch {
    console.error('Workspace Needs you overview unavailable');
    return { kind: 'unavailable' };
  }
}

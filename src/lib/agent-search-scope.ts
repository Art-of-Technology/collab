import type { Prisma } from '@prisma/client';
import type { AppAuthContext } from '@/lib/apps/auth-middleware';
import type { prisma } from '@/lib/prisma';
import { issueAccessWhere, tokenIssueReadWhere } from '@/lib/issue-finder';
import { noteAccessWhere, noteWorkspaceWhere } from '@/lib/secrets/access';
import { hasScope } from '@/lib/oauth-scopes';
import { SearchError, searchTypes, type SearchType } from './agent-search-query';

/**
 * Who may search what (CLB-1563, docs/agent-search.md § Access matrix). One scope is resolved per request and applied
 * before any candidate is scored or counted; `recheck` reads current access again before anything is displayed.
 */
type DB = Prisma.TransactionClient | typeof prisma;

/** An app token (a seat's token included: its seat is read from the database) or a session the caller has verified. */
export type SearchCaller =
  | { kind: 'token'; userId: string; workspaceId: string; scopes: readonly string[] }
  | { kind: 'session'; userId: string; workspaceId: string };

export type SearchScopeFilters = { projectId?: string; status?: string; assigneeId?: string; after?: string; before?: string };
export type SearchScopeRequest = SearchScopeFilters & { type: 'all' | SearchType };
/** A source as ranking and display know it. Comments, replies and exit notes are the public type activity. */
export type SearchSourceKind = SearchType | 'comment' | 'reply' | 'exitNote';
export type SearchSource = { type: SearchSourceKind; id: string };

export type SearchPredicates = {
  /** Issues to rank, with every filter. */
  issue: Prisma.IssueWhereInput | null;
  /** The issues whose children may be ranked: the issue rule and filters without the date, which applies to the child. */
  parent: Prisma.IssueWhereInput | null;
  note: Prisma.NoteWhereInput | null;
  /** Comments and replies on authorized parents. A reply under a comment of another issue never qualifies. */
  comment: Prisma.IssueCommentWhereInput | null;
  /** Finished runs with a note, of the same workspace, on authorized parents. */
  exitNote: Prisma.AgentRunWhereInput | null;
};

export type SearchScope = {
  userId: string;
  workspaceId: string;
  /** null: every project of the workspace. Otherwise only these, whatever a filter names. */
  allowedProjects: string[] | null;
  scopes: string[];
  types: SearchType[];
  filters: SearchScopeFilters;
  where: SearchPredicates;
  /** Activity events have no Issue foreign key: pass the authorized parents (read with `where.parent`) they may belong to. */
  activityWhere(parents: ReadonlyArray<{ id: string; projectId: string }>): Prisma.IssueActivityWhereInput;
  /** The sources the caller may still see now, as `type:id`. Throws 403 when the caller lost the workspace or its seat. */
  recheck(sources: readonly SearchSource[]): Promise<Set<string>>;
};

/** The only scopes that open a search type. A type or caller missing here is denied. */
const SCOPE_OF: Record<SearchType, string> = { issue: 'issues:read', note: 'context:read', activity: 'issues:read' };
const PUBLIC_TYPE: Record<SearchSourceKind, SearchType> = { issue: 'issue', note: 'note', activity: 'activity', comment: 'activity', reply: 'activity', exitNote: 'activity' };
const SECRET_NOTE_TYPES = ['ENV_VARS', 'API_KEYS', 'CREDENTIALS'] as const;
const NONE = { id: { in: [] as string[] } };

export function searchCallerFromAppContext(context: Pick<AppAuthContext, 'user' | 'workspace' | 'token'>): SearchCaller {
  return { kind: 'token', userId: context.user.id, workspaceId: context.workspace.id, scopes: [...context.token.scopes] };
}

const dateRange = (filters: SearchScopeFilters) => ({
  ...(filters.after && { gte: new Date(filters.after) }), ...(filters.before && { lte: new Date(filters.before) }),
});

/** The caller's rights as they are now: active workspace access, and the project of a current seat. */
async function currentAccess(db: DB, caller: SearchCaller, beforeRead?: () => Promise<void>) {
  const readWorkspace = () => db.workspace.findFirst({ where: { id: caller.workspaceId, ...issueAccessWhere(caller.userId).workspace }, select: { id: true } });
  const readSeat = () => db.agentSeat.findUnique({ where: { userId: caller.userId }, select: { workspaceId: true, projectId: true, retiredAt: true } });
  // A timed Note lookup uses one connection. Refresh its statement timeout only after the previous read finishes.
  const [workspace, seat] = beforeRead
    ? [await beforeRead().then(readWorkspace), await beforeRead().then(readSeat)]
    : await Promise.all([readWorkspace(), readSeat()]);
  if (!workspace || (seat && seat.workspaceId !== caller.workspaceId)) throw new SearchError('workspace_access_denied', 'Active workspace access required', 403);
  if (seat?.retiredAt) throw new SearchError('seat_retired', 'This seat is retired', 403);
  return { allowedProjects: seat?.projectId ? [seat.projectId] : null };
}

/** Replies in the workspace whose parent comment is on another issue. Prisma cannot compare columns across a relation. */
async function crossedReplies(db: DB, workspaceId: string) {
  const rows = await db.$queryRaw<{ id: string }[]>`SELECT r.id FROM "IssueComment" r
    JOIN "IssueComment" p ON p.id = r."parentId" JOIN "Issue" i ON i.id = r."issueId"
    WHERE i."workspaceId" = ${workspaceId} AND p."issueId" <> r."issueId"`;
  return rows.map(row => row.id);
}

function predicates(caller: SearchCaller, types: SearchType[], filters: SearchScopeFilters, allowedProjects: string[] | null, crossed: string[] = []): SearchPredicates {
  const { userId, workspaceId } = caller;
  const dates = dateRange(filters);
  const projects = [...(allowedProjects ? [{ projectId: { in: allowedProjects } }] : []), ...(filters.projectId ? [{ projectId: filters.projectId }] : [])];
  const parent: Prisma.IssueWhereInput = { AND: [
    tokenIssueReadWhere({ user: { id: userId }, workspace: { id: workspaceId } }), { deletedAt: null }, ...projects,
    ...(filters.assigneeId ? [{ assigneeId: filters.assigneeId }] : []),
    ...(filters.status ? [{ OR: [
      { projectStatus: { OR: [{ id: filters.status }, { name: { equals: filters.status, mode: 'insensitive' as const } }] } },
      { projectStatus: null, OR: [{ statusValue: filters.status }, { OR: [{ statusValue: null }, { statusValue: '' }], status: filters.status }] },
    ] }] : []),
  ] };
  const hasActivity = types.includes('activity');
  return {
    issue: types.includes('issue') ? { AND: [parent, { updatedAt: dates }] } : null,
    parent: hasActivity ? parent : null,
    note: types.includes('note') ? { AND: [
      noteWorkspaceWhere(workspaceId), { OR: [{ projectId: null }, { project: { workspaceId } }] }, noteAccessWhere(userId),
      { scope: { in: ['WORKSPACE', 'PROJECT', 'PUBLIC'] }, type: { notIn: [...SECRET_NOTE_TYPES] }, isEncrypted: false, updatedAt: dates },
      ...projects,
    ] } : null,
    comment: hasActivity ? { AND: [{ issue: parent }, { updatedAt: dates }, { OR: [{ parentId: null }, { parent: { issue: parent } }] },
      ...(crossed.length ? [{ id: { notIn: crossed } }] : [])] } : null,
    exitNote: hasActivity ? { AND: [
      { workspaceId, issue: parent, state: 'finished', endedAt: { not: null, ...dates }, note: { not: null } }, { NOT: { note: '' } },
    ] } : null,
  };
}

function activityWhereFor(caller: SearchCaller, filters: SearchScopeFilters, parents: ReadonlyArray<{ id: string; projectId: string }>): Prisma.IssueActivityWhereInput {
  if (!parents.length) return NONE;
  const byProject = new Map<string, string[]>();
  for (const parent of parents) {
    const ids = byProject.get(parent.projectId);
    if (ids) ids.push(parent.id);
    else byProject.set(parent.projectId, [parent.id]);
  }
  return { AND: [{ workspaceId: caller.workspaceId, itemType: 'ISSUE', createdAt: dateRange(filters) }],
    // An event names its project when it has one; it must be its parent's current project.
    OR: [...byProject].map(([projectId, ids]) => ({ itemId: { in: ids }, OR: [{ projectId }, { projectId: null }] })) };
}

/**
 * Resolve the caller's scope for one request. Refuses with 403 an unknown caller or type, a missing token scope, and
 * a caller without active workspace access or with a retired seat; a project outside the scope is 404.
 */
export async function resolveSearchScope(db: DB, caller: SearchCaller, request: SearchScopeRequest,
  beforeNoteRead?: () => Promise<void>): Promise<SearchScope> {
  if (caller?.kind !== 'token' && caller?.kind !== 'session') throw new SearchError('unknown_scope', 'Unknown search caller', 403);
  const requested = request.type === 'all' ? [...searchTypes] : [request.type];
  for (const type of requested) {
    if (!Object.hasOwn(SCOPE_OF, type)) throw new SearchError('unknown_scope', `Unknown search type ${type}`, 403);
    if (caller.kind === 'token' && !hasScope(SCOPE_OF[type], [...caller.scopes])) {
      throw new SearchError('insufficient_scope', `Search of ${type} requires ${SCOPE_OF[type]}`, 403);
    }
  }
  const filters: SearchScopeFilters = { projectId: request.projectId, status: request.status, assigneeId: request.assigneeId, after: request.after, before: request.before };
  const issueFilter = !!(filters.status || filters.assigneeId);
  if (request.type === 'note' && issueFilter) throw new SearchError('invalid_filter', 'status and assigneeId apply to issues and their activity');
  // Status and assignee filter issues and their activity, so a search of all types leaves Notes out.
  const types = requested.filter(type => type !== 'note' || !issueFilter);
  const access = await currentAccess(db, caller, beforeNoteRead);
  const projectAllowed = (allowed: string[] | null) => !filters.projectId || !allowed || allowed.includes(filters.projectId);
  if (filters.projectId && beforeNoteRead) await beforeNoteRead();
  if (filters.projectId && (!projectAllowed(access.allowedProjects)
    || !await db.project.findFirst({ where: { id: filters.projectId, workspaceId: caller.workspaceId }, select: { id: true } }))) {
    throw new SearchError('project_not_found', 'Project not found or access denied', 404);
  }
  const crossed = types.includes('activity') ? await crossedReplies(db, caller.workspaceId) : [];
  const scopes = Object.values(SCOPE_OF).filter((scope, i, list) => list.indexOf(scope) === i && (caller.kind === 'session' || hasScope(scope, [...caller.scopes])));

  async function recheck(sources: readonly SearchSource[]) {
    const now = await currentAccess(db, caller, beforeNoteRead);
    const allowed = new Set<string>();
    if (!projectAllowed(now.allowedProjects)) return allowed;
    const where = predicates(caller, types, filters, now.allowedProjects);
    const idsOf = (...kinds: SearchSourceKind[]) => [...new Set(sources.filter(s => kinds.includes(s.type) && types.includes(PUBLIC_TYPE[s.type])).map(s => s.id))];
    const admit = (kinds: SearchSourceKind[], id: string) => {
      for (const source of sources) if (source.id === id && kinds.includes(source.type)) allowed.add(`${source.type}:${id}`);
    };
    if (beforeNoteRead && idsOf('note').length) await beforeNoteRead();
    const [issues, notes, events, comments, runs] = await Promise.all([
      idsOf('issue').length && where.issue ? db.issue.findMany({ where: { AND: [where.issue, { id: { in: idsOf('issue') } }] }, select: { id: true } }) : [],
      idsOf('note').length && where.note ? db.note.findMany({ where: { AND: [where.note, { id: { in: idsOf('note') } }] }, select: { id: true } }) : [],
      idsOf('activity').length ? db.issueActivity.findMany({ where: { workspaceId: caller.workspaceId, itemType: 'ISSUE', createdAt: dateRange(filters), id: { in: idsOf('activity') } },
        select: { id: true, itemId: true, projectId: true } }) : [],
      idsOf('comment', 'reply').length && where.comment ? db.issueComment.findMany({ where: { AND: [where.comment, { id: { in: idsOf('comment', 'reply') } }] },
        select: { id: true, issueId: true, parent: { select: { issueId: true } } } }) : [],
      idsOf('exitNote').length && where.exitNote ? db.agentRun.findMany({ where: { AND: [where.exitNote, { id: { in: idsOf('exitNote') } }] }, select: { id: true } }) : [],
    ]);
    issues.forEach(row => admit(['issue'], row.id));
    notes.forEach(row => admit(['note'], row.id));
    runs.forEach(row => admit(['exitNote'], row.id));
    comments.filter(row => !row.parent || row.parent.issueId === row.issueId).forEach(row => admit(['comment', 'reply'], row.id));
    // Events have no Issue foreign key: the current parent must be authorized and in the event's project.
    const parents = events.length && where.parent ? await db.issue.findMany({ where: { AND: [where.parent, { id: { in: [...new Set(events.map(e => e.itemId))] } }] },
      select: { id: true, projectId: true } }) : [];
    const parentProjects = new Map(parents.map(parent => [parent.id, parent.projectId]));
    events.filter(event => parentProjects.has(event.itemId) && (!event.projectId || event.projectId === parentProjects.get(event.itemId)))
      .forEach(event => admit(['activity'], event.id));
    return allowed;
  }

  return {
    userId: caller.userId, workspaceId: caller.workspaceId, allowedProjects: access.allowedProjects, scopes, types, filters,
    where: predicates(caller, types, filters, access.allowedProjects, crossed),
    activityWhere: parents => types.includes('activity') ? activityWhereFor(caller, filters, parents) : NONE,
    recheck,
  };
}

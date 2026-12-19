import { prisma } from '@/lib/prisma';
import { postWorkspaceAccessWhere } from '@/lib/post-access';
import { issueAccessWhere, issueReadAccessWhere } from '@/lib/issue-finder';
import { inboxOf, type InboxItem } from '@/lib/agent-runs';
import { fetchedBy, runnerPeopleBelow, seatRunnerHolders } from '@/lib/agent-runners';
import { MEMBER_ROLES, runnerRooms, seatRoom } from '@/lib/agent-seats';
import { checkUserPermission, Permission } from '@/lib/permissions';
import { getWorkspaceAuthority, may } from '@/lib/workspace-authority';

/**
 * True while a project of the workspace still works with handoffs: the Agents page lists "Handoffs (old)" until
 * the last one has switched to seats. An archived project is not waited for; a project that never was archived has no value there.
 */
export async function usesHandoffs(workspaceId: string): Promise<boolean> {
  return !!await prisma.project.findFirst({ where: { workspaceId, agentMode: { not: 'seats' }, OR: [{ isArchived: null }, { isArchived: false }] }, select: { id: true } });
}

/**
 * What the Runners tab needs before it asks for the runners themselves: the workspace, and the people the viewer may
 * connect a runner for: themself and, for an Owner, the people below them, for the primary owner everyone. Nobody else
 * gets the list. Null when the workspace is not the person's.
 */
export async function readRunnersTab(userId: string, workspaceIdOrSlug: string) {
  const workspace = await prisma.workspace.findFirst({ where: postWorkspaceAccessWhere(userId, workspaceIdOrSlug), select: { id: true, slug: true } });
  if (!workspace) return null;
  const viewer = await getWorkspaceAuthority(userId, workspace.id);
  const people = !may(viewer, 'runners.manage') ? [] : await prisma.user.findMany({
    where: { OR: [{ id: userId }, { email: { not: null }, workspaceMemberships: { some: { workspaceId: workspace.id, status: true } } }] },
    select: { id: true, name: true, email: true }, orderBy: { name: 'asc' },
  });
  const others = people.length ? await runnerPeopleBelow(userId, workspace.id, people.map(person => person.id), 'connect') : new Set<string>();
  return { workspace: { id: workspace.id, slug: workspace.slug }, people: people.filter(person => person.id === userId || others.has(person.id))
    .map(person => ({ id: person.id, name: person.name || person.email || person.id })) };
}

/**
 * The seats a person may see: those of the projects the person can read, each with the issues it has a run open on and
 * the issues that wait for it, which is the seat's own inbox as the seat reads it. With them the projects that use
 * seats, for the person's own seats there. Null when the workspace is not the person's. It changes nothing.
 *
 * A seat's room is the reader's to see when the seat is the reader's own, or when the reader manages the workspace
 * (`canManage`). Every other seat has `room: null`: its figure, program, time and reason stay on the server.
 */
export async function readSeats(userId: string, workspaceIdOrSlug: string) {
  const workspace = await prisma.workspace.findFirst({ where: postWorkspaceAccessWhere(userId, workspaceIdOrSlug), select: { id: true, slug: true } });
  if (!workspace) return null;
  // A retired seat ID can be reused. Read its owner and all runner data in the same snapshot.
  // Keep the per-seat inbox queries outside this short transaction.
  const { rows, now, sources, runnerNames, holders, fetched, legacy, spent } = await prisma.$transaction(async tx => {
    const rows = await tx.agentSeat.findMany({
      // A seat of the whole workspace (no project, CLB-613) is listed to everyone who may see the workspace.
      where: { workspaceId: workspace.id, retiredAt: null, OR: [{ projectId: null }, { project: { workspaceId: workspace.id, ...issueAccessWhere(userId) } }] },
      select: {
        id: true, userId: true, name: true, role: true, isDefault: true, byRunner: true, projectId: true, project: { select: { name: true, isArchived: true } },
        ownerId: true, room: true, roomProgram: true, roomAt: true, customRole: { select: { name: true } },
        user: { select: { _count: { select: { workspaceMemberships: { where: { workspaceId: workspace.id } } } } } },
        owner: { select: { id: true, name: true, email: true, _count: { select: {
          ownedWorkspaces: { where: { id: workspace.id } },
          workspaceMemberships: { where: { workspaceId: workspace.id, status: true } },
        } } } },
        // A runner works one issue at a time, but a lost run stays open until someone clears it, so a seat can have several.
        runs: { where: { endedAt: null, issue: issueReadAccessWhere(userId) }, orderBy: { startedAt: 'desc' },
          select: { id: true, state: true, leaseUntil: true, startedAt: true, issue: { select: { id: true, issueKey: true, title: true, project: { select: { name: true } } } } } },
      },
      orderBy: [{ project: { name: 'asc' } }, { role: 'asc' }, { name: 'asc' }],
    });
    const now = new Date();
    const owned = rows.flatMap(({ id, byRunner, ownerId }) => byRunner && ownerId ? [{ id, ownerId }] : []);
    const sources = owned.length ? await runnerRooms(tx, owned.map(seat => seat.id), now) : null;
    // A person has one runner per workspace; should two ever stand, the one admitted last is the person's.
    const runnerNames = new Map<string, string | null>();
    if (sources) for (const { id, ownerId } of owned) {
      const candidates = sources.get(id) ?? [];
      const personal = candidates.filter(row => row.kind === 'person')
        .sort((a, b) => b.admittedAt.getTime() - a.admittedAt.getTime() || a.id.localeCompare(b.id))[0];
      runnerNames.set(ownerId, personal?.name ?? null);
      sources.set(id, candidates.filter(row => row.kind !== 'person' || row === personal));
    }
    // Older personal runners stored a figure on the seat before it had a membership or its own tokens.
    const legacy = new Set(rows.flatMap(seat =>
      sources?.get(seat.id)?.some(row => row.kind === 'person' && row.legacy && !row.tokens) &&
      seat.user._count.workspaceMemberships === 0 ? [seat.id] : []));
    const trialSeatIds = owned.flatMap(({ id }) =>
      legacy.has(id) || sources?.get(id)?.some(row => row.kind === 'company') ? [id] : []);
    const spent = new Set<string>();
    if (trialSeatIds.length) {
      const trials = await tx.agentRunner.findMany({ where: { workspaceId: workspace.id, trialSeatId: { in: trialSeatIds } },
        select: { id: true, trialSeatId: true, trialUsedAt: true } });
      for (const { id, trialSeatId, trialUsedAt } of trials) {
        if (trialSeatId) legacy.delete(trialSeatId);
        if (trialUsedAt) spent.add(id);
      }
    }
    const holders = sources && seatRunnerHolders(sources, now);
    const manualOwners = rows.flatMap(({ ownerId }) => ownerId && !runnerNames.has(ownerId) ? [ownerId] : []);
    if (manualOwners.length) {
      const runners = await tx.agentRunner.findMany({ where: { workspaceId: workspace.id, ownerId: { in: manualOwners }, removedAt: null },
        orderBy: [{ admittedAt: 'desc' }, { id: 'asc' }], select: { ownerId: true, name: true } });
      for (const { ownerId, name } of runners) if (ownerId && !runnerNames.has(ownerId)) runnerNames.set(ownerId, name);
    }
    // Seats without an owner have no per-runner readings. Keep their account-level warnings.
    const fetched = await fetchedBy(tx, rows.filter(seat => seat.byRunner && !seat.ownerId).map(seat => seat.userId));
    return { rows, now, sources, runnerNames, holders, fetched, legacy, spent };
  }, { isolationLevel: 'RepeatableRead' });
  const inboxes: InboxItem[][] = [];
  // shortcut: one small read per seat, one after the other so a page view holds one database connection; fine for
  // tens of seats. Read all seats in one query when a workspace has hundreds.
  for (const seat of rows) inboxes.push((await inboxOf(workspace.id, seat.userId, seat)).items);
  // The viewer's own read rule, asked once for everything the seats' inboxes named, with each issue's project: a seat of
  // the whole workspace waits for issues of several (CLB-615).
  const ids = inboxes.flat().map(item => item.issueId);
  const readable = new Map((ids.length ? await prisma.issue.findMany({ where: { id: { in: ids }, ...issueReadAccessWhere(userId) },
    select: { id: true, project: { select: { name: true } } } }) : []).map(issue => [issue.id, issue.project.name]));
  // The projects that use seats, each with its owner's switch and the roles the person already has a seat of there.
  // A project that stopped using seats or was archived stays listed while the person has such a seat, to remove it.
  const own = { ownerId: userId, retiredAt: null, role: { in: [...MEMBER_ROLES] } };
  const projects = await prisma.project.findMany({
    where: { workspaceId: workspace.id, ...issueAccessWhere(userId), OR: [{ agentMode: 'seats', OR: [{ isArchived: null }, { isArchived: false }] }, { agentSeats: { some: own } }] }, orderBy: { name: 'asc' },
    select: { id: true, slug: true, name: true, membersMayAddSeats: true, agentMode: true, isArchived: true, agentSeats: { where: own, orderBy: { role: 'asc' }, select: { role: true } } },
  });
  const canManage = (await checkUserPermission(userId, workspace.id, Permission.MANAGE_AGENTS)).hasPermission;
  const maySeeRoom = (ownerId: string | null) => canManage || ownerId === userId;
  const eligible = (seat: typeof rows[number]) => {
    const counts = seat.owner?._count;
    return !seat.project?.isArchived && counts && (counts.ownedWorkspaces || counts.workspaceMemberships);
  };
  const roomFor = (seat: typeof rows[number]) => {
    if (!maySeeRoom(seat.ownerId)) return null;
    if (!seat.byRunner || !seat.ownerId) return seatRoom(seat, null, now);
    // The last cached figure can belong to a revoked trial. Use the same sources as the holders, even when none remain.
    const available = eligible(seat) ? sources?.get(seat.id)?.filter(row => (row.active && !spent.has(row.id)) ||
      (legacy.has(seat.id) && row.kind === 'person' && row.legacy && !row.tokens)) : null;
    const reading = seatRoom(seat, available ?? [], now);
    if (reading.kind !== 'room') return reading;
    return { kind: reading.kind, room: reading.room, program: reading.program, at: reading.at };
  };
  const tokenStatus = (seat: typeof rows[number]) => {
    if (!seat.byRunner) return { noRunner: false, tokenExpired: false };
    if (!seat.ownerId) return { noRunner: !fetched.has(seat.userId), tokenExpired: fetched.get(seat.userId)?.state === 'expired' };
    const tokens = holders?.get(seat.id) ?? [];
    const showRoom = maySeeRoom(seat.ownerId) && eligible(seat) && sources?.get(seat.id)?.some(row => row.active);
    return {
      noRunner: tokens.length === 0,
      tokenExpired: tokens.length > 0 && tokens.every(token => token.tokenState === 'expired'),
      runners: tokens.map(({ runnerId, name, tokenState, room }) => ({
        runnerId, name, tokenState, room: showRoom && tokenState !== 'expired' && !spent.has(runnerId) ? room : null,
      })),
    };
  };
  return {
    workspace, canManage,
    projects: projects.map(({ agentSeats, agentMode, isArchived, ...project }) => ({ ...project, mine: [...new Set(agentSeats.map(seat => seat.role))],
      // Where seats can be added at all: the switch and the Add button are offered only there.
      addable: agentMode === 'seats' && !isArchived })),
    seats: rows.map(({ userId: _account, user: _user, runs, project, projectId, byRunner: runner, owner, room, roomProgram, roomAt, customRole, ...seat }, index) => ({
      // `role` is the role it behaves as; `customRole` the name of the workspace's own role it has (CLB-628), shown in its place.
      // `project` is null for a seat whose scope is the whole workspace.
      ...seat, customRole: customRole?.name ?? null, project: project?.name ?? null, ...tokenStatus(rows[index]),
      // The name of the runner of the seat's person, for everyone; the room only for who may see it.
      runner: seat.ownerId ? runnerNames.get(seat.ownerId) ?? null : null,
      room: roomFor(rows[index]),
      /** A company runner can use a different account from the seat owner shown here. */
      owner: owner ? owner.name || owner.email || owner.id : null,
      working: runs.map(run => ({ id: run.id, issueId: run.issue.id, issueKey: run.issue.issueKey, title: run.issue.title, since: run.startedAt.toISOString(),
        // A lapsed lease is a lost run whether or not a seat has read its inbox since and marked it.
        lost: run.state === 'lost' || (!!run.leaseUntil && run.leaseUntil < now),
        // A seat of the whole workspace works in several projects: each run names its issue's (CLB-951).
        ...(projectId === null && { project: run.issue.project.name }) })),
      // Whose seat has no room is the lead's to read, not everyone's who may see the seat: the reason alone is shown.
      // A seat of the whole workspace names the project of each issue (CLB-615); a project seat's are all of its project.
      waiting: inboxes[index].filter(item => readable.has(item.issueId)).map(({ noRoom: _noRoom, project: _project, ...item }) => ({ ...item,
        ...(projectId === null && { project: readable.get(item.issueId)! }) })),
    })),
  };
}

export type SeatsView = NonNullable<Awaited<ReturnType<typeof readSeats>>>;

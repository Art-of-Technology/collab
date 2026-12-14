import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { HandoffError } from '@/lib/agent-handoffs';
import { AGENT_APP_SLUG, createAgentToken } from '@/lib/agent-tokens';
import type { AppAuthContext } from '@/lib/apps/auth-middleware';
import { assertAssignable, assertNoProjectLead, assertPlannerHandoff } from '@/lib/issue-assignee';
import { connectedRepositories } from '@/lib/agent-repository';
import { ROLE_CATALOGUE } from '@/lib/agent-role-catalogue';
import { SEAT_RANK_REFUSAL, seatOwnerAccess } from '@/lib/workspace-authority';
import { issueReadAccessWhere } from '@/lib/issue-finder';

export { HandoffError };
type DB = Prisma.TransactionClient | typeof prisma;
type Caller = Pick<AppAuthContext, 'user' | 'app' | 'workspace'>;

export const SEAT_ROLES = ROLE_CATALOGUE.roles.map(role => role.id);
/** The seats a member adds for themselves, and removes again. Never a lead or a release seat. */
export const MEMBER_ROLES = ['developer', 'reviewer', 'security'] as const;
/** Issues one agent account that is not a seat may hand to seats per UTC day. */
export const ASSIGN_CAP = 5;
/** Open issues one seat may hold from its project's lead seat; a seat of the whole workspace from every project's lead together (CLB-951). */
export const LEAD_CAP = 3;
/** A release seat that has not read its inbox for this long is taken to be away, and so is a runner that has not asked for its seats. */
export const IDLE_MS = 10 * 60_000;
/** A room figure older than this says nothing any more. */
export const ROOM_FRESH_MS = 15 * 60_000;
/** A seat that has had no room for this long gives up the work no run has started on. */
export const NO_ROOM_MOVE_MS = 10 * 60_000;
/** A seat that has had no room for this long gives up, between runs, the work a run has started on and pushed (CLB-809). */
export const STARTED_MOVE_MS = 30 * 60_000;
/** The audit rows that open and end a spell in which a seat's runner says the seat has no room: see `markNoRoom`. */
const NO_ROOM = 'agent_seat.no_room', ROOM_BACK = 'agent_seat.room_back';
const TRIAL_STATUS = 'agent_seat.trial_runner_state';
/** The issues that are not in a status of the done group. */
export const NOT_DONE = { OR: [{ statusId: null }, { projectStatus: { OR: [{ category: { not: 'done' } }, { category: null, isFinal: false }] } }] };
/** The open issues a seat holds because the lead gave them to it: the lead's hand is on the row that made the seat the assignee. */
export const fromLead = (projectId: string, lead: string, seat: string) => ({ projectId, assigneeId: seat, ...NOT_DONE, helpers: { some: { userId: seat, approvedBy: lead } } });
/**
 * What counts toward a seat's `LEAD_CAP`: for a project seat, `fromLead` of its project's lead. A seat of the whole
 * workspace (CLB-951) takes work from every project's lead, so its count is the open issues any lead seat gave it,
 * whichever projects they are in. A retired lead's still count: retiring a lead leaves the work it placed where it is.
 */
export const fromLeads = (seat: { userId: string; projectId: string | null }, projectId: string, lead: string) => seat.projectId === null
  ? { assigneeId: seat.userId, ...NOT_DONE, helpers: { some: { userId: seat.userId, approver: { agentSeat: { role: 'lead' } } } } }
  : fromLead(projectId, lead, seat.userId);

interface SeatInput {
  /** null: the seat's scope is the whole workspace (CLB-613). */
  workspaceId: string; actorId: string; projectId: string | null; role: string; ownerId: string | null;
  name: string; expiresInDays: number; isDefault?: boolean;
  /** The seat is run by its owner's runner, which fetches its tokens: none is made here, and none is shown to anyone. */
  byRunner?: boolean;
  /** A member adding their own seat: only while the project's switch is on, and never under a name that was someone else's agent. */
  own?: boolean;
  /** With `own`: the names of the seats this request makes in the same form. One that is someone else's agent refuses this seat too. */
  together?: string[];
  /** The seat's own pick among its project's connected repositories. Without one the seat follows its project. */
  repositoryId?: string;
  /** The workspace's own role the seat has (CLB-628); `role` is then that role's base role. */
  customRoleId?: string;
}

/**
 * Creates a seat for one project, or the whole workspace when `projectId` is null, and one role. If a token is minted, creation is atomic and minting again
 * under the same name gives the seat another token. A workspace's custom role (`customRoleId`, CLB-628) uses its built-in base role.
 */
export async function createSeat(input: Omit<SeatInput, 'role'> & { role?: string }) {
  if (input.customRoleId) {
    const custom = await prisma.agentCustomRole.findFirst({ where: { id: input.customRoleId, workspaceId: input.workspaceId }, select: { baseRole: true, retiredAt: true } });
    if (!custom || (input.role !== undefined && input.role !== custom.baseRole)) throw new HandoffError('invalid_role', 'Choose one of your organisation\'s roles');
    if (custom.retiredAt) throw new HandoffError('role_retired', 'This role is retired: no new seat takes it', 409);
    return createSeatOf({ ...input, role: custom.baseRole });
  }
  return createSeatOf({ ...input, role: input.role ?? '' });
}

async function createSeatOf(input: SeatInput) {
  const role = ROLE_CATALOGUE.getRole(input.role);
  if (!role) throw new HandoffError('invalid_role', `Choose a seat role: ${SEAT_ROLES.join(', ')}`);
  // A runner is given only the seats of the person it was admitted for, so a seat without an owner would reach no runner.
  if (input.byRunner && !input.ownerId) throw new HandoffError('owner_required', 'A seat run by a runner needs an owner: it goes to the runner admitted for that person');
  const minted = await createAgentToken({
    workspaceId: input.workspaceId, actorId: input.actorId, name: input.name, access: 'write', expiresInDays: input.expiresInDays,
    seat: (tx, account, agents, owners) => writeSeat(tx, input, role, account, agents, owners), mint: !input.byRunner, seatOwnerId: input.ownerId,
  });
  if (minted.error) return { error: minted.error };
  const { seat, token: secret, ...token } = minted;
  return { seat, token: secret ? { ...token, token: secret } : null };
}

export async function lockMemberSeatProject(tx: Prisma.TransactionClient, workspaceId: string, projectId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`agent-seat:${projectId}`}))`;
  await tx.$queryRaw`SELECT "id" FROM "Project" WHERE "id" = ${projectId} AND "workspaceId" = ${workspaceId} FOR SHARE`;
  const project = await tx.project.findFirst({ where: { id: projectId, workspaceId }, select: { isArchived: true, membersMayAddSeats: true } });
  if (!project) throw new HandoffError('project_not_found', 'Project not found in this workspace', 404);
  if (project.isArchived) throw new HandoffError('project_archived', 'This project is archived: an archived project keeps no seat token a runner fetched. Unarchive it first', 409);
  if (!project.membersMayAddSeats) throw new HandoffError('members_add_off', 'The project owner has not switched this on.', 403);
}

async function writeSeat(tx: Prisma.TransactionClient, input: SeatInput, role: (typeof ROLE_CATALOGUE.roles)[number], account: { id: string; name: string | null }, agents: () => Promise<{ id: string; name: string | null }[]>,
  owners: Awaited<ReturnType<typeof seatOwnerAccess>>) {
  if (input.projectId === null) return writeSeatIn(tx, { ...input, projectId: null }, role, account, owners);
  return writeSeatOf(tx, { ...input, projectId: input.projectId }, role, account, agents, owners);
}

/**
 * A seat whose scope is the whole workspace (CLB-613). The route lets only who may manage the workspace's permissions ask
 * for one. Release stays one per project; a role's limit per project is its limit among the workspace's seats here, so a
 * workspace has one workspace Lead. The repository comes from each issue's project, so the seat picks none.
 */
async function writeSeatIn(tx: Prisma.TransactionClient, input: SeatInput & { projectId: null }, role: (typeof ROLE_CATALOGUE.roles)[number],
  account: { id: string; name: string | null }, owners: Awaited<ReturnType<typeof seatOwnerAccess>>) {
  if (input.own) throw new HandoffError('project_required', "A member's own seat belongs to one project");
  if (role.id === 'release') throw new HandoffError('release_one_project', 'A release seat belongs to one project: it cannot have the whole workspace as its scope');
  if (input.repositoryId) throw new HandoffError('repository_not_needed', "A seat of the whole workspace works in each issue's project's repository, so it picks none");
  // The same lock retiring a workspace seat takes, so the default and the limit are decided on settled rows.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`agent-seat-workspace:${input.workspaceId}`}))`;
  await assertRoleLive(tx, input);
  return writeSeatRow(tx, input, role, account, owners, await tx.agentSeat.findUnique({ where: { userId: account.id } }), { workspaceId: input.workspaceId, projectId: null },
    max => `This workspace already has ${max === 1 ? `a ${role.id} seat for the whole workspace; retire it first` : `${max} ${role.id} seats for the whole workspace; retire one first`}`);
}

async function writeSeatOf(tx: Prisma.TransactionClient, input: SeatInput & { projectId: string }, role: (typeof ROLE_CATALOGUE.roles)[number], account: { id: string; name: string | null }, agents: () => Promise<{ id: string; name: string | null }[]>,
  owners: Awaited<ReturnType<typeof seatOwnerAccess>>) {
  // One seat change at a time per project, so "the first of its role is the default" and "one release seat" are decided on settled rows.
  if (input.own) await lockMemberSeatProject(tx, input.workspaceId, input.projectId);
  else {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`agent-seat:${input.projectId}`}))`;
    if (!await tx.project.findFirst({ where: { id: input.projectId, workspaceId: input.workspaceId }, select: { id: true } })) throw new HandoffError('project_not_found', 'Project not found in this workspace', 404);
  }
  if (input.repositoryId) {
    if (role.repository === 'none') throw new HandoffError('repository_not_needed', `A ${input.role} seat works in no repository, so it picks none`);
    // Read among the seat's own project's rows, so an id of another project's repository names nothing here.
    if (!(await connectedRepositories(tx, input.projectId)).some(repository => repository.id === input.repositoryId)) {
      throw new HandoffError('invalid_repository', "Choose one of this project's connected repositories");
    }
  }
  await assertRoleLive(tx, input);
  const existing = await tx.agentSeat.findUnique({ where: { userId: account.id } });
  if (input.own) {
    // A seat of this role the member was given in the meantime, under any name, is enough, whoever holds the derived
    // name: decided here first, on settled rows.
    if (await tx.agentSeat.count({ where: { projectId: input.projectId, role: input.role, ownerId: input.ownerId, retiredAt: null } })) {
      throw new HandoffError('own_seat_exists', `You already have a ${input.role} seat in this project`, 409);
    }
    // The name is derived, not chosen, so it can meet an agent that is not this member's. Only a seat the member owned comes back.
    if (existing ? existing.ownerId !== input.ownerId : await tx.appToken.count({ where: { userId: account.id } })) {
      throw new HandoffError('name_taken', `An agent named ${account.name ?? input.name} already exists in this workspace. Ask someone who manages the workspace to create this seat`, 409);
    }
    // A member's seats share one form of name, so the form is free only when every name in it is: decided here, on settled
    // rows, among the accounts the mint finds a name in and by the rule above.
    const wanted = (input.together ?? []).map(name => name.trim().toLowerCase());
    for (const other of wanted.length ? await agents() : []) {
      if (other.id === account.id || !wanted.includes(other.name?.trim().toLowerCase() ?? '')) continue;
      const seat = await tx.agentSeat.findUnique({ where: { userId: other.id }, select: { ownerId: true } });
      if (seat ? seat.ownerId !== input.ownerId : await tx.appToken.count({ where: { userId: other.id } })) {
        throw new HandoffError('name_taken', `An agent named ${other.name} already exists in this workspace. Ask someone who manages the workspace to create this seat`, 409);
      }
    }
  }
  return writeSeatRow(tx, input, role, account, owners, existing, { projectId: input.projectId },
    max => `This project already has ${max === 1 ? `a ${role.id} seat; retire it first` : `${max} ${role.id} seats; retire one first`}`);
}

/** A role retired after it was read is not taken: retiring waits for this transaction, or this one sees it retired. */
async function assertRoleLive(tx: Prisma.TransactionClient, input: SeatInput) {
  if (input.customRoleId && !(await tx.$queryRaw<unknown[]>`SELECT 1 FROM "AgentCustomRole" WHERE "id" = ${input.customRoleId} AND "retiredAt" IS NULL FOR SHARE`).length) {
    throw new HandoffError('role_retired', 'This role is retired: no new seat takes it', 409);
  }
}

/**
 * What creating a seat writes once its scope's checks passed and its scope's lock is held: `existing` is the account's
 * seat row, `among` names the seats of the same scope and `full` says a role's limit there is reached.
 */
async function writeSeatRow(tx: Prisma.TransactionClient, input: SeatInput, role: (typeof ROLE_CATALOGUE.roles)[number], account: { id: string; name: string | null },
  owners: Awaited<ReturnType<typeof seatOwnerAccess>>, existing: Prisma.AgentSeatGetPayload<object> | null,
  among: { workspaceId?: string; projectId: string | null }, full: (max: number) => string) {
  const same = !!existing && !existing.retiredAt && existing.projectId === input.projectId && existing.role === input.role
    && existing.customRoleId === (input.customRoleId ?? null);
  if (existing && !existing.retiredAt && !same) {
    // A seat with the workspace's own role is named by that role, as it is everywhere it is shown.
    const held = existing.customRoleId ? (await tx.agentCustomRole.findUnique({ where: { id: existing.customRoleId }, select: { name: true } }))?.name ?? existing.role : existing.role;
    throw new HandoffError('seat_exists', `${existing.name} is already a ${held} seat; retire it before giving the name another project or role`, 409);
  }
  if (same && existing.byRunner !== !!input.byRunner) throw new HandoffError('seat_exists', `${existing.name} is run by hand; retire it before giving the seat to a runner`, 409);
  // Someone else's seat, the one asked for again or the one made here, needs the rank rule (CLB-1185); throwing undoes the mint's writes.
  const verdict = owners(same ? existing.ownerId : null, !same);
  if (verdict === 'changed') throw new HandoffError('not_found', 'Seat not found', 404);
  if (verdict === 'refused') throw new HandoffError('outranked', SEAT_RANK_REFUSAL, 403);
  // Tokens a person once saw, or another person's runner fetched, would work the seat beside its runner's. And a token
  // a runner fetched for the seat before it was retired would work the seat made again by hand, whoever owns it now.
  if (!same && await tx.appToken.count({ where: { userId: account.id, isRevoked: false, tokenExpiresAt: { gte: new Date() }, ...(!input.byRunner && { runnerId: { not: null } }) } })) {
    throw new HandoffError('tokens_exist', input.byRunner ? `${account.name ?? input.name} still has usable tokens; revoke them before a runner runs the seat`
      : `${account.name ?? input.name} still has usable tokens a runner fetched; revoke them before the seat is made again`, 409);
  }
  if (!same && input.ownerId && (verdict === 'inactive' || !await tx.workspace.findFirst({
    where: { id: input.workspaceId, OR: [{ ownerId: input.ownerId }, { members: { some: { userId: input.ownerId, status: true } } }] }, select: { id: true },
  }))) throw new HandoffError('owner_not_found', "The seat's owner is not an active member of this workspace");
  const others = await tx.agentSeat.findMany({
    where: { ...among, role: input.role, retiredAt: null, userId: { not: account.id } }, select: { id: true, isDefault: true },
  });
  if (role.maxPerProject !== null && others.length >= role.maxPerProject) throw new HandoffError(`${role.id}_seat_exists`, full(role.maxPerProject), 409);
  // Reusing a retired account also reuses its seat ID. End the old seat's trials
  // before publishing the replacement. The seat-account lock precedes runner locks.
  if (existing?.retiredAt) {
    const removedAt = new Date();
    const ended = await tx.agentRunner.updateManyAndReturn({
      where: { workspaceId: existing.workspaceId, trialSeatId: existing.id, removedAt: null },
      data: { removedAt }, select: { id: true, name: true, kind: true },
    });
    if (ended.length) {
      const tokens = new Map(ended.map(runner => [runner.id, [] as string[]]));
      const revoked = await tx.appToken.updateManyAndReturn({ where: { runnerId: { in: [...tokens.keys()] }, isRevoked: false },
        data: { isRevoked: true, revokedAt: removedAt }, select: { id: true, runnerId: true } });
      for (const token of revoked) tokens.get(token.runnerId!)!.push(token.id);
      await tx.appAuditLog.createMany({ data: ended.map(runner => ({
        workspaceId: existing.workspaceId, actorId: input.actorId, action: 'agent_runner.removed',
        details: { runnerId: runner.id, name: runner.name, kind: runner.kind, reason: 'replaced', revokedTokens: tokens.get(runner.id)! },
      })) });
    }
  }
  const isDefault = same ? existing.isDefault : !!input.isDefault || !others.some(seat => seat.isDefault);
  if (!same && isDefault) await tx.agentSeat.updateMany({ where: { id: { in: others.filter(seat => seat.isDefault).map(seat => seat.id) } }, data: { isDefault: false } });
  // A seat made again starts with no figure: the one it kept was reported for the seat it was, perhaps for someone else's runner.
  // Its pick is the one this request names. Like the owner, the pick is the seat's from then on: asking again for the
  // same seat, which the form does with the project's default filled in, gives a further token and moves nothing.
  const data = { workspaceId: input.workspaceId, projectId: input.projectId, role: input.role, ownerId: same ? existing.ownerId : input.ownerId,
    name: account.name ?? input.name.trim(), isDefault, retiredAt: null, byRunner: !!input.byRunner, repositoryId: same ? existing.repositoryId : input.repositoryId ?? null,
    customRoleId: input.customRoleId ?? null,
    ...(!same && { room: null, roomProgram: null, roomAt: null }) };
  const seat = await tx.agentSeat.upsert({ where: { userId: account.id }, create: { ...data, userId: account.id }, update: data });
  if (existing && !same) await tx.agentSeatRoom.deleteMany({ where: { seatId: seat.id } });
  // An account that had work before it took this seat keeps only what the seat may hold.
  const unassigned = same ? [] : await unassignOpen(tx, seat, input.actorId, 'seat_created', { projectId: input.projectId, role: seat.role });
  await tx.appAuditLog.create({ data: {
    workspaceId: input.workspaceId, actorId: input.actorId, action: 'agent_seat.created',
    details: { seatId: seat.id, serviceUserId: account.id, projectId: seat.projectId, role: seat.role, ownerId: seat.ownerId, isDefault, unassigned, ...(seat.byRunner && { byRunner: true }),
      ...(seat.repositoryId && { repositoryId: seat.repositoryId }), ...(seat.customRoleId && { customRoleId: seat.customRoleId }) },
  } });
  return seat;
}

/**
 * Unassign the seat account's issues that are not done, each with an activity entry that says why; with `keep`, only
 * those that seat may not hold. Returns their keys. Written in SQL because the application's client hides issues in
 * Trash, and a restored issue must not bring the assignment back.
 */
async function unassignOpen(tx: Prisma.TransactionClient, seat: { id: string; userId: string; workspaceId: string }, actorId: string, reason: string, keep?: { projectId: string | null; role: string }) {
  // Take the account's issues first, so a change to one of them that is already under way finishes before it is read here.
  await tx.$queryRaw`SELECT "id" FROM "Issue" WHERE "assigneeId" = ${seat.userId} FOR UPDATE`;
  // An ordinary issue has no request role; '' stands for that in the list of roles the seat takes.
  // A seat of the whole workspace (no project) may hold its role's issues of any of its workspace's projects.
  const outside = !keep ? Prisma.empty : keep.projectId === null ? Prisma.sql`i."workspaceId" <> ${seat.workspaceId}` : Prisma.sql`i."projectId" <> ${keep.projectId}`;
  const misfit = keep ? Prisma.sql`AND (${outside} OR NOT (COALESCE(i."agentRequestRole", '') = ANY(${(ROLE_CATALOGUE.getRole(keep.role)?.issueKinds ?? []).map(kind => kind ?? '')})))` : Prisma.empty;
  const issues = await tx.$queryRaw<{ id: string; issueKey: string | null; workspaceId: string; projectId: string }[]>`
    UPDATE "Issue" i SET "assigneeId" = NULL, "updatedAt" = ${new Date()}
    WHERE i."assigneeId" = ${seat.userId}
      AND NOT EXISTS (SELECT 1 FROM "ProjectStatus" s WHERE s."id" = i."statusId" AND (s."category" = 'done' OR (s."category" IS NULL AND s."isFinal")))
      AND (i."statusId" IS NOT NULL OR LOWER(COALESCE(NULLIF(TRIM(i."statusValue"), ''), NULLIF(TRIM(i."status"), ''), '')) NOT IN ('done', 'complete', 'completed', 'closed', 'resolved', 'cancelled', 'canceled'))
      ${misfit}
    RETURNING i."id", i."issueKey", i."workspaceId", i."projectId"`;
  await tx.$executeRaw`DELETE FROM "IssueAssignee" WHERE "userId" = ${seat.userId} AND "issueId" = ANY(${issues.map(issue => issue.id)})`;
  await tx.issueActivity.createMany({ data: issues.map(issue => ({
    action: 'UNASSIGNED', itemType: 'ISSUE', itemId: issue.id, userId: actorId, workspaceId: issue.workspaceId, projectId: issue.projectId,
    fieldName: 'assignee', oldValue: seat.userId, newValue: '', details: JSON.stringify({ reason, seatId: seat.id }),
  })) });
  return issues.map(issue => issue.issueKey ?? issue.id);
}

/**
 * The caller's seat, or null for a person, for a token that is not a seat, and for a retired seat. A seat whose scope
 * is the whole workspace (CLB-613) has no project: `projectId` is null, and it works the issues assigned to it in any
 * project of its workspace (CLB-615).
 */
export async function seatFor(db: DB, context: Pick<AppAuthContext, 'user'>) {
  return db.agentSeat.findFirst({ where: { userId: context.user.id, retiredAt: null } });
}

export async function requireSeat(db: DB, context: Pick<AppAuthContext, 'user'>) {
  const seat = await seatFor(db, context);
  if (!seat) throw new HandoffError('seat_required', 'This call needs a seat token', 403);
  return seat;
}

/** What a read of a seat's room gives: a number, no room, or unknown. The last two say why. */
// `live` marks an unknown seat whose runner is seen and working: by the runner's own rules that is a seat whose next
// program is signed in, not held, and simply has no fresh reading.
type RunnerIdentity = { id: string; name: string; kind: string };
type RunnerStatus = { state: string | null; lastSeenAt: Date | null };
type Figure = { room: number | null; roomProgram: string | null; roomAt: Date | null };
type Unavailable = { kind: 'no_room' | 'unknown'; reason: string; live?: true };
type Reading = { kind: 'room'; room: number; program: string | null; at: Date };
export type SeatRoom = (Reading & { runner: RunnerIdentity }) | Unavailable;

type RoomSeat = Figure & { byRunner: boolean };

const online = (row: RunnerStatus, now: Date): row is RunnerStatus & { lastSeenAt: Date } =>
  !!row.lastSeenAt && row.lastSeenAt.getTime() > now.getTime() - IDLE_MS;

/** Placement supplies all token holders. Older callers with only the owner's status still
 * read the cached columns and keep the single-runner response shape. */
export function seatRoom(seat: RoomSeat, runners: RoomSource[], now?: Date): SeatRoom;
export function seatRoom(seat: RoomSeat, runner: RunnerStatus | null, now?: Date): Reading | Unavailable;
export function seatRoom(seat: RoomSeat, runner: RunnerStatus | RoomSource[] | null, now = new Date()): Reading | Unavailable {
  const none = (reason: string): Unavailable => ({ kind: 'no_room', reason }), unknown = (reason: string): Unavailable => ({ kind: 'unknown', reason });
  if (!seat.byRunner) return unknown('the seat is run by hand');
  if (Array.isArray(runner)) return bestRoom(runner, now).room;
  if (!runner) return none('no runner is connected');
  if (!online(runner, now)) return none('the runner is offline');
  if (runner.state && runner.state !== 'working') {
    return none(runner.state === 'paused' ? 'the runner is paused' : runner.state === 'disk_full' ? "the runner's disk is full" : 'the runner is not working');
  }
  if (seat.room === null || !seat.roomAt) return { ...unknown('no figure was reported'), ...(runner.state === 'working' && { live: true as const }) };
  if (seat.roomAt.getTime() <= now.getTime() - ROOM_FRESH_MS) return { ...unknown(`the figure is older than ${ROOM_FRESH_MS / 60_000} minutes`), ...(runner.state === 'working' && { live: true as const }) };
  if (seat.room <= 0) return none('its runner reports no room');
  return { kind: 'room', room: seat.room, program: seat.roomProgram, at: seat.roomAt };
}

/**
 * What a runner itself says, whatever the clock says about the runner: it is paused or its disk is full, or the seat's
 * fresh figure is 0. These are the causes of no room that no stored time marks; a runner that is offline or gone has one.
 */
export const saysNoRoom = (seat: { room: number | null; roomAt: Date | null }, state: string | null, now: Date) =>
  (!!state && state !== 'working') || (seat.room !== null && seat.room <= 0 && !!seat.roomAt && seat.roomAt.getTime() > now.getTime() - ROOM_FRESH_MS);

type RoomSource = RunnerIdentity & RunnerStatus & Figure & {
  seatId: string; admittedAt: Date; tokens: number; usable: number; eligible: boolean; legacy: boolean; onTrialSeat: boolean;
};

const trialSeats = (seatIds: string[]) => Prisma.sql`
  SELECT t.id, t.checkout, lifetime.start, GREATEST(t.checkout, t.held) >= COALESCE(lifetime.start, t."createdAt") AS active
  FROM (
    SELECT s.id, s."workspaceId", s."createdAt", MAX(r."trialUsedAt") AS checkout, MAX(a."createdAt") AS held
    FROM "AgentSeat" s JOIN "AgentRunner" r ON r."workspaceId" = s."workspaceId" AND r."trialSeatId" = s.id
    LEFT JOIN "AppToken" a ON r."trialUsedAt" IS NULL AND a."runnerId" = r.id
      AND a."workspaceId" = s."workspaceId" AND a."userId" = s."userId" AND a."tokenExpiresAt" > a."createdAt"
      AND (NOT a."isRevoked" OR a."revokedAt" > a."createdAt") AND (r."removedAt" IS NULL OR r."removedAt" > a."createdAt")
    WHERE s.id = ANY(${seatIds}) AND (r."trialUsedAt" IS NOT NULL OR a.id IS NOT NULL) GROUP BY s.id
  ) t
  LEFT JOIN LATERAL (
    SELECT MIN(c."createdAt") AS start FROM "AppAuditLog" c
    WHERE c."workspaceId" = t."workspaceId" AND c.action = 'agent_seat.created'
      AND c.details->>'seatId' = t.id AND c."createdAt" >= (
        SELECT MAX(r."createdAt") FROM "AppAuditLog" r WHERE r."workspaceId" = t."workspaceId"
          AND r.action = 'agent_seat.retired' AND r.details->>'seatId' = t.id)
  ) lifetime ON TRUE`;

/** Read all candidates together. Renewals count once, and a revoked token cannot bring back a cached winner.
 * A spent trial or one bound to another seat supplies no room, but `seatRunners` still needs its token state.
 * Before a seat's first per-runner report its old figure belongs to the personal runner alone. */
export async function runnerRooms(db: DB, seatIds: string[], now: Date, reported?: Set<string>) {
  type SourceRow = RoomSource & { shared: boolean; cached: number | null; cachedProgram: string | null; cachedAt: Date | null };
  const sources = seatIds.length ? await db.$queryRaw<SourceRow[]>`
    SELECT s.id AS "seatId", r.id, r.name, r.kind, r.state, r."lastSeenAt", r."admittedAt",
      s.room AS cached, s."roomProgram" AS "cachedProgram", s."roomAt" AS "cachedAt",
      t.tokens, t.usable, f.room, f.program AS "roomProgram", f.at AS "roomAt",
      COALESCE(trials.active, FALSE) AS "onTrialSeat",
      (r."trialSeatId" IS NULL OR (r."trialSeatId" = s.id AND r."trialUsedAt" IS NULL)) AS eligible,
      NOT EXISTS (SELECT 1 FROM "AgentSeatRoom" x WHERE x."seatId" = s.id) AS legacy,
      EXISTS (SELECT 1 FROM "AgentSeatRoom" x WHERE x."seatId" = s.id AND x."runnerId" <> r.id) AS shared
    FROM "AgentSeat" s JOIN "AgentRunner" r ON r."workspaceId" = s."workspaceId"
      AND (r."ownerId" = s."ownerId" OR r.kind = 'company') AND r."removedAt" IS NULL
    LEFT JOIN "AgentSeatRoom" f ON f."seatId" = s.id AND f."runnerId" = r.id
    LEFT JOIN (${trialSeats(seatIds)}) trials ON trials.id = s.id
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS tokens, (count(*) FILTER (WHERE a."tokenExpiresAt" > ${now}))::int AS usable
      FROM "AppToken" a WHERE a."userId" = s."userId" AND a."runnerId" = r.id AND NOT a."isRevoked"
    ) t
    WHERE s.id = ANY(${seatIds}) AND s."byRunner" AND s."retiredAt" IS NULL AND s."ownerId" IS NOT NULL
      AND (r.kind = 'person' OR t.tokens > 0)
    ORDER BY f.at DESC NULLS LAST, r."admittedAt" DESC, r.id` : [];
  const rows = new Map(seatIds.map(id => [id, [] as RoomSource[]]));
  for (const { shared, cached, cachedAt, cachedProgram, ...row } of sources) {
    if (row.kind === 'person' && row.legacy) {
      row.room = cached;
      row.roomAt = cachedAt;
      row.roomProgram = cachedProgram;
    } else if (row.kind === 'person' && !shared && !reported?.has(row.seatId)
      && cached === row.room && cachedProgram === row.roomProgram && cachedAt && row.roomAt && cachedAt < row.roomAt) {
      // When both columns describe the same personal reading, respect the earlier freshness
      // deadline. A newly submitted figure always has its own clock.
      row.roomAt = cachedAt;
    }
    rows.get(row.seatId)!.push(row);
  }
  return rows;
}

const eligibleHolder = (row: RoomSource) => row.eligible && row.usable > 0;

/** Keep the lone owner's own reading during token renewal. Expired company tokens
 * remain visible in seatRunners but cannot make a seat shared. */
function personalRoom(rows: RoomSource[]) {
  const [row, other] = rows.filter(source => source.kind === 'person' || eligibleHolder(source));
  return !other && row?.kind === 'person' && (row.usable || !row.tokens) ? row : null;
}

export function runnerRoom(source: RoomSource, now: Date): SeatRoom {
  if (!source.eligible) return { kind: 'no_room', reason: 'the trial cannot start work on this seat' };
  const { id, name, kind } = source;
  const result = seatRoom({ ...source, byRunner: true }, source, now);
  return result.kind === 'room' ? { ...result, runner: { id, name, kind } } : result;
}

/** Among eligible runners, fresh figures (including zero) take precedence over missing readings. If there are none,
 * a working runner makes the seat unknown even when a second runner is paused. */
export function bestRoom(sources: RoomSource[], now: Date) {
  const personal = personalRoom(sources);
  let connected = false;
  let best: RoomSource | undefined, working: RoomSource | undefined, unavailable: RoomSource | undefined;
  for (const row of sources) {
    if (row !== personal && !eligibleHolder(row)) continue;
    const live = online(row, now);
    connected ||= live;
    if (!live || (row.state && row.state !== 'working')) {
      unavailable ??= row;
    } else if (row.room !== null && row.roomAt && row.roomAt.getTime() > now.getTime() - ROOM_FRESH_MS) {
      if (!best || row.room > best.room!) best = row;
    } else if (!working || row.state === 'working') working = row;
  }
  const source = best ?? working ?? unavailable;
  const holder = source ?? sources.find(row => !row.eligible && row.usable > 0);
  const room: SeatRoom = holder ? runnerRoom(holder, now) : { kind: 'no_room', reason: 'no runner is connected' };
  const reported = source?.onTrialSeat ? connected && room.kind === 'no_room' : !!source && saysNoRoom(source, source.state, now);
  return { room, figure: personal ?? best, saysNoRoom: reported };
}

async function roomHistory(db: DB, workspaceId: string, seatIds: string[], now: Date, readings?: Map<string, RoomSource[]>) {
  type Observation = { runnerId: string; working: boolean; seen: number; room: number | null; roomAt: number | null };
  type History = { id: string; trial: boolean; createdAt: Date; startedAt: Date | null; checkout: Date | null; at: Date | null; since: Date | null };
  const rows = await db.$queryRaw<History[]>`
    SELECT s.id, s."createdAt", trials.start AS "startedAt", trials.checkout, audit."createdAt" AS at, audit.since,
      COALESCE(trials.active, FALSE) AS trial
    FROM "AgentSeat" s LEFT JOIN (${trialSeats(seatIds)}) trials ON trials.id = s.id
    LEFT JOIN LATERAL (
      SELECT a."createdAt", CASE WHEN a.action = ${NO_ROOM} THEN COALESCE((a.details->>'since')::timestamp, a."createdAt") END AS since
      FROM "AppAuditLog" a WHERE a."actorId" = s."userId" AND a."workspaceId" = s."workspaceId"
        AND a.action IN (${NO_ROOM}, ${ROOM_BACK}) AND (trials.start IS NULL OR a."createdAt" >= trials.start)
      ORDER BY a."createdAt" DESC, a.id DESC LIMIT 1
    ) audit ON TRUE
    WHERE s."workspaceId" = ${workspaceId} AND s.id = ANY(${seatIds})`;
  const trials = rows.filter(row => row.trial);
  for (const row of trials) {
    if (row.checkout && row.checkout >= (row.startedAt ?? row.createdAt) && (!row.at || row.checkout > row.at)) {
      row.since = row.checkout;
      row.at = row.checkout;
    }
  }
  const history = new Map(rows.map(row => [row.id, { ...row, available: false, before: undefined as boolean | undefined,
    missedLoss: null as Date | null, changes: [] as Observation[] }]));
  if (!trials.length) return history;
  const sources = readings ?? await runnerRooms(db, trials.map(row => row.id), now);
  type Holding = RunnerIdentity & RunnerStatus & Figure & {
    seatId: string; admittedAt: Date; removedAt: Date | null;
    observations: (Observation & { at: number })[];
    usable: [number, number][]; unrevoked: [number, number | null][];
  };
  const holdings = await db.$queryRaw<Holding[]>`
    SELECT s.id AS "seatId", r.id, r.name, r.kind, r.state, r."lastSeenAt", r."admittedAt", r."removedAt",
      f.room, f.at AS "roomAt", f.program AS "roomProgram",
      ARRAY_TO_JSON(ARRAY(
        SELECT last.status FROM UNNEST(holding.usable) span
        CROSS JOIN LATERAL (
          SELECT a.details || jsonb_build_object('at', EXTRACT(EPOCH FROM a."createdAt") * 1000) AS status
          FROM "AppAuditLog" a
          WHERE a."workspaceId" = s."workspaceId" AND a."actorId" = s."userId"
            AND a.action = ${TRIAL_STATUS} AND a.details->>'runnerId' = r.id AND a.details->>'seatId' = s.id
            AND a."createdAt" >= LOWER(span) AND a."createdAt" < UPPER(span) AND a."createdAt" <= ${now}
          ORDER BY a."createdAt" DESC, a.id DESC LIMIT 1
        ) last
        WHERE UPPER(span) > life.since
        ORDER BY LOWER(span) DESC
      )) AS observations,
      ARRAY_TO_JSON(ARRAY(SELECT ARRAY[EXTRACT(EPOCH FROM LOWER(span)) * 1000, EXTRACT(EPOCH FROM UPPER(span)) * 1000]
        FROM UNNEST(holding.usable) span WHERE UPPER(span) > life.since)) AS usable,
      ARRAY_TO_JSON(ARRAY(SELECT ARRAY[EXTRACT(EPOCH FROM LOWER(span)) * 1000, EXTRACT(EPOCH FROM UPPER(span)) * 1000]
        FROM UNNEST(holding.unrevoked) span WHERE UPPER_INF(span) OR UPPER(span) > life.since)) AS unrevoked
    FROM (VALUES ${Prisma.join(trials.map(row => {
      const start = row.startedAt ?? row.createdAt;
      return Prisma.sql`(${row.id}::text, ${start}::timestamp, ${row.at && row.at > start ? row.at : start}::timestamp)`;
    }))}) life(id, start, since)
    JOIN "AgentSeat" s ON s.id = life.id
    JOIN "AgentRunner" r ON r."workspaceId" = s."workspaceId" AND (r.kind = 'company' OR r."ownerId" = s."ownerId")
      AND (r."trialSeatId" IS NULL OR (r."trialSeatId" = s.id AND r."trialUsedAt" IS NULL))
      AND (r."removedAt" IS NULL OR r."removedAt" > life.since)
    LEFT JOIN "AgentSeatRoom" f ON f."runnerId" = r.id AND f."seatId" = s.id
    CROSS JOIN LATERAL (
      SELECT RANGE_AGG(TSRANGE(t."createdAt", LEAST(t."tokenExpiresAt", t."revokedAt"))) AS usable,
        RANGE_AGG(TSRANGE(t."createdAt", t."revokedAt")) FILTER (WHERE r.kind = 'person') AS unrevoked
      FROM "AppToken" t WHERE t."runnerId" = r.id AND t."userId" = s."userId" AND t."workspaceId" = s."workspaceId" AND t."createdAt" >= life.start
        AND t."tokenExpiresAt" > t."createdAt" AND (NOT t."isRevoked" OR t."revokedAt" >= t."createdAt")
    ) holding
    WHERE r.kind = 'person' OR UPPER(holding.usable) > life.since`;
  const bySeat = new Map(trials.map(row => [row.id, [] as Holding[]]));
  for (const holder of holdings) bySeat.get(holder.seatId)!.push(holder);
  const checkpoints = new Map<string, { events: [number, number][]; returnAt: number }>();
  const hasRoom = (room: number | null) => room === null ? null : room > 0;

  for (const row of trials) {
    const latest = history.get(row.id)!;
    const start = row.startedAt ?? row.createdAt;
    const current = sources.get(row.id)!;
    latest.available = bestRoom(current, now).room.kind !== 'no_room';
    const peers = bySeat.get(row.id)!;
    const losses = new Map<number, number>();
    let returnAt = 0;
    const contact = (seen: number, room: number | null, roomAt: number | null) => {
      const idle = seen + IDLE_MS;
      losses.set(idle, Math.max(seen, losses.get(idle) ?? 0));
      if (room !== null && room > 0 && roomAt !== null) {
        const expiry = roomAt + ROOM_FRESH_MS;
        if (seen < expiry && expiry < idle) losses.set(expiry, expiry);
      }
    };
    for (const peer of peers) {
      const source = current.find(source => source.id === peer.id);
      if (source && peer.kind === 'person') {
        peer.room = source.room;
        peer.roomAt = source.roomAt;
      }
      const holding = peer.usable.find(([from, until]) => from <= now.getTime() && now.getTime() < until);
      if (!readings && holding && source && eligibleHolder(source) && online(peer, now)) {
        const previous = peer.observations[0];
        const seen = peer.lastSeenAt.getTime();
        const working = !peer.state || peer.state === 'working';
        const roomAt = peer.roomAt?.getTime() ?? null;
        const room = working && roomAt !== null && roomAt > now.getTime() - ROOM_FRESH_MS ? peer.room : null;
        const renewed = previous && previous.at < holding[0];
        if (renewed) returnAt = Math.max(returnAt, holding[0]);
        else if (previous?.working && previous.seen + IDLE_MS <= seen) returnAt = Math.max(returnAt, seen);
        const refreshed = room !== null && previous?.roomAt != null && previous.roomAt !== roomAt
          && previous.roomAt + ROOM_FRESH_MS < seen + IDLE_MS;
        // The runner's next contact may be for a different seat. Keep the last eligible
        // heartbeat here, even if it reports the same figure or no figure at all.
        if (!previous || renewed || previous.working !== working || hasRoom(previous.room) !== hasRoom(room)
          || refreshed || (working && previous.seen !== seen)) {
          latest.changes.push({ runnerId: peer.id, working, seen, room, roomAt });
        }
      }
      if (peer.lastSeenAt) contact(peer.lastSeenAt.getTime(), peer.room, peer.roomAt?.getTime() ?? null);
      for (const last of peer.observations) contact(last.seen, last.room, last.roomAt);
      for (const [, until] of peer.usable) losses.set(until, until);
      if (peer.removedAt) losses.set(peer.removedAt.getTime(), peer.removedAt.getTime());
    }
    const events = [...losses].filter(([at]) => at <= now.getTime() && at >= start.getTime()
      && (!latest.at || at > latest.at.getTime())).sort(([a], [b]) => b - a);
    checkpoints.set(row.id, { events, returnAt: latest.available ? 0 : returnAt });
  }

  // The last report in a holding is enough unless a peer lost capacity before it.
  // Fetch only the two sides of such a loss, in one batch for all seats and runners.
  const lookups: { n: number; seat: string; runner: string; first: Date; cutoff: Date }[] = [];
  for (const [n, peer] of holdings.entries()) {
    const { events, returnAt } = checkpoints.get(peer.seatId)!;
    if (!peer.observations.length || (!events.length && !returnAt)) continue;
    const times = events.flatMap(([at]) => [at - 1, at]);
    if (returnAt) times.push(returnAt - 1);
    for (const [from, until] of peer.usable) {
      const last = peer.observations.find(o => o.at >= from && o.at < until);
      if (!last) continue;
      for (const time of times) {
        if (time >= from && time < last.at) {
          lookups.push({ n, seat: peer.seatId, runner: peer.id, first: new Date(from), cutoff: new Date(time) });
        }
      }
    }
  }
  if (lookups.length) {
    const reports = await db.$queryRaw<{ n: number; status: Observation & { at: number } }[]>`
      SELECT DISTINCT q.n, hit.status
      FROM jsonb_to_recordset(${JSON.stringify(lookups)}::jsonb) q(n integer, seat text, runner text, first timestamp, cutoff timestamp)
      JOIN "AgentSeat" s ON s.id = q.seat AND s."workspaceId" = ${workspaceId}
      CROSS JOIN LATERAL (
        SELECT a.details || jsonb_build_object('at', EXTRACT(EPOCH FROM a."createdAt") * 1000) AS status
        FROM "AppAuditLog" a
        WHERE a."workspaceId" = s."workspaceId" AND a."actorId" = s."userId"
          AND a.action = ${TRIAL_STATUS} AND a.details->>'runnerId' = q.runner AND a.details->>'seatId' = q.seat
          AND a."createdAt" BETWEEN q.first AND q.cutoff
        ORDER BY a."createdAt" DESC, a.id DESC LIMIT 1
      ) hit`;
    for (const report of reports) holdings[report.n].observations.push(report.status);
    for (const peer of holdings) peer.observations.sort((a, b) => b.at - a.at);
  }

  for (const row of trials) {
    const peers = bySeat.get(row.id)!;
    const latest = history.get(row.id)!;
    const start = row.startedAt ?? row.createdAt;
    const availableAt = (time: number) => {
      const at = new Date(time);
      const includes = ([from, until]: [number, number | null]) => from <= time && (until === null || time < until);
      const candidates = peers.flatMap(peer => {
        if (peer.admittedAt > at || (peer.removedAt && peer.removedAt <= at)) return [];
        const holding = peer.usable.find(includes);
        const usable = holding ? 1 : 0;
        const tokens = usable || Number(peer.unrevoked.some(includes));
        const renewing = !tokens && peer.kind === 'person' && peer.usable.some(([from]) => from > time);
        const observation = peer.observations.find(o => o.at <= time && (holding ? o.at >= holding[0] : renewing));
        let { lastSeenAt, state, room, roomAt } = peer;
        if (observation) state = observation.working ? 'working' : 'paused';
        if (lastSeenAt && lastSeenAt > at) lastSeenAt = observation ? new Date(observation.seen) : null;
        if (roomAt && roomAt > at) {
          room = observation?.room ?? null;
          roomAt = observation?.roomAt ? new Date(observation.roomAt) : null;
        }
        return [{ ...peer, lastSeenAt, state, room, roomAt, eligible: true, legacy: false, onTrialSeat: true, tokens, usable }];
      });
      return bestRoom(candidates, at).room.kind !== 'no_room';
    };
    const { events, returnAt } = checkpoints.get(row.id)!;
    if (returnAt) latest.before = !availableAt(returnAt - 1);
    for (const [at, since] of events) {
      if (availableAt(at - 1) && !availableAt(at)) {
        const loss = new Date(Math.max(since, start.getTime(), row.checkout?.getTime() ?? 0));
        if (!row.since || loss > row.since) latest.missedLoss = loss;
        break;
      }
    }
  }
  return history;
}

/**
 * Since when a seat's runner has said the seat has no room is kept as rows of the audit log under the seat's account,
 * the way the daily cap is counted from rows: `agent_seat.no_room` opens a spell and `agent_seat.room_back` ends it.
 * Call it in the transaction of every report that says something, for each seat of the runner, with what the runner
 * had said until then (`before`) and says now (`after`). Afterwards a seat's last row is `agent_seat.no_room` exactly
 * when the report leaves it without room, so a report that gives the seat room ends the spell and no earlier row can
 * count again. A spell also opens anew when the runner had not been saying so although the last row is open: a figure
 * that grew too old in between was unknown, not none.
 */
export async function markNoRoom(tx: Prisma.TransactionClient, workspaceId: string, seats: { id: string; userId: string; before: boolean; after: boolean }[], now: Date) {
  if (!seats.length) return;
  const history = await roomHistory(tx, workspaceId, seats.map(seat => seat.id), now);
  const observations = seats.flatMap(seat => (history.get(seat.id)?.changes ?? []).map(change => ({
    workspaceId, actorId: seat.userId, action: TRIAL_STATUS, details: { seatId: seat.id, ...change }, createdAt: now,
  })));
  const rows = seats.flatMap(seat => {
    const latest = history.get(seat.id);
    if (latest?.trial && !seat.after && !latest.available) return [];
    const before = latest?.before ?? seat.before;
    const action = seat.after && !latest?.available
      ? (!latest?.since || !before || latest.missedLoss) && NO_ROOM
      : (latest?.since || latest?.missedLoss) && ROOM_BACK;
    if (!action) return [];
    // A late report can reveal that the last runner went offline earlier. Use that loss time
    // so the wait starts when capacity ran out. Otherwise keep each report after the previous event,
    // even if the clock moved backwards while the caller waited for the runner lock.
    const loss = action === NO_ROOM && before ? latest?.missedLoss : null;
    const createdAt = new Date(Math.max(loss?.getTime() ?? now.getTime(), (latest?.at?.getTime() ?? 0) + 1));
    const details = { seatId: seat.id, ...(loss && loss < createdAt && { since: loss.toISOString() }) };
    return [{ workspaceId, actorId: seat.userId, action, details, createdAt }];
  });
  if (rows.length || observations.length) await tx.appAuditLog.createMany({ data: [...rows, ...observations] });
}

/**
 * Earliest time work can move from a seat with no room. Allow `NO_ROOM_MOVE_MS` for unstarted work and
 * `STARTED_MOVE_MS` for started work. Return null if Collab cannot establish a period without room.
 * With no eligible runner, count from seat creation or the last runner removal affecting this seat, whichever
 * came later. If all eligible runners are offline, the silence since the last call counts toward both `IDLE_MS` and
 * the wait. Otherwise use the open interval from `markNoRoom` or a later trial checkout that
 * exhausted the seat's capacity, unless a subsequent recovery ended the interval.
 */
export async function noRoomDue(db: DB, seat: { id: string; userId: string; workspaceId: string; ownerId: string | null; createdAt: Date }, now = new Date(),
  wait = NO_ROOM_MOVE_MS): Promise<Date | null> {
  const readings = await runnerRooms(db, [seat.id], now);
  const sources = readings.get(seat.id)!;
  if (bestRoom(sources, now).room.kind !== 'no_room') return null;
  const personal = personalRoom(sources);
  const connected = sources.filter(row => row === personal || eligibleHolder(row) || row.legacy && row.kind === 'person');
  const last = (await roomHistory(db, seat.workspaceId, [seat.id], now, readings)).get(seat.id);
  const due = (since: number, delay = wait) => new Date(Math.max(since + delay, (last?.startedAt?.getTime() ?? 0) + wait));
  if (last?.trial && (last.at || last.missedLoss)) {
    const since = last.missedLoss ?? last.since;
    return since ? due(since.getTime()) : null;
  }
  if (!connected.length) {
    const [{ removedAt }] = await db.$queryRaw<{ removedAt: Date | null }[]>`
      SELECT MAX(r."removedAt") AS "removedAt" FROM "AgentRunner" r
      WHERE r."workspaceId" = ${seat.workspaceId} AND r."removedAt" IS NOT NULL
        AND (r."trialSeatId" IS DISTINCT FROM ${seat.id} OR r."trialUsedAt" IS NULL)
        AND ((r.kind = 'person' AND r."ownerId" IS NOT DISTINCT FROM ${seat.ownerId})
          OR EXISTS (SELECT 1 FROM "AgentSeatRoom" f WHERE f."runnerId" = r.id AND f."seatId" = ${seat.id}))`;
    return due(Math.max(seat.createdAt.getTime(), removedAt?.getTime() ?? 0));
  }
  if (connected.every(row => !online(row, now))) {
    const seen = Math.max(...connected.map(row => (row.lastSeenAt ?? row.admittedAt).getTime()));
    return due(seen, Math.max(IDLE_MS, wait));
  }
  return last?.since ? due(last.since.getTime()) : null;
}

/**
 * The seats of a project that are not retired, of one role when one is named, oldest first: the order they had before
 * work was placed by room. Each comes with what placing reads: its room, and the runs its owner has open right now on
 * any seat of the workspace (a seat without an owner counts its own).
 */
export async function seatsWithRoom(db: DB, projectId: string, role?: string, now = new Date()) {
  return seatsIn(db, { projectId }, role, now);
}

/** The same for the seats of the whole workspace (CLB-615): those of `workspaceId` that have no project. */
export async function workspaceSeatsWithRoom(db: DB, workspaceId: string, role?: string, now = new Date()) {
  return seatsIn(db, { workspaceId, projectId: null }, role, now);
}

/**
 * The seats a project's lead places work on (CLB-951): the project's own and the developer seats of the whole
 * workspace, in one list in the order `seatsWithRoom` gives, so `byRoom` orders them together.
 */
export async function leadSeatsWithRoom(db: DB, workspaceId: string, projectId: string, role?: string, now = new Date()) {
  return seatsIn(db, { workspaceId, OR: [{ projectId }, { projectId: null, role: 'developer' }] }, role, now);
}

async function seatsIn(db: DB, scope: Prisma.AgentSeatWhereInput, role?: string, now = new Date()) {
  const seats = await db.agentSeat.findMany({ where: { ...scope, retiredAt: null, ...(role && { role }) }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, workspaceId: true, projectId: true, userId: true, name: true, role: true, isDefault: true, lastSeenAt: true, byRunner: true, ownerId: true, createdAt: true,
      room: true, roomProgram: true, roomAt: true, owner: { select: { id: true, name: true } } } });
  if (!seats.length) return [];
  const { workspaceId } = seats[0], owners = seats.flatMap(seat => seat.ownerId ?? []);
  const sources = await runnerRooms(db, seats.map(seat => seat.id), now);
  const open = await db.agentRun.findMany({ where: { workspaceId, endedAt: null, seat: { OR: [{ ownerId: { in: owners } }, { id: { in: seats.map(seat => seat.id) } }] } },
    select: { seatId: true, seat: { select: { ownerId: true } } } });
  return seats.map(({ room, roomProgram, roomAt, ...seat }) => {
    const reading = seatRoom({ byRunner: seat.byRunner, room, roomProgram, roomAt }, sources.get(seat.id)!, now);
    return { ...seat, room: reading,
      openRuns: open.filter(run => seat.ownerId ? run.seat?.ownerId === seat.ownerId : run.seatId === seat.id).length };
  });
}

/**
 * The one order work is placed by, for the lead's list and for requests. Seats with a number first, most room first;
 * then the seats whose room is unknown; the seats with no room last. Equal standing: the seat whose owner has the
 * fewest open runs, then the role's default seat, then the order given. When every seat is unknown there is nothing to
 * place by, and the order given stands: that is how work was placed before room.
 */
export function byRoom<T extends { room: SeatRoom; openRuns: number; isDefault: boolean }>(seats: T[]): T[] {
  if (seats.every(seat => seat.room.kind === 'unknown')) return [...seats];
  // A number is above 0, so unknown and no room sort below every number. The one exception is a stopgap until every
  // runner reports a figure (CLB-812): a seat whose runner works but sent none stands level with the most room, or
  // work would only ever go to the seats that already report.
  const best = Math.max(0, ...seats.map(({ room }) => room.kind === 'room' ? room.room : 0));
  const standing = ({ room }: T) => room.kind === 'room' ? room.room : room.kind === 'unknown' ? (room.live && best) || -1 : -2;
  return [...seats].sort((a, b) => standing(b) - standing(a) || a.openRuns - b.openRuns || +b.isDefault - +a.isDefault);
}

/**
 * Rule 2 limits a live project seat to its project's issues. Under Rule 8, comment and attachment routes
 * pass `commentOn` so the seat can also reply to a request that names it as the reporter.
 * A seat of the whole workspace (CLB-615) writes in a project of its workspace while it works there: an issue of that
 * project is assigned to it and not done, or it has a run open on one. Only where its account may read, so it gains no
 * access its account does not have. Retired seats cannot write, even as reporters. Accounts without a seat pass this guard.
 */
export async function seatWriteGuard(db: DB, context: { user: Pick<AppAuthContext['user'], 'id'> }, projectId: string,
  commentOn?: { agentRequestRole: string | null; reporterId: string | null }): Promise<void> {
  const me = context.user.id;
  const seat = await db.agentSeat.findUnique({ where: { userId: me }, select: { workspaceId: true, projectId: true, retiredAt: true } });
  if (!seat) return;
  if (seat.retiredAt) throw new HandoffError('seat_scope', 'This seat is retired', 403);
  if (seat.projectId === projectId || (commentOn?.agentRequestRole && commentOn.reporterId === me)) return;
  if (seat.projectId === null && await db.issue.count({ where: { workspaceId: seat.workspaceId, projectId, AND: [issueReadAccessWhere(me),
    { OR: [{ assigneeId: me, ...NOT_DONE }, { agentRuns: { some: { userId: me, endedAt: null } } }] }] } })) return;
  throw new HandoffError('wrong_project', seat.projectId === null ? 'A seat of the whole workspace writes only in the projects where it works'
    : "A seat writes only to its own project's issues", 403);
}

/**
 * What `lockSeatWrite` decides on: an existing issue, or the project an issue is being created in. With `commentOn`, a
 * comment or an attachment, the seat may also write to a request it filed (Rule 8 of `seatWriteGuard`), read on the issue as locked.
 * With `movingTo`, the write also moves the issue to that project, and the assignee is checked for it there.
 */
export type SeatWriteTarget = ({ issueId: string; commentOn?: boolean; movingTo?: string } | { project: { workspaceId: string; projectId: string } }) & { assigneeId?: string | null };

/**
 * The seat rules and the write they allow, in one transaction (CLB-957). Call it first inside the transaction that writes.
 * It holds the caller's seat row and the assignee's for share, so retiring either waits for this transaction, and one
 * retired first is read as retired. Then it locks the issue's row as an update does and reads it again, so a person's move
 * to another project either landed first and is seen here, or waits for this write. On those rows it runs `seatWriteGuard`
 * for the project the issue is in now (or is created in) and, with `assigneeId`, `assertAssignable`. Seat rows before the
 * issue, the order `retireSeat` takes them in. Returns the issue as locked, or null for a new issue.
 */
export async function lockSeatWrite(tx: Prisma.TransactionClient, context: { user: Pick<AppAuthContext['user'], 'id'> }, target: SeatWriteTarget) {
  const accounts = [context.user.id, ...(target.assigneeId ? [target.assigneeId] : [])];
  const seats = await tx.$queryRaw<{ userId: string; role: string }[]>`SELECT "userId", "role" FROM "AgentSeat"
    WHERE "userId" = ANY(${accounts}) ORDER BY "id" FOR SHARE`;
  type LockedIssue = { id: string; workspaceId: string; projectId: string; agentRequestRole: string | null; assigneeId: string | null; reporterId: string | null };
  let issue: LockedIssue | null = null;
  if ('issueId' in target) {
    [issue] = await tx.$queryRaw<LockedIssue[]>`SELECT "id", "workspaceId", "projectId", "agentRequestRole", "assigneeId", "reporterId" FROM "Issue"
      WHERE "id" = ${target.issueId} FOR NO KEY UPDATE`;
    if (!issue) throw new HandoffError('not_found', 'Issue not found', 404);
  }
  const at = issue ?? { ...(target as { project: { workspaceId: string; projectId: string } }).project, agentRequestRole: null };
  await seatWriteGuard(tx, context, at.projectId, issue && 'commentOn' in target && target.commentOn ? issue : undefined);
  // PATCH skips leadPlaces when the assignee is unchanged. A planner cannot repeat a handoff either.
  if (target.assigneeId && issue?.assigneeId === target.assigneeId && seats.some(row => row.userId === context.user.id && row.role === 'planner')) {
    throw new HandoffError('seat_scope', 'A planner hands off only an unassigned epic', 403);
  }
  if (target.assigneeId) await assertAssignable(tx, 'movingTo' in target && target.movingTo ? { ...at, projectId: target.movingTo } : at, target.assigneeId);
  return issue;
}

const isSeatAccount = async (db: DB, userId: string) => !!await db.agentSeat.findUnique({ where: { userId }, select: { id: true } });

/**
 * Rule 7 for a token that sets an assignee. A lead may place work on another seat and a planner may hand its epic
 * to its project lead. Only a caller that goes on to run `leadPlaces` in its write passes `leadPlacesNext`, because that
 * is what holds the lead to its project, its limit and what people decided. With `existingIssue`, an agent token that
 * is not a seat is refused when the assignee is a seat: it gives seats work only by creating issues and by asking for a
 * release by label, and its daily cap counts both.
 */
export async function assertTokenMayAssign(db: DB, context: Caller, assigneeId: string | null, existingIssue: boolean, leadPlacesNext = false): Promise<boolean> {
  const seat = await db.agentSeat.findUnique({ where: { userId: context.user.id }, select: { role: true, retiredAt: true } });
  if (seat) {
    // Never onto the workspace's Lead (CLB-952): a lead places work on the seats that do it.
    const target = leadPlacesNext && existingIssue && !!assigneeId && assigneeId !== context.user.id && (seat.role === 'lead' || seat.role === 'planner') && !seat.retiredAt
      ? await db.agentSeat.findUnique({ where: { userId: assigneeId }, select: { projectId: true, role: true } }) : null;
    const allowed = target && (seat.role === 'planner'
      ? target.role === 'lead' && target.projectId !== null
      : !(target.projectId === null && target.role === 'lead'));
    if (!allowed) throw new HandoffError('seat_scope', 'A seat cannot change who an issue is assigned to', 403);
    return true;
  }
  if (existingIssue && assigneeId && context.app.slug === AGENT_APP_SLUG && await isSeatAccount(db, assigneeId)) {
    throw new HandoffError('assign_by_person', 'An agent token gives a seat work by creating an issue; an existing issue is assigned to a seat by a person', 403);
  }
  return false;
}

/**
 * The lead and planner exceptions to rule 7, where it is decided: inside the transaction that sets the assignee of an existing
 * issue, which must be serializable, so two placements that each fit the limit cannot both get in. It does nothing and
 * returns null for other callers. A planner hands only its own unassigned epic to its project lead. A lead gives an issue of its project to another seat of that
 * project or to a developer seat of the whole workspace (CLB-951); the workspace's Lead does the same with the issues of
 * a project that has no active lead seat (CLB-952), and is refused in any other (`project_has_lead`). It places when the issue has no assignee and no lead has placed it before, or when the lead's own placement is still
 * the one in effect. Anything else was decided by someone else and stands (`assign_by_person`), and an issue a run is open on keeps its
 * seat (`already_running`). The placement is on
 * the issue's timeline under the lead's name. It returns the seat for the caller's two checks after its update, where
 * the status the request sets is known: the issue is not done (`seat_scope`), and the seat holds at most `LEAD_CAP`
 * open issues from the lead (`lead_cap`, counted by `fromLeads`, so its `projectId` comes with it).
 */
export async function leadPlaces(tx: Prisma.TransactionClient, context: Pick<AppAuthContext, 'user'>,
  issue: { id: string; workspaceId: string; projectId: string; agentRequestRole: string | null; assignmentOnly?: boolean }, to: string): Promise<{ name: string; projectId: string | null } | null> {
  const me = context.user.id;
  // Both seats' rows, held to the end and read after that: neither is retired while this runs, retiring waits for it,
  // and a retirement that got in first refuses this.
  const rows = await tx.$queryRaw<{ id: string; name: string; userId: string; workspaceId: string; projectId: string | null; role: string; retiredAt: Date | null }[]>
    `SELECT "id", "name", "userId", "workspaceId", "projectId", "role", "retiredAt" FROM "AgentSeat"
    WHERE "userId" IN (${me}, ${to}) ORDER BY "id" FOR SHARE`;
  const actor = rows.find(row => row.userId === me);
  const seat = rows.find(row => row.userId === to);
  if (!actor || actor.retiredAt) return null;
  if (actor.role === 'planner') {
    // The locked row describes the issue before PATCH applies its other fields.
    if (issue.assignmentOnly !== true) throw new HandoffError('seat_scope', 'Hand off the epic separately from other edits', 403);
    if (!seat || seat.role !== 'lead' || seat.projectId !== issue.projectId || seat.workspaceId !== issue.workspaceId) {
      throw new HandoffError('seat_scope', 'A planner hands off only to the project lead', 403);
    }
    await assertPlannerHandoff(tx, issue, actor, to);
    await tx.issueActivity.create({ data: { action: 'UPDATED', itemType: 'ISSUE', itemId: issue.id, userId: me,
      workspaceId: issue.workspaceId, projectId: issue.projectId, fieldName: 'assignee', oldValue: '', newValue: to } });
    return { name: seat.name, projectId: seat.projectId };
  }
  if (actor.role !== 'lead') return null;
  const lead = actor;
  // The workspace's Lead (CLB-952) places the issues of a project that has no lead of its own, as that project's lead would.
  if (lead.projectId === null) await assertNoProjectLead(tx, issue.projectId);
  else if (lead.projectId !== issue.projectId) throw new HandoffError('wrong_project', "A seat writes only to its own project's issues", 403);
  const only = 'A lead seat assigns issues only to the other seats of its project and to the developer seats of the whole workspace';
  // Never onto the workspace's Lead (CLB-952), as `assertTokenMayAssign` already says.
  if (!seat || to === me || (seat.projectId === null && seat.role === 'lead')) throw new HandoffError('seat_scope', only, 403);
  await assertAssignable(tx, issue, to);
  // Of the seats of the whole workspace, a project's lead places work on the developers only (CLB-951).
  if (seat.projectId === null && seat.role !== 'developer') throw new HandoffError('seat_scope', only, 403);
  const current = await tx.issue.findUniqueOrThrow({ where: { id: issue.id }, select: { assigneeId: true, helpers: { where: { approvedBy: me }, select: { userId: true } } } });
  const free = current.assigneeId ? current.helpers.some(row => row.userId === current.assigneeId)
    : !await tx.issueActivity.count({ where: { itemType: 'ISSUE', itemId: issue.id, action: 'LEAD_ASSIGNED' } });
  // Work under a run keeps its seat (CLB-780): a run may have started since the lead read that none had.
  if (current.assigneeId && await tx.agentRun.count({ where: { issueId: issue.id, endedAt: null } })) {
    throw new HandoffError('already_running', 'A run is open on this issue: it keeps its seat until the run has ended', 409);
  }
  if (!free) throw new HandoffError('assign_by_person', 'Someone else decided who has this issue, or took it from the seat the lead gave it to: that stands, and a person assigns it', 403);
  await tx.issueActivity.create({ data: { action: 'LEAD_ASSIGNED', itemType: 'ISSUE', itemId: issue.id, userId: me, workspaceId: issue.workspaceId, projectId: issue.projectId,
    fieldName: 'assignee', oldValue: current.assigneeId ?? '', newValue: to, details: JSON.stringify({ seatId: lead.id, toSeatId: seat.id, to: seat.name }) } });
  return { name: seat.name, projectId: seat.projectId };
}

/**
 * True when this agent account, known not to be a seat, has handed seats its cap of new issues today (UTC). Called
 * inside the transaction that would hand over one more: it holds a lock per token account until that ends.
 */
export async function lockSeatHandoffCap(tx: Prisma.TransactionClient, actorId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`assign-cap:${actorId}`}))`;
}

export async function seatHandoffCapReached(tx: Prisma.TransactionClient, actorId: string): Promise<boolean> {
  await lockSeatHandoffCap(tx, actorId);
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  return await tx.appAuditLog.count({ where: { actorId, action: 'agent_seat.issue_handed', createdAt: { gte: today } } }) >= ASSIGN_CAP;
}

/** For an issue being created: true when it is for a seat and the cap is reached, so it is filed unassigned. */
export async function assignCapReached(tx: Prisma.TransactionClient, context: Caller, assigneeId: string): Promise<boolean> {
  return context.app.slug === AGENT_APP_SLUG && await isSeatAccount(tx, assigneeId) && seatHandoffCapReached(tx, context.user.id);
}

/**
 * The durable count behind the cap: one audit row per new issue an agent token that is not a seat gave a seat. Unassigning the issue later does not give the slot back.
 * Stamped here, after the account's lock, and not by the database's default (the transaction's start): a write
 * that waited for the lock across midnight UTC is counted on the day it was let through.
 */
export const countSeatHandoff = (tx: Prisma.TransactionClient, workspaceId: string, actorId: string, issueId: string, assigneeId: string) =>
  tx.appAuditLog.create({ data: { workspaceId, actorId, action: 'agent_seat.issue_handed', details: { issueId, assigneeId }, createdAt: new Date() } });

export async function recordSeatHandoff(tx: Prisma.TransactionClient, context: Caller, assigneeId: string, issueId: string): Promise<void> {
  if (context.app.slug === AGENT_APP_SLUG && await isSeatAccount(tx, assigneeId)) await countSeatHandoff(tx, context.workspace.id, context.user.id, issueId, assigneeId);
}

/**
 * Retire a seat. Refused while it has a run open. Its open issues are unassigned, each with an activity entry;
 * finished issues keep its name. The tokens its runner fetched are revoked; a token made by hand stays until
 * revoked, but writes nothing any more.
 */
export async function retireSeat(input: { workspaceId: string; actorId: string; seatId: string; only?: Prisma.AgentSeatWhereInput }) {
  // With `only`, the seat must still match it when it is read under its lock: a seat made again for someone else, in
  // another project or in another role in the meantime is not found.
  const where = { ...input.only, id: input.seatId, workspaceId: input.workspaceId, retiredAt: null };
  // Someone else's seat is decided on before the transaction, on its person as read now (CLB-1185); inside it a seat of anyone else reads as absent.
  const observed = await prisma.agentSeat.findFirst({ where, select: { ownerId: true } });
  if (!observed) throw new HandoffError('not_found', 'Seat not found', 404);
  const access = await seatOwnerAccess(input.actorId, input.workspaceId, observed.ownerId);
  return prisma.$transaction(async tx => {
    const found = await tx.agentSeat.findFirst({ where, select: { projectId: true } });
    if (!found) throw new HandoffError('not_found', 'Seat not found', 404);
    const lockKey = found.projectId === null ? `agent-seat-workspace:${input.workspaceId}` : `agent-seat:${found.projectId}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
    await tx.$queryRaw`SELECT "id" FROM "AgentSeat" WHERE "id" = ${input.seatId} FOR UPDATE`;
    const seat = await tx.agentSeat.findFirst({ where: { ...where, projectId: found.projectId } });
    const verdict = seat && access(seat.ownerId);
    if (!seat || verdict === 'changed') throw new HandoffError('not_found', 'Seat not found', 404);
    if (verdict === 'refused') throw new HandoffError('outranked', SEAT_RANK_REFUSAL, 403);
    if (await tx.agentRun.count({ where: { seatId: seat.id, endedAt: null } })) {
      throw new HandoffError('already_running', 'This seat has a run open; let it finish, or clear it, before retiring the seat', 409);
    }
    const unassigned = await unassignOpen(tx, seat, input.actorId, 'seat_retired');
    await tx.agentSeat.update({ where: { id: seat.id }, data: { retiredAt: new Date(), isDefault: false } });
    // Rule 4: a seat that goes leaves no token a runner fetched for it (CLB-517). A token made by hand is the
    // person's to revoke on the Agent tokens page, as before.
    const revoked = await tx.appToken.updateManyAndReturn({ where: { userId: seat.userId, runnerId: { not: null }, isRevoked: false },
      data: { isRevoked: true, revokedAt: new Date() }, select: { id: true } });
    if (seat.isDefault) {
      // When projectId is null, workspaceId keeps the default in the retiring seat's workspace.
      const next = await tx.agentSeat.findFirst({ where: { workspaceId: seat.workspaceId, projectId: seat.projectId, role: seat.role, retiredAt: null }, orderBy: { createdAt: 'asc' }, select: { id: true } });
      if (next) await tx.agentSeat.update({ where: { id: next.id }, data: { isDefault: true } });
    }
    await tx.appAuditLog.create({ data: {
      workspaceId: input.workspaceId, actorId: input.actorId, action: 'agent_seat.retired',
      details: { seatId: seat.id, serviceUserId: seat.userId, projectId: seat.projectId, role: seat.role, unassigned, revokedTokens: revoked.map(token => token.id) },
    } });
    return { unassigned, revokedTokens: revoked.length };
  });
}

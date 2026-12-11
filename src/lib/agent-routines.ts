// Routines (seats rule 11): a task a seat is given again and again, every so many minutes. This file saves, lists,
// changes and deletes them; a due routine fires on its seat's own inbox read (`fireDueRoutines`, CLB-964). A routine is saved only by a
// person who may assign issues in its project, only for a seat of that project that is not retired, and only with a
// body that has every section the workspace's Task template requires: it is refused when saved, never when it fires.
import { z } from 'zod';
import { NextResponse } from 'next/server';
import type { Prisma, Project } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { getServerSession } from '@/lib/request-session';
import { authOptions } from '@/lib/auth-options';
import { Permission, checkUserPermission } from '@/lib/permissions';
import { resolveWorkspaceSlug } from '@/lib/slug-resolvers';
import { issueAccessWhere } from '@/lib/issue-finder';
import { getWorkspaceTemplates } from '@/lib/issue-template-store';
import { missingSections } from '@/lib/issue-templates';
import { assertAssignable, HandoffError } from '@/lib/issue-assignee';
import { allocateIssueKey } from '@/lib/issue-key-allocation';
import { DEFAULT_STATUS_ORDER } from '@/constants/project-statuses';
import { assertLegacyProjectWriteAllowed, ForgeProjectWriteError } from '@/lib/forge/legacy-write-guard';
import { emitIssueCreated } from '@/lib/event-bus';

/** The shortest interval: a seat's run usually takes up to an hour, so a routine is not due again before it ends. */
export const ROUTINE_MIN_MINUTES = 60;
/** The longest interval: a year. */
export const ROUTINE_MAX_MINUTES = 365 * 24 * 60;
/** At the shortest interval a routine is due at most 24 times a day, so no higher daily cap means anything. */
export const ROUTINE_MAX_DAILY_CAP = 24;

type DB = Prisma.TransactionClient | typeof prisma;

export class RoutineError extends Error {
  constructor(public code: string, message: string, public status: number, public body: object = {}) { super(message); }
}

const fields = {
  seatId: z.string().min(1).max(64),
  title: z.string().trim().min(1).max(255),
  body: z.string().trim().min(1).max(50_000),
  everyMinutes: z.number().int().min(ROUTINE_MIN_MINUTES).max(ROUTINE_MAX_MINUTES),
  dailyCap: z.number().int().min(1).max(ROUTINE_MAX_DAILY_CAP),
  spendCapUSD: z.number().positive().max(100_000).nullable(),
};
export const routineCreateSchema = z.object({ ...fields, dailyCap: fields.dailyCap.optional(), spendCapUSD: fields.spendCapUSD.optional() }).strict();
export const routineUpdateSchema = z.object({ ...fields, enabled: z.boolean() }).partial().strict();

const VIEW = {
  id: true, seatId: true, title: true, body: true, everyMinutes: true, dailyCap: true, spendCapUSD: true,
  nextDueAt: true, enabled: true, pausedReason: true,
} as const;
type Row = Prisma.AgentRoutineGetPayload<{ select: typeof VIEW }>;

/** A routine as the routes give it. */
export const routineView = ({ spendCapUSD, ...row }: Row) => ({ ...row, spendCapUSD: spendCapUSD === null ? null : Number(spendCapUSD) });

/** The routines of these projects, oldest first, each with its project. */
export async function listRoutines(db: DB, projectIds: string[]) {
  if (!projectIds.length) return [];
  const rows = await db.agentRoutine.findMany({ where: { projectId: { in: projectIds } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { ...VIEW, projectId: true } });
  return rows.map(({ projectId, ...row }) => ({ ...routineView(row), projectId }));
}

export interface RoutineScope { workspaceId: string; projectId: string; actorId: string }

/** A person who may assign issues can manage routines, regardless of how the routine list is opened. */
export async function canManageRoutines(userId: string, workspaceId: string) {
  const [seat, permission] = await Promise.all([
    prisma.agentSeat.findUnique({ where: { userId }, select: { id: true } }),
    checkUserPermission(userId, workspaceId, Permission.ASSIGN_TASK),
  ]);
  return !seat && permission.hasPermission;
}

export function isRoutineProjectEditable(project: Pick<Project, 'agentMode' | 'isArchived'>) {
  return project.agentMode === 'seats' && !project.isArchived;
}

export function requireEditableRoutineProject({ canEdit }: { canEdit: boolean }) {
  if (!canEdit) throw new RoutineError('forbidden', 'Editing routines requires an active seats project', 403);
}

/** Resolve the readable project and determine whether the caller can manage its routines. */
export async function routineScope(params: Promise<{ workspaceId: string; projectSlug: string }>, change: boolean) {
  const session = await getServerSession(authOptions);
  const actorId = session?.user?.id;
  if (!actorId) throw new RoutineError('unauthorized', 'Unauthorized', 401);
  const { workspaceId: slugOrId, projectSlug } = await params;
  const workspaceId = await resolveWorkspaceSlug(slugOrId);
  const project = workspaceId && await prisma.project.findFirst({
    where: { workspaceId, slug: projectSlug, ...issueAccessWhere(actorId) },
    select: { id: true, agentMode: true, isArchived: true },
  });
  if (!workspaceId || !project) throw new RoutineError('not_found', 'Project not found', 404);
  const canManage = await canManageRoutines(actorId, workspaceId);
  if (change && !canManage) {
    throw new RoutineError('forbidden', 'Managing routines requires permission to assign issues in the project', 403);
  }
  return { workspaceId, projectId: project.id, actorId, canEdit: canManage && isRoutineProjectEditable(project) };
}

/**
 * Only Collab's own page saves, changes or deletes a routine: a page elsewhere can send a form or plain text with the
 * person's session, but not a request with this origin, nor JSON. A delete carries no body, so only its origin counts.
 */
export function fromCollab(request: Request, json: boolean) {
  const origin = new URL(process.env.NEXTAUTH_URL || request.url).origin;
  if (request.headers.get('origin') !== origin
    || (json && request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json')) {
    throw new RoutineError('same_origin', 'Routines are saved from Collab itself', 403);
  }
}

/** Refuses a body that lacks a section the workspace's Task template requires, naming them. */
async function checkBody(workspaceId: string, body: string) {
  const sections = missingSections((await getWorkspaceTemplates(workspaceId)).templates.TASK, body);
  if (sections.length) {
    throw new RoutineError('template_required', `Missing required sections of the Task template: ${sections.join(', ')}. Write each section as a heading.`, 422,
      { missingSections: sections });
  }
}

/** Refuses a seat that is retired or not of this project. A retirement waits for this transaction, or this one sees it. */
async function checkSeat(tx: Prisma.TransactionClient, projectId: string, seatId: string) {
  const seat = await tx.$queryRaw<unknown[]>`SELECT 1 FROM "AgentSeat" WHERE "id" = ${seatId} AND "projectId" = ${projectId} AND "retiredAt" IS NULL FOR SHARE`;
  if (!seat.length) throw new RoutineError('seat_unavailable', 'The seat is retired or is not a seat of this project', 422);
}

const dueAfter = (minutes: number) => new Date(Date.now() + minutes * 60_000);

/** Saves a routine, switched on and due one interval from now. */
export async function createRoutine(scope: RoutineScope, input: z.infer<typeof routineCreateSchema>) {
  await checkBody(scope.workspaceId, input.body);
  return prisma.$transaction(async tx => {
    await checkSeat(tx, scope.projectId, input.seatId);
    return routineView(await tx.agentRoutine.create({ select: VIEW, data: {
      workspaceId: scope.workspaceId, projectId: scope.projectId, seatId: input.seatId, title: input.title, body: input.body,
      everyMinutes: input.everyMinutes, dailyCap: input.dailyCap ?? 3, spendCapUSD: input.spendCapUSD ?? null,
      nextDueAt: dueAfter(input.everyMinutes), createdById: scope.actorId,
    } }));
  });
}

/**
 * Changes a routine of the project. A new interval is due one interval from now; switching it on clears the reason
 * it was paused. A new seat, and the seat of a routine that stays on, must be a seat of the project that is not retired.
 */
export async function updateRoutine(scope: RoutineScope, routineId: string, input: z.infer<typeof routineUpdateSchema>) {
  if (input.body !== undefined) await checkBody(scope.workspaceId, input.body);
  return prisma.$transaction(async tx => {
    // Locked until the write: another change or a delete of the routine waits, so the seat checked is the one it keeps.
    const [routine] = await tx.$queryRaw<{ seatId: string; enabled: boolean }[]>`
      SELECT "seatId", "enabled" FROM "AgentRoutine" WHERE "id" = ${routineId} AND "projectId" = ${scope.projectId} FOR UPDATE`;
    if (!routine) throw new RoutineError('not_found', 'Routine not found', 404);
    if (input.seatId !== undefined || (input.enabled ?? routine.enabled)) await checkSeat(tx, scope.projectId, input.seatId ?? routine.seatId);
    return routineView(await tx.agentRoutine.update({ where: { id: routineId }, select: VIEW, data: {
      ...input,
      ...(input.everyMinutes !== undefined && { nextDueAt: dueAfter(input.everyMinutes) }),
      ...(input.enabled && { pausedReason: null }),
    } }).catch(error => {
      // Prisma's "record to update not found": the row is locked since it was read, so this is only a safeguard.
      if ((error as { code?: string }).code === 'P2025') throw new RoutineError('not_found', 'Routine not found', 404);
      throw error;
    }));
  });
}

/** Deletes a routine of the project. The issues it made stay. */
export async function deleteRoutine(scope: RoutineScope, routineId: string) {
  const { count } = await prisma.agentRoutine.deleteMany({ where: { id: routineId, projectId: scope.projectId } });
  if (!count) throw new RoutineError('not_found', 'Routine not found', 404);
  return { id: routineId };
}

/** What the timeline of an issue a routine filed records: the routine's id, which the daily and spend caps count by. */
export const ROUTINE_CREATED = 'AGENT_ROUTINE_CREATED';
const routineMark = (routineId: string) => `"routineId":${JSON.stringify(routineId)}`;

type DueRoutine = Pick<Row, 'id' | 'title' | 'body' | 'everyMinutes' | 'dailyCap' | 'spendCapUSD' | 'nextDueAt'> & { workspaceId: string; projectId: string; createdById: string };

/**
 * The seat's own inbox read is the clock (CLB-964): no scheduler runs in the app, and a person's view of a seat's inbox
 * (`inboxOf`) never comes here. Each routine of the reading seat that is on and due files its Task once; see `fire`.
 * Nothing is filed in a Forge-connected project. Returns the issues filed.
 */
export async function fireDueRoutines(caller: { user: { id: string }; workspace: { id: string; name: string; slug: string } }) {
  const seat = await prisma.agentSeat.findUnique({ where: { userId: caller.user.id }, select: { id: true, workspaceId: true, retiredAt: true } });
  if (!seat || seat.retiredAt || seat.workspaceId !== caller.workspace.id) return [];
  const due = await prisma.agentRoutine.findMany({ where: { seatId: seat.id, enabled: true, nextDueAt: { lte: new Date() } },
    orderBy: [{ nextDueAt: 'asc' }, { id: 'asc' }],
    select: { id: true, workspaceId: true, projectId: true, title: true, body: true, everyMinutes: true, dailyCap: true, spendCapUSD: true, nextDueAt: true,
      createdById: true } });
  const filed: Prisma.IssueGetPayload<object>[] = [];
  for (const routine of due) {
    try { await assertLegacyProjectWriteAllowed(routine.projectId); } catch (error) {
      if (error instanceof ForgeProjectWriteError) continue;
      throw error;
    }
    // One routine that fails is logged and left due, so a later read tries it again; the seat's others still fire.
    const issue = await prisma.$transaction(tx => fire(tx, routine, seat.id))
      .catch(error => { console.error('Firing routine failed', routine.id, error); return null; });
    if (!issue) continue;
    filed.push(issue);
    // Fire-and-forget, as for every new issue: this is what makes it searchable.
    emitIssueCreated(issue, { userId: routine.createdById, workspaceId: routine.workspaceId, workspaceName: caller.workspace.name,
      workspaceSlug: caller.workspace.slug, source: 'agent-routine' }, { async: true }).catch(() => {});
  }
  return filed;
}

/**
 * One statement moves the routine's `nextDueAt` past now, only while it still has the value read: of reads at the same
 * moment only the one whose statement changed the row goes on, and the others wait for its transaction. A routine due
 * several times since the last read files once and keeps its time of day. In the same transaction the caller files a
 * Task with the routine's title and body, reported by the person who saved it and assigned to the seat, with an
 * `AGENT_ROUTINE_CREATED` activity naming the routine; not when the routine filed `dailyCap` issues this UTC day, nor
 * when its seat is retired or cannot be assigned the Task. The moved time stays in each of those cases. A routine whose
 * issues of this UTC day cost more than its `spendCapUSD` is switched off instead, with the reason (CLB-969).
 */
async function fire(tx: Prisma.TransactionClient, routine: DueRoutine, seatId: string) {
  const now = new Date(), step = routine.everyMinutes * 60_000;
  const next = new Date(routine.nextDueAt.getTime() + (Math.floor((now.getTime() - routine.nextDueAt.getTime()) / step) + 1) * step);
  const { count } = await tx.agentRoutine.updateMany({ where: { id: routine.id, seatId, enabled: true, nextDueAt: routine.nextDueAt }, data: { nextDueAt: next } });
  if (!count) return null;
  // Held until the issue is written: a retirement waits for it, or this one sees it.
  const [seat] = await tx.$queryRaw<{ userId: string }[]>`
    SELECT "userId" FROM "AgentSeat" WHERE "id" = ${seatId} AND "projectId" = ${routine.projectId} AND "retiredAt" IS NULL FOR SHARE`;
  if (!seat) return null;
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const filedToday = await tx.issueActivity.findMany({ where: { action: ROUTINE_CREATED, projectId: routine.projectId, createdAt: { gte: today },
    details: { contains: routineMark(routine.id) } }, select: { itemId: true } });
  // Checked before the daily cap, so a routine over both is switched off today, not let off tomorrow when its count is 0.
  if (routine.spendCapUSD !== null) {
    const [cap, spent] = sameScale(decimal(String(routine.spendCapUSD)), await spentOn(tx, filedToday.map(mark => mark.itemId)));
    if (spent.units > cap.units) {
      // Cents, or as many places as it takes for the reason to show the spend above the cap.
      let places = 2;
      while (places < cap.scale && usd(spent, places) === usd(cap, places)) places++;
      await tx.agentRoutine.update({ where: { id: routine.id }, data: { enabled: false,
        pausedReason: `Spend cap reached: the issues this routine filed today cost $${usd(spent, places)}, above its cap of $${usd(cap, places)}.` } });
      return null;
    }
  }
  if (filedToday.length >= routine.dailyCap) return null;
  const { workspaceId, projectId, createdById } = routine;
  try {
    await assertAssignable(tx, { workspaceId, projectId, agentRequestRole: null }, seat.userId);
  } catch (error) {
    if (error instanceof HandoffError) return null;
    throw error;
  }
  const issueKey = await allocateIssueKey(tx, projectId);
  const status = await tx.projectStatus.findFirst({ where: { projectId, isDefault: true }, orderBy: DEFAULT_STATUS_ORDER, select: { id: true, name: true } });
  const issue = await tx.issue.create({ data: {
    workspaceId, projectId, issueKey, type: 'TASK', title: routine.title, description: routine.body,
    statusId: status?.id, statusValue: status?.name, status: status?.name, reporterId: createdById, assigneeId: seat.userId,
  } });
  await tx.issueAssignee.create({ data: { issueId: issue.id, userId: seat.userId, role: 'ASSIGNEE', status: 'APPROVED', assignedAt: now, approvedAt: now, approvedBy: createdById } });
  await tx.issueActivity.create({ data: { action: ROUTINE_CREATED, itemType: 'ISSUE', itemId: issue.id, userId: createdById, workspaceId, projectId,
    details: JSON.stringify({ routineId: routine.id }) } });
  return issue;
}

/** An exact amount of dollars: `units` / 10^`scale`. */
type Amount = { units: bigint; scale: number };
const pow10 = (places: number) => BigInt(10) ** BigInt(places);

/**
 * The exact decimal a number or a stored amount is written as, so amounts add up and compare without losing a place:
 * 0.1 + 0.2 is 0.3, and $5.0000000004 is above $5. A number counts as its shortest written form, as its JSON has it.
 */
function decimal(written: string): Amount {
  const parts = /^(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(written);
  if (!parts) throw new Error(`Not a nonnegative decimal amount: ${written}`);
  const [, whole, fraction = '', exponent = '0'] = parts;
  const shift = Number(exponent) - fraction.length;
  const digits = BigInt(whole + fraction);
  return shift >= 0 ? { units: digits * pow10(shift), scale: 0 } : { units: digits, scale: -shift };
}

/** The amounts, each written with the most places any of them has. */
function sameScale(...amounts: Amount[]) {
  const scale = Math.max(0, ...amounts.map(amount => amount.scale));
  return amounts.map(({ units, scale: own }) => ({ units: units * pow10(scale - own), scale }));
}

/** The amount in dollars with `places` decimal places, rounded half up. */
function usd({ units, scale }: Amount, places: number) {
  const rounded = places >= scale ? units * pow10(places - scale) : (units + BigInt(5) * pow10(scale - places - 1)) / pow10(scale - places);
  const text = rounded.toString().padStart(places + 1, '0');
  return places ? `${text.slice(0, -places)}.${text.slice(-places)}` : text;
}

/**
 * What the runs on these issues cost, exactly, counted as Project Burn counts it: each run's `usage.estimatedUSD` when
 * it is a number above 0. A run with no usage record costs nothing.
 */
async function spentOn(tx: Prisma.TransactionClient, issueIds: string[]): Promise<Amount> {
  const runs = issueIds.length ? await tx.agentRun.findMany({ where: { issueId: { in: issueIds } }, select: { usage: true } }) : [];
  const amounts = runs.flatMap(({ usage }) => {
    const amount = usage && typeof usage === 'object' && !Array.isArray(usage) ? usage.estimatedUSD : undefined;
    return typeof amount === 'number' && Number.isFinite(amount) && amount > 0 ? [decimal(String(amount))] : [];
  });
  return sameScale(...amounts).reduce((total, { units, scale }) => ({ units: total.units + units, scale }), { units: BigInt(0), scale: 0 });
}

/** Answers a routine route: its result, a refusal with its code, or 400 for a malformed body. */
export async function routineResponse(work: () => Promise<unknown>, status = 200) {
  const reply = (body: unknown, code: number) => NextResponse.json(body, { status: code, headers: { 'Cache-Control': 'no-store' } });
  try {
    return reply(await work(), status);
  } catch (error) {
    if (error instanceof RoutineError) return reply({ error: error.code, error_description: error.message, ...error.body }, error.status);
    if (error instanceof z.ZodError) return reply({ error: 'invalid_request', issues: error.issues }, 400);
    throw error;
  }
}

/** A request's JSON body checked against `schema`; a body that does not parse is a malformed one. */
export const parseBody = async <T extends z.ZodTypeAny>(request: Request, schema: T): Promise<z.infer<T>> =>
  schema.parse(await request.json().catch(() => undefined));

// Routines (seats rule 11): a task a seat is given again and again, every so many minutes. This file saves, lists,
// changes and deletes them; firing a due routine is the seat's inbox read (CLB-964). A routine is saved only by a
// person who may assign issues in its project, only for a seat of that project that is not retired, and only with a
// body that has every section the workspace's Task template requires: it is refused when saved, never when it fires.
import { z } from 'zod';
import { NextResponse } from 'next/server';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { getServerSession } from '@/lib/request-session';
import { authOptions } from '@/lib/auth-options';
import { Permission, checkUserPermission } from '@/lib/permissions';
import { resolveWorkspaceSlug } from '@/lib/slug-resolvers';
import { issueAccessWhere } from '@/lib/issue-finder';
import { getWorkspaceTemplates } from '@/lib/issue-template-store';
import { missingSections } from '@/lib/issue-templates';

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

/**
 * The project a signed-in member of its workspace names; for a change, only a person who may assign issues there.
 * A seat's account is never that person, whatever its workspace role.
 */
export async function routineScope(params: Promise<{ workspaceId: string; projectSlug: string }>, change: boolean): Promise<RoutineScope> {
  const session = await getServerSession(authOptions);
  const actorId = session?.user?.id;
  if (!actorId) throw new RoutineError('unauthorized', 'Unauthorized', 401);
  const { workspaceId: slugOrId, projectSlug } = await params;
  const workspaceId = await resolveWorkspaceSlug(slugOrId);
  const project = workspaceId && await prisma.project.findFirst({ where: { workspaceId, slug: projectSlug, ...issueAccessWhere(actorId) }, select: { id: true } });
  if (!workspaceId || !project) throw new RoutineError('not_found', 'Project not found', 404);
  if (change && (await prisma.agentSeat.findUnique({ where: { userId: actorId }, select: { id: true } })
    || !(await checkUserPermission(actorId, workspaceId, Permission.ASSIGN_TASK)).hasPermission)) {
    throw new RoutineError('forbidden', 'Saving a routine needs the permission to assign issues in the project', 403);
  }
  return { workspaceId, projectId: project.id, actorId };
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

import { listRoutines, ROUTINE_MAX_DAILY_CAP, ROUTINE_MAX_MINUTES, ROUTINE_MIN_MINUTES } from '@/lib/agent-routines';
import { issueAccessWhere } from '@/lib/issue-finder';
import { checkUserPermission, Permission } from '@/lib/permissions';
import { postWorkspaceAccessWhere } from '@/lib/post-access';
import { prisma } from '@/lib/prisma';

export async function readRoutines(userId: string, workspaceIdOrSlug: string) {
  const workspace = await prisma.workspace.findFirst({
    where: postWorkspaceAccessWhere(userId, workspaceIdOrSlug),
    select: { id: true, slug: true },
  });
  if (!workspace) return null;
  const [projects, permission, actorSeat] = await Promise.all([
    prisma.project.findMany({
      where: { workspaceId: workspace.id, ...issueAccessWhere(userId) },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: {
        id: true, slug: true, name: true, agentMode: true, isArchived: true,
        agentSeats: { orderBy: [{ name: 'asc' }, { id: 'asc' }], select: { id: true, name: true, retiredAt: true } },
      },
    }),
    checkUserPermission(userId, workspace.id, Permission.ASSIGN_TASK),
    prisma.agentSeat.findUnique({ where: { userId }, select: { id: true } }),
  ]);
  const editable = !actorSeat && permission.hasPermission
    ? projects.filter(project => project.agentMode === 'seats' && !project.isArchived)
    : [];
  const editableIds = new Set(editable.map(project => project.id));
  const projectsById = new Map(projects.map(project => [project.id, project]));
  const seatNames = new Map(projects.flatMap(project => project.agentSeats.map(seat => [seat.id, seat.name] as const)));
  const routines = await listRoutines(prisma, projects.map(project => project.id));
  return {
    workspace,
    limits: { minMinutes: ROUTINE_MIN_MINUTES, maxMinutes: ROUTINE_MAX_MINUTES, maxDailyCap: ROUTINE_MAX_DAILY_CAP },
    projects: editable.map(({ id, slug, name, agentSeats }) => ({
      id, slug, name, seats: agentSeats.filter(seat => !seat.retiredAt).map(({ id, name }) => ({ id, name })),
    })),
    routines: routines.map(({ body, nextDueAt, ...routine }) => ({
      ...routine,
      project: projectsById.get(routine.projectId)?.name ?? null,
      seat: seatNames.get(routine.seatId) ?? null,
      body: editableIds.has(routine.projectId) ? body : null,
      nextDueAt: nextDueAt.toISOString(),
    })),
  };
}

export type RoutinesView = NonNullable<Awaited<ReturnType<typeof readRoutines>>>;

import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { createRoutine, fromCollab, listRoutines, parseBody, routineCreateSchema, routineResponse, routineScope } from '@/lib/agent-routines';

export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ workspaceId: string; projectSlug: string }> };

// GET /api/workspaces/[workspaceId]/projects/[projectSlug]/routines - the project's routines, for a member of its workspace.
export async function GET(_request: NextRequest, { params }: Params) {
  return routineResponse(async () => {
    const { projectId } = await routineScope(params, false);
    return { routines: (await listRoutines(prisma, [projectId])).map(({ projectId: _project, ...routine }) => routine) };
  });
}

// POST - save a routine for a seat of the project: refused without the assign permission or a section the Task template requires.
export async function POST(request: NextRequest, { params }: Params) {
  return routineResponse(async () => {
    fromCollab(request, true);
    const scope = await routineScope(params, true);
    return { routine: await createRoutine(scope, await parseBody(request, routineCreateSchema)) };
  }, 201);
}

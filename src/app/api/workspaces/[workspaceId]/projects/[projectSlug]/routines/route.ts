import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { createRoutine, fromCollab, listRoutines, parseBody, requireEditableRoutineProject, routineCreateSchema, routineResponse, routineScope } from '@/lib/agent-routines';

export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ workspaceId: string; projectSlug: string }> };

// GET /api/workspaces/[workspaceId]/projects/[projectSlug]/routines returns { routines } for readers of the project.
// Each routine includes body: string | null. The body is available to people who can assign issues in
// an active seats project. Other project readers receive a summary with body: null.
export async function GET(_request: NextRequest, { params }: Params) {
  return routineResponse(async () => {
    const { projectId, canEdit } = await routineScope(params, false);
    const routines = await listRoutines(prisma, [projectId]);
    return { routines: routines.map(({ projectId: _project, body, ...routine }) => ({ ...routine, body: canEdit ? body : null })) };
  });
}

// POST creates a routine in an active seats project for a person who can assign issues.
// A body missing required Task template sections returns 422 template_required with missingSections.
export async function POST(request: NextRequest, { params }: Params) {
  return routineResponse(async () => {
    fromCollab(request, true);
    const scope = await routineScope(params, true);
    requireEditableRoutineProject(scope);
    return { routine: await createRoutine(scope, await parseBody(request, routineCreateSchema)) };
  }, 201);
}

import { NextRequest } from 'next/server';
import { deleteRoutine, fromCollab, parseBody, requireEditableRoutineProject, routineResponse, routineScope, routineUpdateSchema, updateRoutine } from '@/lib/agent-routines';

export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ workspaceId: string; projectSlug: string; routineId: string }> };

// PATCH /api/workspaces/[workspaceId]/projects/[projectSlug]/routines/[routineId] returns { routine }.
// A person who can assign issues can send exactly { enabled: false } in an archived project or one
// outside seats mode. That response contains body: null. Other edits require an active seats project.
export async function PATCH(request: NextRequest, { params }: Params) {
  return routineResponse(async () => {
    fromCollab(request, true);
    const scope = await routineScope(params, true);
    const input = await parseBody(request, routineUpdateSchema);
    if (input.enabled !== false || Object.keys(input).length !== 1) requireEditableRoutineProject(scope);
    const { body, ...routine } = await updateRoutine(scope, (await params).routineId, input);
    return { routine: { ...routine, body: scope.canEdit ? body : null } };
  });
}

// DELETE removes a routine in an active seats project. The issues it made stay.
export async function DELETE(request: NextRequest, { params }: Params) {
  return routineResponse(async () => {
    fromCollab(request, false);
    const scope = await routineScope(params, true);
    requireEditableRoutineProject(scope);
    return deleteRoutine(scope, (await params).routineId);
  });
}

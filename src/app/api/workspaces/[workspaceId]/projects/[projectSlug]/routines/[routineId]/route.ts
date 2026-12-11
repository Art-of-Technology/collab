import { NextRequest } from 'next/server';
import { deleteRoutine, fromCollab, parseBody, requireEditableRoutineProject, routineResponse, routineScope, routineUpdateSchema, updateRoutine } from '@/lib/agent-routines';

export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ workspaceId: string; projectSlug: string; routineId: string }> };

// PATCH /api/workspaces/[workspaceId]/projects/[projectSlug]/routines/[routineId] - change a routine, or switch it off or on.
export async function PATCH(request: NextRequest, { params }: Params) {
  return routineResponse(async () => {
    fromCollab(request, true);
    const scope = await routineScope(params, true);
    const input = await parseBody(request, routineUpdateSchema);
    // A person who can assign issues can stop an enabled routine after its project leaves seats mode or is archived.
    if (input.enabled !== false || Object.keys(input).length !== 1) requireEditableRoutineProject(scope);
    const { body, ...routine } = await updateRoutine(scope, (await params).routineId, input);
    return { routine: { ...routine, body: scope.canEdit ? body : null } };
  });
}

// DELETE - delete a routine. The issues it made stay.
export async function DELETE(request: NextRequest, { params }: Params) {
  return routineResponse(async () => {
    fromCollab(request, false);
    return deleteRoutine(await routineScope(params, true), (await params).routineId);
  });
}

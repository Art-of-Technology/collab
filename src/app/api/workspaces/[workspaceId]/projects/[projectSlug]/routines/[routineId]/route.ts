import { NextRequest } from 'next/server';
import { deleteRoutine, fromCollab, parseBody, routineResponse, routineScope, routineUpdateSchema, updateRoutine } from '@/lib/agent-routines';

export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ workspaceId: string; projectSlug: string; routineId: string }> };

// PATCH /api/workspaces/[workspaceId]/projects/[projectSlug]/routines/[routineId] - change a routine, or switch it off or on.
export async function PATCH(request: NextRequest, { params }: Params) {
  return routineResponse(async () => {
    fromCollab(request, true);
    const scope = await routineScope(params, true);
    return { routine: await updateRoutine(scope, (await params).routineId, await parseBody(request, routineUpdateSchema)) };
  });
}

// DELETE - delete a routine. The issues it made stay.
export async function DELETE(request: NextRequest, { params }: Params) {
  return routineResponse(async () => {
    fromCollab(request, false);
    return deleteRoutine(await routineScope(params, true), (await params).routineId);
  });
}

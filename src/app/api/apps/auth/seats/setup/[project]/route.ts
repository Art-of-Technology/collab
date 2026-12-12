import { withAppAuth } from '@/lib/apps/auth-middleware';
import { handoffBody, handoffResponse } from '@/lib/agent-handoff-http';
import { HandoffError, seatSetupState, setupSchema, setupSeats } from '@/lib/agent-seat-setup';

type Params = { params: Promise<{ project: string }> };

// GET /api/apps/auth/seats/setup/:project - what giving this project its seats would do. It changes nothing.
export const GET = withAppAuth(async (request, context, { params }: Params) =>
  handoffResponse(async () => {
    const query = new URL(request.url).searchParams;
    let carryOver;
    if (query.has('carryOver')) {
      try { carryOver = JSON.parse(query.get('carryOver')!); }
      catch { throw new HandoffError('invalid_request', 'carryOver must be a JSON array'); }
    }
    const input = setupSchema.parse({ projects: query.getAll('project'), roles: query.has('role') ? query.getAll('role') : undefined,
      carryOver });
    return seatSetupState(context, (await params).project, input);
  }), { requiredScopes: ['workspace:read'] });

// POST - create the missing seats for the runner, switch the project to seats and carry the chosen claims over.
export const POST = withAppAuth(async (request, context, { params }: Params) =>
  handoffResponse(async () => setupSeats(context, (await params).project, setupSchema.parse(await handoffBody(request)))),
  { requiredScopes: ['workspace:write'] });

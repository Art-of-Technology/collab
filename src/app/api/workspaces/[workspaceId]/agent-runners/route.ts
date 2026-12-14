import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getServerSession } from '@/lib/request-session';
import { authOptions } from '@/lib/auth-options';
import { HandoffError, admitRunner, listRunners } from '@/lib/agent-runners';

export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'no-store' };
const code = z.string().trim().min(8).max(32);
const bodySchema = z.union([
  z.object({ code, kind: z.literal('person').optional(), ownerId: z.string().min(1).max(128).nullable().optional() }).strict(),
  z.object({ code, kind: z.literal('company'), trial: z.object({ seatId: z.string() }).strict().optional() }).strict(),
]);

// Runners are connected and removed by a signed-in person only: no agent token reaches these routes.

// GET /api/workspaces/[workspaceId]/agent-runners - visible personal and company runners. Trial seat IDs require `companyRunners.manage`.
export async function GET(_request: NextRequest, { params }: { params: Promise<{ workspaceId: string }> }) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: noStore });
  const view = await listRunners((await params).workspaceId, session.user.id);
  return view ? NextResponse.json(view, { headers: noStore }) : NextResponse.json({ error: 'Workspace not found' }, { status: 404, headers: noStore });
}

// POST /api/workspaces/[workspaceId]/agent-runners - connect a personal runner for the caller or `ownerId`, or a company runner with an optional trial seat.
export async function POST(request: NextRequest, { params }: { params: Promise<{ workspaceId: string }> }) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: noStore });
  // The machine showing the code gets access to eligible seats. Require JSON from Collab's own page because
  // another site can post a form or plain text with the person's session.
  if (request.headers.get('origin') !== new URL(process.env.NEXTAUTH_URL || request.url).origin || !request.headers.get('content-type')?.startsWith('application/json')) {
    return NextResponse.json({ error: 'A runner is connected from Collab itself', code: 'same_origin' }, { status: 403, headers: noStore });
  }
  const body = bodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return NextResponse.json({ error: 'Invalid request' }, { status: 400, headers: noStore });
  try {
    return NextResponse.json(await admitRunner({ workspaceId: (await params).workspaceId, actorId: session.user.id, ...body.data }), { status: 201, headers: noStore });
  } catch (error) {
    if (error instanceof HandoffError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status, headers: noStore });
    throw error;
  }
}

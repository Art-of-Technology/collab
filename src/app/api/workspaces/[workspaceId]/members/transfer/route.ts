import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { getCurrentUser } from '@/lib/session';
import { resolveWorkspaceSlug } from '@/lib/slug-resolvers';
import { getWorkspaceAuthority, levelOfRole, may } from '@/lib/workspace-authority';
import { transferWorkspace } from '@/lib/workspace-transfer';

type Context = { params: Promise<{ workspaceId: string }> };

function json(body: object, status = 200) {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

async function resolveActor({ params }: Context) {
  const user = await getCurrentUser();
  if (!user) return { error: json({ error: 'Unauthorized' }, 401) };

  const workspaceId = await resolveWorkspaceSlug((await params).workspaceId);
  if (!workspaceId) return { error: json({ error: 'Workspace not found' }, 404) };
  return { actorId: user.id, workspaceId };
}

function validField(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
}

export async function POST(request: NextRequest, context: Context) {
  const actor = await resolveActor(context);
  if (actor.error) return actor.error;
  const { actorId, workspaceId } = actor;
  const authority = await getWorkspaceAuthority(actorId, workspaceId);
  if (!may(authority, 'workspace.transfer')) return json({ error: 'Access denied' }, 403);

  const body = await request.json().catch(() => null);
  if (!validField(body?.recipientId) || !validField(body?.workspaceName)) {
    return json({ error: 'Recipient and workspace name are required' }, 400);
  }

  // Preserve the exact typed name. The transaction checks it and authority again under lock.
  const result = await transferWorkspace({
    actorId, workspaceId, recipientId: body.recipientId, workspaceName: body.workspaceName,
  });
  switch (result) {
    case 'transferred': return json({ transferred: true });
    case 'forbidden': return json({ error: 'Access denied' }, 403);
    case 'invalid': return json({ error: 'Invalid recipient' }, 400);
    case 'conflict': return json({ error: 'Refresh the workspace and try again' }, 409);
  }
}

const rank = { OWNER: 2, ADMIN: 1, STANDARD: 0 };

export async function GET(_request: NextRequest, context: Context) {
  const actor = await resolveActor(context);
  if (actor.error) return actor.error;
  const { actorId, workspaceId } = actor;

  const data = await prisma.$transaction(async tx => {
    const authority = await getWorkspaceAuthority(actorId, workspaceId, tx);
    if (authority?.level !== 'PRIMARY_OWNER' && authority?.level !== 'OWNER') return null;

    const transfers = await tx.workspaceTransfer.findMany({
      where: { workspaceId },
      orderBy: { createdAt: 'desc' },
      select: { previousOwnerId: true, newOwnerId: true, createdAt: true },
    });
    const ids = new Set(transfers.flatMap(row => [row.previousOwnerId, row.newOwnerId]));
    const users = await tx.user.findMany({
      where: { id: { in: [...ids] } },
      select: { id: true, name: true },
    });
    const names = new Map(users.map(user => [user.id, user.name]));
    const history = transfers.map(({ previousOwnerId, newOwnerId, createdAt }) => ({
      previousOwnerId, newOwnerId,
      previousName: names.get(previousOwnerId) || previousOwnerId,
      newName: names.get(newOwnerId) || newOwnerId,
      createdAt: createdAt.toISOString(),
    }));

    if (!may(authority, 'workspace.transfer')) return { history, candidates: [] };
    const members = await tx.workspaceMember.findMany({
      where: {
        workspaceId, status: true, userId: { not: actorId },
        user: { agentSeat: null, email: { not: null }, NOT: { email: '' } },
      },
      select: { userId: true, role: true, user: { select: { name: true } } },
      orderBy: { userId: 'asc' },
    });
    const candidates = members.map(({ userId, role, user }) => ({
      userId, name: user.name || userId, level: levelOfRole(role),
    })).sort((a, b) => rank[b.level] - rank[a.level]);
    return { history, candidates };
  }, { isolationLevel: 'RepeatableRead' });

  return data ? json(data) : json({ error: 'Access denied' }, 403);
}

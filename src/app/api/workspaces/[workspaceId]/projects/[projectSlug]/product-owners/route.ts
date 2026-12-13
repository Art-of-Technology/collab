import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getServerSession } from '@/lib/request-session';
import { authOptions } from '@/lib/auth-options';
import { prisma } from '@/lib/prisma';
import { resolveWorkspaceSlug } from '@/lib/slug-resolvers';
import { getWorkspaceAuthority, may } from '@/lib/workspace-authority';
import { PERSON } from '@/lib/agent-stop-boundary';
import { productOwnersOf } from '@/lib/product-owners';

export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ workspaceId: string; projectSlug: string }> };
const selection = z.object({ userIds: z.array(z.string().min(1)) }).strict();
const reply = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

async function settings({ params }: Params, update?: NextRequest) {
  const actorId = (await getServerSession(authOptions))?.user?.id;
  if (!actorId) return reply({ error: 'Unauthorized' }, 401);
  const { workspaceId: slugOrId, projectSlug } = await params;
  const workspaceId = await resolveWorkspaceSlug(slugOrId);
  if (!workspaceId) return reply({ error: 'Forbidden' }, 403);
  const body = update && selection.safeParse(await update.json().catch(() => null));

  return prisma.$transaction(async tx => {
    const authority = await getWorkspaceAuthority(actorId, workspaceId, tx);
    if (!may(authority, 'members.manage')) return reply({ error: 'Forbidden' }, 403);
    if (body && !body.success) return reply({ error: 'Invalid request' }, 400);

    // Serialize replacements so two saves cannot combine into a third selection.
    const [project] = update
      ? await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM "Project" WHERE "workspaceId" = ${workspaceId} AND slug = ${projectSlug} FOR UPDATE`
      : await tx.project.findMany({ where: { workspaceId, slug: projectSlug }, select: { id: true } });
    if (!project) return reply({ error: 'Project not found' }, 404);
    const projectId = project.id;
    const members = await tx.workspaceMember.findMany({
      where: { workspaceId, status: true, user: PERSON },
      select: { userId: true, displayName: true, user: { select: { name: true, email: true } } },
      orderBy: { userId: 'asc' },
    });
    const counts = new Map<string, number>();
    const candidates = members.map(({ userId, displayName, user }) => {
      const name = displayName?.trim() || user.name?.trim() || user.email || userId;
      const key = name.toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return { id: userId, name, key, identifier: user.email || userId };
    });
    const people = candidates.map(({ id, name, key, identifier }) => ({
      id, name: counts.get(key) === 1 ? name : `${name} (${identifier})`,
    })).sort((a, b) => a.name.localeCompare(b.name));

    if (body) {
      const userIds = [...new Set(body.data.userIds)];
      const eligible = new Set(people.map(person => person.id));
      if (userIds.some(id => !eligible.has(id))) {
        return reply({ error: 'Choose active workspace members only. Reload to refresh the list.' }, 400);
      }
      await tx.projectProductOwner.deleteMany({ where: { projectId, userId: { notIn: userIds } } });
      if (userIds.length) {
        await tx.projectProductOwner.createMany({
          data: userIds.map(userId => ({ projectId, userId, addedById: actorId })),
          skipDuplicates: true,
        });
      }
    }
    const owners = await productOwnersOf(tx, [projectId]);
    return reply({ people, userIds: owners.get(projectId) });
  });
}

export function GET(_request: NextRequest, context: Params) {
  return settings(context);
}

export function PATCH(request: NextRequest, context: Params) {
  return settings(context, request);
}

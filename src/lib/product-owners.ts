import type { Prisma } from '@prisma/client';

/** Recheck membership in each project's own workspace, including for multi-workspace inboxes. */
export async function productOwnersOf(db: Pick<Prisma.TransactionClient, '$queryRaw'>, projectIds: readonly string[]) {
  const owners = new Map<string, string[]>(projectIds.map(id => [id, []]));
  if (!owners.size) return owners;

  const rows = await db.$queryRaw<{ projectId: string; userId: string }[]>`
    SELECT DISTINCT po."projectId", po."userId"
    FROM "ProjectProductOwner" po
    JOIN "Project" p ON p.id = po."projectId"
    JOIN "User" u ON u.id = po."userId" AND u.email IS NOT NULL
    JOIN "WorkspaceMember" m ON m."workspaceId" = p."workspaceId" AND m."userId" = po."userId"
    WHERE po."projectId" = ANY(${projectIds}) AND m.status
      AND NOT EXISTS (SELECT 1 FROM "AgentSeat" s WHERE s."userId" = po."userId")
    ORDER BY po."projectId", po."userId"
  `;
  for (const { projectId, userId } of rows) owners.get(projectId)!.push(userId);
  return owners;
}

import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { postWorkspaceAccessWhere } from '@/lib/post-access';
import { getWorkspaceAuthority, levelOfRole, may, mayActOn } from '@/lib/workspace-authority';

class MembershipReplaced extends Error {}

// A concurrent insert or delete-and-recreate can make a new row visible after
// FOR UPDATE took its snapshot. Start over in lock order before using that row.
export async function memberTransaction<T>(run: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await prisma.$transaction(run);
    } catch (error) {
      if (!(error instanceof MembershipReplaced) || attempt >= 2) throw error;
    }
  }
}

// Take both rows in the same order even when two members act on each other. Ownership
// transfers must synchronize on both outgoing and incoming memberships, even for Owners.
// Read ownerId and ranks in subsequent statements so they include the preceding commit.
export async function lockWorkspaceMembers(
  tx: Prisma.TransactionClient, workspaceId: string, actorId: string,
  target: { memberId: string } | { userId: string },
) {
  const memberId = 'memberId' in target ? target.memberId : null;
  const userId = 'userId' in target ? target.userId : null;
  const locked = await tx.$queryRaw<{ userId: string }[]>`SELECT "userId" FROM "WorkspaceMember"
    WHERE "workspaceId" = ${workspaceId}
      AND ("userId" = ${actorId} OR "userId" = ${userId} OR "id" = ${memberId})
    ORDER BY "userId" FOR UPDATE`;

  // The workspace/user pair is unique, and a locked row cannot be replaced until commit.
  function requireLocked(id: string) {
    if (!locked.some(row => row.userId === id)) throw new MembershipReplaced('Membership changed during authorization');
  }
  const actor = await getWorkspaceAuthority(actorId, workspaceId, tx);
  if (actor?.role != null) requireLocked(actorId);
  return { actor, requireLocked };
}

export async function checkMemberStatusChange(
  tx: Prisma.TransactionClient, workspaceId: string, actorId: string, memberId: string,
) {
  const { actor, requireLocked } = await lockWorkspaceMembers(tx, workspaceId, actorId, { memberId });
  const workspace = await tx.workspace.findUnique({ where: { id: workspaceId }, select: { ownerId: true } });
  if (!workspace) return { status: 404, error: 'Workspace not found' };
  if (!may(actor, 'members.manage')) {
    return { status: 403, error: 'Only workspace owners and admins can update member status' };
  }
  const member = await tx.workspaceMember.findFirst({
    where: { id: memberId, workspaceId },
    include: { user: { select: { email: true } } },
  });
  if (!member) return { status: 404, error: 'Member not found' };
  requireLocked(member.userId);
  if (!member.user.email) return { status: 409, error: 'Agents are managed on the Agent tokens page' };

  // A platform admin at Admin level or above can switch anyone except the primary owner.
  const target = { userId: member.userId, level: levelOfRole(member.role) };
  if (workspace.ownerId === member.userId || (!actor?.platformAdmin && !mayActOn(actor, target, { holdsChangeRoles: false }))) {
    return { status: 403, error: 'You can only switch on or off members below your own level' };
  }
  return null;
}

export type MembershipChange = 'changed' | 'unchanged' | 'not_found' | 'owner' | 'agent' | 'rank';

/**
 * Make a person a member of a workspace without an invitation, or switch them off there.
 * The caller checks that the actor may manage members in that workspace.
 */
export async function setWorkspaceMembership(input: {
  actorId: string; workspaceId: string; userId: string; active: boolean;
}): Promise<MembershipChange> {
  try {
    return await memberTransaction<MembershipChange>(async tx => {
      const key = { userId: input.userId, workspaceId: input.workspaceId };
      const { actor, requireLocked } = await lockWorkspaceMembers(tx, input.workspaceId, input.actorId, { userId: input.userId });
      const [workspace, user] = await Promise.all([
        tx.workspace.findUnique({ where: { id: input.workspaceId }, select: { ownerId: true } }),
        tx.user.findUnique({ where: { id: input.userId }, select: { email: true } }),
      ]);
      if (!workspace || !user) return 'not_found';
      const member = await tx.workspaceMember.findUnique({ where: { userId_workspaceId: key }, select: { status: true, role: true } });
      if (member) requireLocked(input.userId);
      // Someone new to the workspace must be a person the actor already works with; a stranger needs an
      // invitation they accept, and reads the same as an account that does not exist.
      if (!member && !actor?.platformAdmin && !await tx.workspace.findFirst({
        where: { AND: [postWorkspaceAccessWhere(input.actorId), postWorkspaceAccessWhere(input.userId)] }, select: { id: true },
      })) return 'not_found';
      // An account with no email is an agent token's service account: the Agent tokens page has its own rules for those.
      if (!user.email) return 'agent';
      // The owner is in the workspace through ownership, not through a membership that could be switched.
      if (workspace.ownerId === input.userId) return 'owner';
      // The rank rule; someone new joins as a standard role. A platform admin, member or not, keeps the answer this path gave before it.
      const target = { userId: input.userId, level: member ? levelOfRole(member.role) : 'STANDARD' as const };
      if (!actor?.platformAdmin && !mayActOn(actor, target, { holdsChangeRoles: false })) return 'rank';
      if (!!member?.status === input.active) return 'unchanged';
      if (input.active) {
        // A new row is created, never upserted: if another request adds the same person first, this one fails on
        // the unique key instead of recording a change it did not make.
        if (member) await tx.workspaceMember.update({ where: { userId_workspaceId: key }, data: { status: true } });
        else await tx.workspaceMember.create({ data: { ...key, role: 'MEMBER' } });
      } else {
        await tx.workspaceMember.update({ where: { userId_workspaceId: key }, data: { status: false } });
      }
      await tx.appAuditLog.create({ data: {
        workspaceId: input.workspaceId, actorId: input.actorId,
        action: input.active ? 'workspace_member.added' : 'workspace_member.switched_off',
        details: { userId: input.userId },
      } });
      return 'changed';
    });
  } catch (error) {
    // Lost the race to add the same person: they are in, and this request changed nothing.
    if ((error as { code?: string } | null)?.code === 'P2002') return 'unchanged';
    throw error;
  }
}

export type WorkspaceSwitchState = 'owner' | 'on' | 'off';

/** A person's place in each of the given workspaces, for the switches of the user workspaces screens. */
export async function membershipRows(userId: string, workspaces: { id: string; name: string; slug: string; ownerId: string }[]) {
  const active = new Set((await prisma.workspaceMember.findMany({
    where: { userId, status: true, workspaceId: { in: workspaces.map(row => row.id) } }, select: { workspaceId: true },
  })).map(row => row.workspaceId));
  return workspaces.map(({ id, name, slug, ownerId }) => {
    const state: WorkspaceSwitchState = ownerId === userId ? 'owner' : active.has(id) ? 'on' : 'off';
    return { id, name, slug, state };
  });
}

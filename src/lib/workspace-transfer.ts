import { writeTransferNotices } from '@/lib/notification-workspace-transfer';
import { may } from '@/lib/workspace-authority';
import { lockWorkspaceMembers, memberTransaction } from '@/lib/workspace-membership';

type TransferResult = 'transferred' | 'forbidden' | 'invalid' | 'conflict';

export async function transferWorkspace({ workspaceId, actorId, recipientId, workspaceName }: {
  workspaceId: string; actorId: string; recipientId: string; workspaceName: string;
}): Promise<TransferResult> {
  return memberTransaction<TransferResult>(async tx => {
    // This reads getWorkspaceAuthority on tx after taking both membership locks.
    const { actor, requireLocked } = await lockWorkspaceMembers(tx, workspaceId, actorId, { userId: recipientId });
    if (!may(actor, 'workspace.transfer')) return 'forbidden';
    if (recipientId === actorId) return 'invalid';

    const recipientKey = { userId: recipientId, workspaceId };
    const recipient = await tx.workspaceMember.findUnique({
      where: { userId_workspaceId: recipientKey },
      select: { status: true, user: { select: { name: true, email: true, agentSeat: { select: { id: true } } } } },
    });
    if (!recipient?.status || !recipient.user.email || recipient.user.agentSeat) return 'invalid';
    requireLocked(recipientId);

    // The outgoing owner may have no membership to synchronize competing confirmations on.
    // Agent handoffs can hold a shared workspace lock while waiting for these members.
    // Bound only the conditional write's wait so we can release the members for them.
    await tx.$executeRaw`SET LOCAL lock_timeout = '250ms'`;
    const changed = await tx.$executeRaw`UPDATE "Workspace"
      SET "ownerId" = ${recipientId}, "updatedAt" = clock_timestamp()
      WHERE id = ${workspaceId} AND "ownerId" = ${actorId} AND name = ${workspaceName}`;
    if (!changed) return 'conflict';
    await tx.$executeRaw`SET LOCAL lock_timeout = DEFAULT`;

    const owner = { role: 'OWNER', status: true };
    const senderKey = { userId: actorId, workspaceId };
    const sender = await tx.workspaceMember.upsert({
      where: { userId_workspaceId: senderKey },
      create: { ...senderKey, ...owner },
      update: owner,
      select: { user: { select: { name: true } } },
    });
    await tx.workspaceMember.update({ where: { userId_workspaceId: recipientKey }, data: owner });
    await tx.workspaceTransfer.create({ data: { workspaceId, previousOwnerId: actorId, newOwnerId: recipientId } });

    const owners = await tx.workspaceMember.findMany({
      where: { workspaceId, status: true, role: { equals: 'OWNER', mode: 'insensitive' } },
      select: { userId: true },
    });
    await writeTransferNotices(tx, {
      workspaceName, senderId: actorId, senderName: sender.user.name || 'Someone',
      recipientId, recipientName: recipient.user.name || 'a member',
      ownerIds: owners.map(row => row.userId),
    });
    return 'transferred';
  }).catch((error: unknown) => {
    // Raw queries preserve PostgreSQL's lock timeout code after rollback.
    const failure = error as { code?: string; meta?: { code?: string } };
    if (failure?.code === 'P2010' && failure.meta?.code === '55P03') return 'conflict' as const;
    throw error;
  });
}

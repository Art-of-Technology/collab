import type { Prisma } from '@prisma/client';

interface TransferNoticeInput {
  workspaceName: string;
  senderId: string;
  senderName: string;
  recipientId: string;
  recipientName: string;
  ownerIds: string[];
}

/** The caller supplies the active Owners after the transfer, including both participants. */
export async function writeTransferNotices(
  tx: Prisma.TransactionClient,
  { workspaceName, senderId, senderName, recipientId, recipientName, ownerIds }: TransferNoticeInput,
): Promise<void> {
  await tx.notification.createMany({
    data: Array.from(new Set(ownerIds), userId => ({
      userId,
      senderId,
      type: 'WORKSPACE_TRANSFER',
      content: `${senderName} made ${userId === recipientId ? 'you' : recipientName} the primary owner of ${workspaceName}`,
    })),
  });
}

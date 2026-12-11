import { NextRequest, NextResponse } from 'next/server';
import { Prisma } from '@prisma/client';
import { withAppAuth, AppAuthContext } from '@/lib/apps/auth-middleware';
import { HandoffError, lockSeatWrite, seatWriteGuard } from '@/lib/agent-seats';
import { prisma } from '@/lib/prisma';
import { changeIssueTrash, IssueTrashError } from '@/lib/issue-trash';
import { issueTrashErrorResponse } from '@/lib/issue-trash-response';

export const POST = withAppAuth(async (request: NextRequest, context: AppAuthContext,
  { params }: { params: Promise<{ issueIdOrKey: string }> }) => {
  try {
    const projectId = new URL(request.url).searchParams.get('projectId');
    if (!projectId) throw new IssueTrashError(400, 'Project is required');
    await seatWriteGuard(prisma, context, projectId);
    // The seat rule again, decided with the write on the issue as it is now (CLB-961), as for a delete.
    return NextResponse.json(await changeIssueTrash({ idOrKey: (await params).issueIdOrKey,
      workspaceId: context.workspace.id, projectId, action: 'RESTORED', guard: (tx, issue) => lockSeatWrite(tx, context, { issueId: issue.id }),
      actor: { userId: context.user.id, client: 'app', appId: context.app.id, installationId: context.installation.id } }));
  } catch (error) {
    if (error instanceof HandoffError) return NextResponse.json({ error: error.code, error_description: error.message }, { status: error.status });
    // A lost race reported by the seat check's row lock, as in DELETE.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2010' && error.meta?.code === '40001') {
      return NextResponse.json({ error: 'issue_conflict', error_description: 'Issue changed; reload and retry' }, { status: 409 });
    }
    return issueTrashErrorResponse(error, 'app');
  }
}, { requiredScopes: ['issues:write'], seatWrites: true });

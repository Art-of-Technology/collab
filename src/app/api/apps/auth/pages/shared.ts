import type { Prisma } from '@prisma/client';
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { type AppAuthContext, contextHasScope } from '@/lib/apps/auth-middleware';
import { HandoffError, lockSeatWrite, seatWriteGuard } from '@/lib/agent-seats';
import { tokenIssueReadWhere } from '@/lib/issue-finder';
import { assertLegacyIssueWriteAllowed, ForgeProjectWriteError } from '@/lib/forge/legacy-write-guard';
import { HostedPageError, hostedPageErrorResponse, type PageView } from '@/lib/hosted-pages';
import { MAX_PAGE_BYTES } from '@/lib/hosted-page-html';

export async function payload(request: Request) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HostedPageError(400, 'invalid_request');
  const value = body.contentBase64;
  if (typeof value !== 'string') throw new HostedPageError(400, 'invalid_base64');
  if (value.length > Math.ceil(MAX_PAGE_BYTES / 3) * 4) throw new HostedPageError(413, 'too_large');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) throw new HostedPageError(400, 'invalid_base64');
  return { body: body as Record<string, unknown>, bytes };
}

export async function findIssue(context: AppAuthContext, key: string) {
  const issue = await prisma.issue.findFirst({
    where: { ...tokenIssueReadWhere(context), OR: [{ id: key }, { issueKey: key }] },
    select: { id: true, projectId: true, workspaceId: true, agentRequestRole: true, reporterId: true },
  });
  if (!issue) throw new HostedPageError(404, 'not_found');
  return issue;
}

export async function writeTarget(context: AppAuthContext, issueKey?: string, requestedProject?: string) {
  if (issueKey && !contextHasScope(context, 'issues:write')) throw new HostedPageError(403, 'insufficient_scope');
  const workspaceId = context.workspace.id;
  const userId = context.user.id;
  const seat = await prisma.agentSeat.findUnique({
    where: { userId }, select: { workspaceId: true, ownerId: true, projectId: true, retiredAt: true },
  });
  if (seat && (seat.retiredAt || seat.workspaceId !== workspaceId)) throw new HostedPageError(403, 'seat_scope');
  const issue = issueKey ? await findIssue(context, issueKey) : undefined;
  const projectId = issue?.projectId ?? requestedProject ?? seat?.projectId ?? undefined;
  if (seat && !projectId) throw new HostedPageError(403, 'seat_scope');
  if (projectId) await seatWriteGuard(prisma, context, projectId, issue);
  if (issue) await assertLegacyIssueWriteAllowed(issue.id);

  async function guard(tx: Prisma.TransactionClient) {
    if (!projectId) return;
    const locked = await lockSeatWrite(tx, context, issue
      ? { issueId: issue.id, commentOn: true } : { project: { workspaceId, projectId } });
    if (issue && (locked?.workspaceId !== workspaceId || locked.projectId !== projectId)) {
      throw new HostedPageError(409, 'issue_moved');
    }
    if (seat) {
      const current = await tx.agentSeat.findUnique({ where: { userId }, select: { ownerId: true } });
      if (!current || current.ownerId !== seat.ownerId) throw new HostedPageError(409, 'seat_changed');
    }
  }
  return { seat, workspaceId, projectId, issueId: issue?.id, guard };
}

export function published(request: Request, context: AppAuthContext, result: { page: PageView; warnings: string[] }, status: number) {
  const url = new URL('/' + encodeURIComponent(context.workspace.slug) + '/pages/' + result.page.id, request.url);
  return NextResponse.json({ ...result, url: url.href }, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

export function failure(error: unknown) {
  if (error instanceof HandoffError) return NextResponse.json({ error: error.code, error_description: error.message }, { status: error.status });
  if (error instanceof ForgeProjectWriteError) return NextResponse.json({ error: 'forge_connected_project' }, { status: 409 });
  const response = hostedPageErrorResponse(error);
  return new NextResponse(response.body, { status: response.status, headers: response.headers });
}

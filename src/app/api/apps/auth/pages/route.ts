import { NextResponse } from 'next/server';
import { withAppAuth } from '@/lib/apps/auth-middleware';
import { mediaUploadRateLimit, withRateLimit } from '@/lib/rate-limit';
import { HostedPageError, listPages, publishPage } from '@/lib/hosted-pages';
import { failure, findIssue, payload, published, writeTarget } from './shared';

function filters(issue: unknown, projectId: unknown) {
  if ((issue !== undefined && (typeof issue !== 'string' || !issue.trim()))
    || (projectId !== undefined && (typeof projectId !== 'string' || !projectId.trim()))
    || (issue && projectId)) throw new HostedPageError(400, 'invalid_request');
  return { issue, projectId };
}

export const POST = withRateLimit(withAppAuth(async (request, context) => {
  try {
    const { bytes, body } = await payload(request);
    const { issue, projectId } = filters(body.issue, body.projectId);
    const target = await writeTarget(context, issue, projectId);
    if (target.seat && !target.seat.ownerId && body.visibility !== 'workspace') {
      throw new HostedPageError(400, 'page_needs_owner');
    }
    const result = await publishPage(context.user.id, {
      workspaceId: target.workspaceId, projectId: target.projectId, issueId: target.issueId,
      ownerId: target.seat?.ownerId ?? context.user.id, bytes,
      title: body.title, visibility: body.visibility, shareWith: body.shareWith,
    }, target.guard);
    return published(request, context, result, 201);
  } catch (error) { return failure(error); }
}, { requiredScopes: ['context:write'], seatWrites: true }), mediaUploadRateLimit);

export const GET = withAppAuth(async (request, context) => {
  try {
    const query = new URL(request.url).searchParams;
    const { issue, projectId } = filters(query.get('issue') ?? undefined, query.get('projectId') ?? undefined);
    const issueId = issue ? (await findIssue(context, issue)).id : undefined;
    const result = await listPages(context.user.id, {
      workspaceId: context.workspace.id, issueId, projectId, limit: query.get('limit'), cursor: query.get('cursor'),
    });
    return NextResponse.json(result);
  } catch (error) { return failure(error); }
}, { requiredScopes: ['context:read'] });

import { NextResponse } from 'next/server';
import { withAppAuth } from '@/lib/apps/auth-middleware';
import { mediaUploadRateLimit, withRateLimit } from '@/lib/rate-limit';
import { HostedPageError, readPage, replacePageContent } from '@/lib/hosted-pages';
import { failure, payload, published, writeTarget } from '../shared';

type Params = { params: Promise<{ id: string }> };

export const GET = withAppAuth(async (_, context, { params }: Params) => {
  try {
    const page = await readPage(context.user.id, (await params).id, context.workspace.id);
    return NextResponse.json({ page });
  } catch (error) { return failure(error); }
}, { requiredScopes: ['context:read'] });

export const PUT = withRateLimit(withAppAuth(async (request, context, { params }: Params) => {
  try {
    const { id } = await params;
    const userId = context.user.id;
    const page = await readPage(userId, id, context.workspace.id);
    if (userId !== page.ownerId && userId !== page.createdById) throw new HostedPageError(404, 'not_found');
    const target = await writeTarget(context, page.issueId ?? undefined, page.projectId ?? undefined);
    if (page.issueId && target.projectId !== page.projectId) throw new HostedPageError(409, 'issue_moved');
    const { bytes } = await payload(request);
    const result = await replacePageContent(userId, id, bytes, context.workspace.id, target.guard);
    return published(request, context, result, 200);
  } catch (error) { return failure(error); }
}, { requiredScopes: ['context:write'], seatWrites: true }), mediaUploadRateLimit);

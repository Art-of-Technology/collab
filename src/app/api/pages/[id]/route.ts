import { HostedPageError, readPage, trashPage, updatePage } from '@/lib/hosted-pages';
import { withReader, type PageParams } from '../session';

export function GET(_: Request, { params }: PageParams) {
  return withReader(async userId => Response.json({ page: await readPage(userId, (await params).id) }));
}

export function PATCH(request: Request, { params }: PageParams) {
  return withReader(async userId => {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HostedPageError(400, 'invalid_request');
    return Response.json({ page: await updatePage(userId, (await params).id, body) });
  });
}

export function DELETE(_: Request, { params }: PageParams) {
  return withReader(async userId => {
    await trashPage(userId, (await params).id);
    return new Response(null, { status: 204 });
  });
}

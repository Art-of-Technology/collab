import { HostedPageError, pageViewerUrl, readPage, readPageBytes } from '@/lib/hosted-pages';
import { pageContentHeaders } from '@/lib/hosted-page-headers';
import { prisma } from '@/lib/prisma';
import { withReader, type PageParams } from '../../session';

export function GET(request: Request, { params }: PageParams) {
  return withReader(async userId => {
    const { id } = await params;
    const destination = request.headers.get('sec-fetch-dest');
    if (destination === 'document') {
      const page = await readPage(userId, id);
      const workspace = await prisma.workspace.findUnique({ where: { id: page.workspaceId }, select: { slug: true } });
      if (!workspace) throw new HostedPageError(404, 'not_found');
      return Response.redirect(pageViewerUrl(request, workspace.slug, id), 303);
    }
    if (destination !== 'iframe') throw new HostedPageError(403, 'forbidden');
    const { body } = await readPageBytes(userId, id, new URL(request.url).searchParams.get('version'));
    return new Response(body, { headers: pageContentHeaders() });
  });
}

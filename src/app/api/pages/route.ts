import { listPages } from '@/lib/hosted-pages';
import { withReader } from './session';

export function GET(request: Request) {
  return withReader(async userId => {
    const query = new URL(request.url).searchParams;
    const pages = await listPages(userId, {
      workspaceId: query.get('workspaceId') ?? '',
      projectId: query.get('projectId') ?? undefined,
      issueId: query.get('issueId') ?? undefined,
    });
    return Response.json({ pages });
  });
}

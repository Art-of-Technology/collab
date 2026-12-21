import { getServerSession } from '@/lib/request-session';
import { authOptions } from '@/lib/auth-options';
import { hostedPageErrorResponse } from '@/lib/hosted-pages';

export type PageParams = { params: Promise<{ id: string }> };

export async function withReader(handler: (userId: string) => Promise<Response>) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  try {
    return await handler(session.user.id);
  } catch (error) {
    return hostedPageErrorResponse(error);
  }
}

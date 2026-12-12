import { NextRequest, NextResponse } from 'next/server';
import { authenticateAppRequest, createAuthErrorResponse } from '@/lib/apps/auth-middleware';
import { agentContextFailure } from '@/lib/agent-context-folders';
import { downloadHeaders, readContextFileBytes } from '@/lib/context-files';

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  // Authenticate directly so the download always uses the workspace the token was issued for.
  const auth = await authenticateAppRequest(request, { requiredScopes: ['context:read'] });
  if (!auth.success) return createAuthErrorResponse(auth.error!);

  try {
    const { user, workspace } = auth.context!;
    const { id } = await params;
    const { file, body } = await readContextFileBytes(user.id, id, workspace.id);
    return new NextResponse(body, { headers: downloadHeaders(file) });
  } catch (error) {
    const failure = agentContextFailure(error);
    return NextResponse.json(failure.body, { status: failure.status });
  }
}

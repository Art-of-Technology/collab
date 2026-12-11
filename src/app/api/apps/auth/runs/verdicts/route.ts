import { withAppAuth } from '@/lib/apps/auth-middleware';
import { handoffResponse } from '@/lib/agent-handoff-http';
import { verdictQuerySchema, verdictsFor } from '@/lib/agent-runs';

// GET /api/apps/auth/runs/verdicts?repository=OWNER/NAME&commit=FULL_HASH (or &pullRequest=NUMBER) - the review and
// security verdicts that name a commit or pull request of a repository connected to the token's workspace (CLB-1306).
export const GET = withAppAuth(async (request, context) => handoffResponse(async () =>
  verdictsFor(context, verdictQuerySchema.parse(Object.fromEntries(new URL(request.url).searchParams)))), { requiredScopes: ['issues:read'] });

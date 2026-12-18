import { effectiveAppScopes } from '@/lib/oauth-scopes';
import { postWorkspaceAccessWhere } from "@/lib/post-access";
import { authErrorDiagnostics } from '@/lib/auth-error-diagnostics';
/**
 * OAuth Authentication Middleware for Third-Party App API Access
 * 
 * This middleware validates OAuth access tokens and extracts app installation
 * context for API requests from third-party applications.
 */

import { createHash } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { decryptToken, getEncryptionKey } from '@/lib/apps/crypto';
import { hasScope, hasAllScopes, hasAnyScope, normalizeScopes } from '@/lib/oauth-scopes';

import { prisma } from '@/lib/prisma';

export interface AppAuthContext {
  installation: {
    id: string;
    appId: string;
    workspaceId: string;
    userId: string;
    scopes: string[];
    status: string;
  };
  app: {
    id: string;
    slug: string;
    name: string;
    status: string;
  };
  workspace: {
    id: string;
    slug: string;
    name: string;
  };
  user: {
    id: string;
    email: string | null;
    name: string | null;
  };
  token: {
    type: 'access_token';
    runnerId: string | null;
    scopes: string[];
    expiresAt: Date | null;
  };
}

export interface AuthMiddlewareOptions {
  requiredScopes?: string | string[];
  /**
   * How to evaluate required scopes:
   * - 'all' (default): Token must have ALL listed scopes
   * - 'any': Token must have at least ONE of the listed scopes
   */
  scopeMode?: 'all' | 'any';
  allowExpired?: boolean;
  /**
   * A seat token is refused every request that is not a GET unless the route sets this. A route that sets it
   * limits the seat to its own project with seatWriteGuard (src/lib/agent-seats.ts).
   */
  seatWrites?: boolean;
}

export interface AuthMiddlewareResult {
  success: boolean;
  context?: AppAuthContext;
  error?: {
    code: string;
    message: string;
    statusCode: number;
  };
}

function authenticationError(error: unknown): NonNullable<AuthMiddlewareResult['error']> {
  const { code, name, transient: unavailable } = authErrorDiagnostics(error);
  console.error(unavailable ? 'App authentication temporarily unavailable' : 'App authentication error', name, code || 'unknown');
  return {
    code: unavailable ? 'temporarily_unavailable' : 'server_error',
    message: unavailable ? 'Authentication is temporarily unavailable' : 'Internal server error during authentication',
    statusCode: unavailable ? 503 : 500
  };
}

/**
 * Extract and validate OAuth access token from request
 */
export async function authenticateAppRequest(
  request: NextRequest,
  options: AuthMiddlewareOptions = {}
): Promise<AuthMiddlewareResult> {
  const { requiredScopes = [], scopeMode = 'all', allowExpired = false } = options;

  try {
    // Extract Bearer token from Authorization header
    const authHeader = request.headers.get('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return {
        success: false,
        error: {
          code: 'missing_token',
          message: 'Missing or invalid Authorization header. Expected: Bearer <token>',
          statusCode: 401
        }
      };
    }

    const token = authHeader.substring(7); // Remove 'Bearer ' prefix
    if (!token) {
      return {
        success: false,
        error: {
          code: 'missing_token',
          message: 'Access token is required',
          statusCode: 401
        }
      };
    }

    // Find the installation with this access token
    const installation = await findInstallationByAccessToken(token);
    if (!installation || !installation.installedBy) {
      return {
        success: false,
        error: {
          code: 'invalid_token',
          message: 'Invalid or expired access token',
          statusCode: 401
        }
      };
    }

    // Check if token has expired (unless explicitly allowed)
    if (!allowExpired && installation.tokenExpiresAt && installation.tokenExpiresAt < new Date()) {
      return {
        success: false,
        error: {
          code: 'token_expired',
          message: 'Access token has expired',
          statusCode: 401
        }
      };
    }

    // For system app tokens, we skip the installation status check
    // since they don't have real installations
    const isSystemAppToken = (installation as any).isSystemAppToken === true;

    // Check if installation is active (skip for system app tokens)
    if (!isSystemAppToken && installation.status !== 'ACTIVE') {
      return {
        success: false,
        error: {
          code: 'installation_inactive',
          message: 'App installation is not active',
          statusCode: 403
        }
      };
    }

    // Check if app is published
    if (installation.app.status !== 'PUBLISHED') {
      return {
        success: false,
        error: {
          code: 'app_inactive',
          message: 'App is not active',
          statusCode: 403
        }
      };
    }

    // Validate required scopes
    const normalizedRequired = normalizeScopes(requiredScopes);
    if (normalizedRequired.length > 0) {
      const hasRequiredScopes = scopeMode === 'any'
        ? hasAnyScope(normalizedRequired, installation.scopes)
        : hasAllScopes(normalizedRequired, installation.scopes);
      if (!hasRequiredScopes) {
        const modeLabel = scopeMode === 'any' ? 'one of' : 'all of';
        return {
          success: false,
          error: {
            code: 'insufficient_scope',
            message: `Insufficient scope. Required ${modeLabel}: ${normalizedRequired.join(', ')}`,
            statusCode: 403
          }
        };
      }
    }

    const workspace = await prisma.workspace.findFirst({
      where: { id: installation.workspaceId, ...postWorkspaceAccessWhere(installation.installedBy.id) },
      select: { id: true },
    });
    if (!workspace) {
      return { success: false, error: { code: 'workspace_access_denied', message: 'Workspace access denied', statusCode: 403 } };
    }

    // Build auth context
    const context: AppAuthContext = {
      installation: {
        id: installation.id,
        appId: installation.appId,
        workspaceId: installation.workspaceId,
        userId: installation.installedById,
        scopes: installation.scopes,
        status: installation.status
      },
      app: {
        id: installation.app.id,
        slug: installation.app.slug,
        name: installation.app.name,
        status: installation.app.status
      },
      workspace: {
        id: installation.workspace.id,
        slug: installation.workspace.slug,
        name: installation.workspace.name
      },
      user: {
        id: installation.installedBy.id,
        email: installation.installedBy.email,
        name: installation.installedBy.name
      },
      token: {
        type: 'access_token',
        runnerId: installation.runnerId,
        scopes: installation.scopes,
        expiresAt: installation.tokenExpiresAt
      }
    };

    return {
      success: true,
      context
    };

  } catch (error) {
    return {
      success: false,
      error: authenticationError(error)
    };
  }
}

/**
 * Find app installation or system app token by access token
 * Now searches in AppToken table which supports:
 * 1. Multiple tokens per installation (regular apps)
 * 2. System app tokens (no installation required)
 */
type VerifiedToken = { id: string; accessToken: string };
// Remembers which stored row a presented token already decrypted to, so a repeat request derives no key.
const verifiedTokens = new Map<string, VerifiedToken>();

// The stored AppToken.tokenHash. A hash only finds the row; the row's decrypted token decides.
const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

// The tokens a runner fetched that this process has already seen used. Bounded like the one above.
const adoptedTokens = new Set<string>();

/**
 * A renewal can revoke a replacement between lookup and first use. Recheck it under the same locks
 * used for pruning. Trials lock the seat account. Other runners lock the affected token rows.
 * Cache only successful adoptions so a later request can retry a failed revocation.
 */
async function adoptRunnerToken(token: VerifiedToken & { runnerId: string; workspaceId: string | null; userId: string | null; tokenExpiresAt: Date | null; createdAt: Date; updatedAt: Date }) {
  const { id, runnerId, workspaceId, userId, accessToken, tokenExpiresAt } = token;
  // Keep the first observation, even if the wall clock moves back during this request.
  let observed: 'deadline' | 'expired' | undefined;
  const expired = (now = new Date()) => {
    if (tokenExpiresAt && tokenExpiresAt <= now) observed ??= +tokenExpiresAt === +now ? 'deadline' : 'expired';
    return observed;
  };
  const initial = expired();
  if (initial) return initial;
  const renewal = tokenExpiresAt && { runnerId, userId, workspaceId, createdAt: { gt: token.createdAt, gte: tokenExpiresAt },
    workspace: { agentRunners: { some: { id: runnerId, trialSeatId: null } } } };
  const expiredBeforeRenewal = (db: Pick<typeof prisma, 'appToken'>) =>
    renewal && db.appToken.findFirst({ where: renewal, select: { id: true } });
  if (adoptedTokens.has(id)) {
    try {
      const elapsed = await expiredBeforeRenewal(prisma);
      return expired() ?? (elapsed ? 'expiredBeforeRenewal' : 'current');
    } catch (error) {
      const expiry = expired();
      if (expiry) return expiry;
      throw error;
    }
  }

  const expiredDuringWrite = new Error('Runner renewal expired during adoption');
  const current = { where: { id, runnerId, workspaceId, userId, accessToken, tokenExpiresAt, createdAt: token.createdAt, isRevoked: false }, select: { id: true } };
  const unused = token.updatedAt.getTime() === token.createdAt.getTime();
  const recordFirstUse = async (db: Pick<typeof prisma, 'appToken'>, where = current.where) => {
    const now = new Date();
    if (expired(now)) return false;
    // A later issue can commit after the preflight. Confirm eligibility in both first-use decisions.
    const eligible = { ...where, tokenExpiresAt: tokenExpiresAt && { equals: tokenExpiresAt, gt: now },
      ...(renewal && { AND: { workspace: { systemAppTokens: { none: renewal } } } }) };
    const recorded = await db.appToken.updateMany({
      where: { ...eligible, updatedAt: token.createdAt },
      data: { updatedAt: new Date(Math.max(now.getTime(), token.createdAt.getTime() + 1)) },
    });
    return recorded.count > 0 || !!await db.appToken.findUnique({ where: { ...eligible, updatedAt: { not: token.createdAt } }, select: current.select });
  };
  const older = { runnerId, userId, isRevoked: false, createdAt: { lt: token.createdAt } };
  let validating = false;
  const result = await prisma.$transaction(async tx => {
    validating = true;
    // Only a replacement competes with a renewal. The initial token must leave
    // the seat account available until checkout takes its own locks in order.
    const replacing = await tx.appToken.findFirst({ where: older, select: { id: true } });
    const runner = replacing && await tx.agentRunner.findUnique({ where: { id: runnerId }, select: { trialSeatId: true } });
    const trial = runner?.trialSeatId != null;
    if (trial && !(await tx.$queryRaw<unknown[]>`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`).length) return 'invalid';
    // An original can wait behind issuance even when its replacement is not visible yet.
    if (!trial && (replacing || unused)) {
      validating = false;
      await tx.$queryRaw`SELECT id FROM "AppToken"
        WHERE "runnerId" = ${runnerId} AND "userId" = ${userId} AND NOT "isRevoked"
          AND (id = ${id} OR "createdAt" < ${token.createdAt})
        ORDER BY "createdAt" DESC, id FOR UPDATE`;
      validating = true;
    }
    if (!await tx.appToken.findUnique(current)) return 'invalid';
    if (!trial && await expiredBeforeRenewal(tx)) return 'expiredBeforeRenewal';
    if (expired()) return 'expired';
    // A shorter trial replacement can expire at commit while the original is still usable.
    if (trial && tokenExpiresAt && await tx.appToken.findFirst({
      where: { ...older, OR: [{ tokenExpiresAt: null }, { tokenExpiresAt: { gt: tokenExpiresAt } }] },
      select: { id: true },
    })) {
      const revokedAt = new Date();
      expired(revokedAt);
      await tx.appToken.updateMany({ where: { id, runnerId, userId, isRevoked: false }, data: { isRevoked: true, revokedAt } });
      return 'shorter';
    }
    validating = false;
    if (unused && !await recordFirstUse(tx)) return 'invalid';
    if (replacing) {
      const revokedAt = new Date();
      if (expired(revokedAt)) throw expiredDuringWrite;
      await tx.appToken.updateMany({
        where: older,
        data: { isRevoked: true, revokedAt },
      });
      // Roll back the retirement if the replacement expired while the write waited.
      if (expired()) throw expiredDuringWrite;
    }
    return 'adopted';
  }).catch(async error => {
    if (error === expiredDuringWrite || expired()) return 'expired';
    if (validating || !workspaceId || !userId || !tokenExpiresAt) throw error;
    const ordinary = await prisma.agentRunner.findUnique({
      where: { id: runnerId, workspaceId, removedAt: null, trialSeatId: null,
        OR: [{ kind: 'company', ownerId: null }, { kind: 'person', ownerId: { not: null } }] },
      select: { ownerId: true },
    });
    if (!ordinary) throw error;
    const seat = { userId, ownerId: ordinary.ownerId ?? { not: null }, byRunner: true, retiredAt: null,
      owner: { OR: [{ ownedWorkspaces: { some: { id: workspaceId } } }, { workspaceMemberships: { some: { workspaceId, status: true } } }] },
      OR: [{ projectId: null }, { project: { workspaceId, OR: [{ isArchived: null }, { isArchived: false }] } }],
    };
    const runner = { id: runnerId, removedAt: null, ownerId: ordinary.ownerId, trialSeatId: null };
    const eligible = { ...current.where, workspace: {
      members: { some: { userId, status: true } }, agentSeats: { some: seat }, agentRunners: { some: runner },
    } };
    if (!await prisma.appToken.findUnique({ where: eligible, select: current.select })) return 'invalid';
    // Without a transaction, wait for issuance and check again after recording first use.
    if (unused) await prisma.$queryRaw`SELECT id FROM "AppToken" WHERE id = ${id} FOR UPDATE`;
    if (await expiredBeforeRenewal(prisma)) return 'expiredBeforeRenewal';
    if (!unused) return 'retry';
    if (expired()) return 'expired';
    if (!await recordFirstUse(prisma, eligible)) return 'invalid';
    return await expiredBeforeRenewal(prisma) ? 'expiredBeforeRenewal' : 'retry';
  }).catch(error => ({ error }));
  const expiry = expired();
  if (expiry) return expiry;
  if (result === 'expiredBeforeRenewal') return result;
  if (result && typeof result === 'object') throw result.error;
  if (result !== 'adopted' && result !== 'retry') return 'invalid';
  if (result === 'adopted') {
    if (adoptedTokens.size >= 1000) adoptedTokens.delete(adoptedTokens.keys().next().value!);
    adoptedTokens.add(id);
  }
  return 'current';
}

async function findInstallationByAccessToken(token: string) {
  const fingerprint = tokenHash(token);
  const verified = verifiedTokens.get(fingerprint);
  if (verified) {
    const installation = await matchAccessToken(token, fingerprint, verified);
    if (installation) return installation;
    // Revoked, rotated or removed since it was remembered: look it up again.
    verifiedTokens.delete(fingerprint);
  }
  return matchAccessToken(token, fingerprint);
}

async function matchAccessToken(token: string, fingerprint: string, verified?: VerifiedToken) {
  getEncryptionKey();
  // Find tokens from active installations OR system app tokens
  const appTokens = await prisma.appToken.findMany({
    where: {
      // One indexed read: the row with this token's hash, and the rows that have no hash yet
      // (older than the column, or written by a version that does not know it).
      ...(verified ? { id: verified.id, accessToken: verified.accessToken } : { AND: [{ OR: [{ tokenHash: fingerprint }, { tokenHash: null }] }] }),
      isRevoked: false,
      OR: [
        // Regular app tokens (linked to installation)
        {
          installation: {
            status: 'ACTIVE'
          }
        },
        // System app tokens (no installation, linked directly to app and workspace)
        {
          installationId: null,
          appId: { not: null },
          workspaceId: { not: null }
        }
      ]
    },
    include: {
      installation: {
        include: {
          app: {
            select: {
              id: true,
              slug: true,
              name: true,
              status: true,
              isSystemApp: true,
              scopes: true
            }
          },
          workspace: {
            select: {
              id: true,
              slug: true,
              name: true
            }
          }
        }
      },
      // Include direct app and workspace relations for system app tokens
      app: {
        select: {
          id: true,
          slug: true,
          name: true,
          status: true,
          isSystemApp: true,
          scopes: true
        }
      },
      workspace: {
        select: {
          id: true,
          slug: true,
          name: true
        }
      }
    }
  });

  // The row found by its hash goes first, so a token that has one costs one key derivation.
  appTokens.sort((a, b) => Number(b.tokenHash === fingerprint) - Number(a.tokenHash === fingerprint));

  // Check each token's access token
  for (const appToken of appTokens) {
    if (!appToken.accessToken) continue;
    let decryptedToken: string;
    try {
      // Decrypt the stored token
      const storedTokenData = Buffer.from(appToken.accessToken, 'base64');
      // An unchanged remembered row still holds the ciphertext this token decrypted to.
      decryptedToken = verified && verified.id === appToken.id && verified.accessToken === appToken.accessToken
        ? token : await decryptToken(storedTokenData);
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'TOKEN_ENCRYPTION_CONFIGURATION') throw error;
      // A damaged token must not block other valid tokens.
      console.error('Failed to decrypt stored access token');
      continue;
    }

    // Each row decrypted here gets its hash, so it is decrypted for a lookup once. A row has none when it
    // is older than the column, or when a version that does not know the column replaced its token (the
    // database then drops the old hash).
    const storedHash = verified ? appToken.tokenHash : tokenHash(decryptedToken);
    if (storedHash !== appToken.tokenHash) {
      try {
        // Only while the row still holds the token this hash was computed from. updatedAt is kept:
        // a refresh token's age is counted from it.
        await prisma.appToken.updateMany({
          where: { id: appToken.id, accessToken: appToken.accessToken, updatedAt: appToken.updatedAt },
          data: { tokenHash: storedHash, updatedAt: appToken.updatedAt },
        });
      } catch {
        // The hash only saves work, so a failed write refuses nobody: the row is tried again next time.
      }
    }

    // Compare with provided token
    if (decryptedToken === token) {
      if (!verified && !verifiedTokens.has(fingerprint)) {
        // Bounded: the oldest entry makes room, costing only that token one more scan.
        if (verifiedTokens.size >= 1000) verifiedTokens.delete(verifiedTokens.keys().next().value!);
        verifiedTokens.set(fingerprint, { id: appToken.id, accessToken: appToken.accessToken });
      }
      // Check if this is a system app token (no installation)
      if (!appToken.installation && appToken.app && appToken.workspace) {
        // System app token - verify it's actually a system app
        if (!appToken.app.isSystemApp) {
          console.warn('Non-system app token found without installation:', appToken.id);
          continue;
        }

        let tokenExpiresAt = appToken.tokenExpiresAt;
        if (appToken.runnerId) {
          const state = await adoptRunnerToken({ ...appToken, runnerId: appToken.runnerId });
          if (state === 'invalid') continue;
          if (state === 'deadline') return { installedBy: null };
          if (state === 'expired' || state === 'expiredBeforeRenewal') tokenExpiresAt = new Date(0);
        }

        // Return virtual installation data for system app
        return {
          id: `system_${appToken.id}`, // Virtual installation ID
          appId: appToken.app.id,
          workspaceId: appToken.workspace.id,
          installedById: appToken.userId || 'system',
          status: 'ACTIVE',
          scopes: effectiveAppScopes(appToken.scopes, appToken.app.scopes),
          tokenExpiresAt,
          app: appToken.app,
          workspace: appToken.workspace,
          installedBy: {
            id: appToken.userId || 'system',
            email: null,
            name: 'System'
          },
          runnerId: appToken.runnerId ?? null,
          isSystemAppToken: true
        };
      }

      // Regular installation-based token
      if (appToken.installation) {
        const installation = appToken.installation;

        // Fetch the user who generated this token (or fallback to installer for legacy tokens)
        const tokenUserId = appToken.userId || installation.installedById;
        const tokenUser = await prisma.user.findUnique({
          where: { id: tokenUserId },
          select: {
            id: true,
            email: true,
            name: true
          }
        });

        // If user not found, skip this token
        if (!tokenUser) {
          continue;
        }

        return {
          ...installation,
          // A token can never gain permissions from a wider installation or app.
          scopes: effectiveAppScopes(appToken.scopes, installation.app.scopes, installation.scopes),
          tokenExpiresAt: appToken.tokenExpiresAt,
          installedBy: tokenUser, // Now returns the token's user, not the installer
          runnerId: null,
          isSystemAppToken: false
        };
      }
    }
  }

  return null;
}

/**
 * Create a standardized error response for authentication failures
 */
export function createAuthErrorResponse(error: { code: string; message: string; statusCode: number }) {
  return NextResponse.json(
    {
      error: error.code,
      error_description: error.message
    },
    { status: error.statusCode }
  );
}

/**
 * Helper function to check if context has specific scope
 */
export function contextHasScope(context: AppAuthContext, scope: string): boolean {
  return hasScope(scope, context.token.scopes);
}

/**
 * Helper function to check if context has all required scopes
 */
export function contextHasAllScopes(context: AppAuthContext, scopes: string | string[]): boolean {
  return hasAllScopes(scopes, context.token.scopes);
}

/**
 * Middleware wrapper for API routes that require app authentication
 */
export function withAppAuth(
  handler: (request: NextRequest, context: AppAuthContext, params?: any) => Promise<NextResponse>,
  options: AuthMiddlewareOptions = {}
) {
  return async (request: NextRequest, routeParams?: any) => {
    const authResult = await authenticateAppRequest(request, options);

    if (!authResult.success) {
      return createAuthErrorResponse(authResult.error!);
    }

    // Check for workspace override via query parameter (system apps only)
    // Supports both workspace slug (preferred) and workspace ID
    const url = new URL(request.url);
    const workspaceSlugOverride = url.searchParams.get('workspace');
    const workspaceIdOverride = url.searchParams.get('workspaceId');
    const workspaceOverride = workspaceSlugOverride || workspaceIdOverride;

    if (workspaceOverride) {
      try {
        // Only allow workspace switching for system apps
        const app = await prisma.app.findUnique({
          where: { id: authResult.context!.app.id },
          select: { isSystemApp: true }
        });

        if (!app?.isSystemApp) {
          return createAuthErrorResponse({
            code: 'workspace_switch_not_allowed',
            message: 'Only system apps can switch workspace context',
            statusCode: 403
          });
        }

        // Find workspace by slug or ID
        const targetWorkspace = await prisma.workspace.findFirst({
          where: workspaceSlugOverride
            ? { slug: workspaceSlugOverride }
            : { id: workspaceIdOverride! },
          select: { id: true, slug: true, name: true }
        });

        if (!targetWorkspace) {
          return createAuthErrorResponse({
            code: 'workspace_not_found',
            message: `Workspace '${workspaceOverride}' not found`,
            statusCode: 404
          });
        }

        if (targetWorkspace.id !== authResult.context!.workspace.id) {
          const accessibleWorkspace = await prisma.workspace.findFirst({
            where: { id: targetWorkspace.id, ...postWorkspaceAccessWhere(authResult.context!.user.id) },
            select: { id: true },
          });
          if (!accessibleWorkspace) {
            return createAuthErrorResponse({ code: 'workspace_access_denied', message: 'Workspace access denied', statusCode: 403 });
          }

          // Update context with the new workspace
          authResult.context!.workspace = {
            id: targetWorkspace.id,
            slug: targetWorkspace.slug,
            name: targetWorkspace.name
          };
          authResult.context!.installation.workspaceId = targetWorkspace.id;
        }
      } catch (error) {
        return createAuthErrorResponse(authenticationError(error));
      }
    }

    // Deny is the default, so a new route that writes is closed to seats until it opts in. A retired seat still counts.
    if (!options.seatWrites && request.method !== 'GET') {
      try {
        if (await prisma.agentSeat.findUnique({ where: { userId: authResult.context!.user.id }, select: { id: true } })) {
          return createAuthErrorResponse({ code: 'seat_scope', message: 'A seat token may not make this change', statusCode: 403 });
        }
      } catch (error) {
        return createAuthErrorResponse(authenticationError(error));
      }
    }

    return handler(request, authResult.context!, routeParams);
  };
}

import type { Prisma, PageVisibility } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { getWorkspaceAuthority, may } from '@/lib/workspace-authority';
import { FileStorageError, fileStorageConfigured, openObject, removeObject, storeObject } from '@/lib/file-storage';
import { assertHtmlPage, HostedPageError, MAX_PAGE_TITLE, outsideReferences } from '@/lib/hosted-page-html';
import { mayManagePage, mayReadPage, mayReplacePage } from '@/lib/hosted-page-access';

export { HostedPageError };

export function pageViewerUrl(request: Request, slug: string, id: string) {
  const base = process.env.COLLAB_PUBLIC_ORIGIN || process.env.NEXT_PUBLIC_APP_URL || process.env.NEXTAUTH_URL || request.url;
  return new URL('/' + encodeURIComponent(slug) + '/pages/' + encodeURIComponent(id), base);
}

const include = { shares: { select: { userId: true } } } as const;
type Row = Prisma.HostedPageGetPayload<{ include: typeof include }>;
type DB = Prisma.TransactionClient | typeof prisma;
type Scope = { workspaceId: string; projectId?: string; issueId?: string };
type Changes = { title?: unknown; visibility?: unknown; shareWith?: unknown };
type Guard = (tx: Prisma.TransactionClient) => Promise<void>;

function facts(row: Row) {
  return { ...row, sharedUserIds: row.shares.map(s => s.userId) };
}

function view(row: Omit<Row, 'shares' | 'storageUrl'> & { shares?: Row['shares'] }, showRecipients = false) {
  const { id, title, workspaceId, projectId, issueId, size, version, createdById, ownerId, createdAt, updatedAt } = row;
  return {
    id, title, workspaceId, projectId, issueId, size, version, createdById, ownerId, createdAt, updatedAt,
    visibility: row.visibility.toLowerCase() as Lowercase<PageVisibility>,
    sharedWith: showRecipients ? row.shares?.map(s => s.userId) ?? [] : [],
  };
}
export type PageView = ReturnType<typeof view>;

function missing(): never {
  throw new HostedPageError(404, 'not_found');
}

function title(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > MAX_PAGE_TITLE || value.includes('\0')) {
    throw new HostedPageError(400, 'invalid_title');
  }
  return value.trim();
}

function visibility(value: unknown): PageVisibility {
  switch (value) {
    case 'private': return 'PRIVATE';
    case 'workspace': return 'WORKSPACE';
    case 'people': return 'PEOPLE';
    default: throw new HostedPageError(400, 'invalid_visibility');
  }
}

async function shares(db: DB, workspaceId: string, sharedById: string, value: unknown) {
  if (!Array.isArray(value) || value.some(id => typeof id !== 'string' || !id)) {
    throw new HostedPageError(400, 'invalid_share');
  }
  const ids = [...new Set<string>(value)];
  if (ids.length) {
    const workspace = await db.workspace.findUnique({ where: { id: workspaceId }, select: { ownerId: true } });
    const members = await db.workspaceMember.findMany({
      where: { workspaceId, status: true, userId: { in: ids } }, select: { userId: true },
    });
    const active = new Set(members.map(m => m.userId));
    if (ids.some(id => id !== workspace?.ownerId && !active.has(id))) throw new HostedPageError(400, 'not_a_member');
  }
  return ids.map(userId => ({ userId, sharedById }));
}

async function load(db: DB, userId: string, id: string, action: 'read' | 'manage' | 'replace' = 'read', workspaceId?: string) {
  if (!id) missing();
  const row = await db.hostedPage.findFirst({ where: { id, deletedAt: null, workspaceId }, include });
  if (!row) missing();
  const actor = await getWorkspaceAuthority(userId, row.workspaceId, db);
  if (!actor?.level) missing();
  const page = facts(row);
  if (action === 'manage') {
    if (!mayManagePage(userId, may(actor, 'content.manage'), page)) throw new HostedPageError(403, 'forbidden');
  } else if (action === 'replace' ? !mayReplacePage(userId, page) : !mayReadPage(userId, true, page)) missing();
  return mayManagePage(userId, may(actor, 'content.manage'), page) ? row : { ...row, shares: [] };
}

async function discard(key: string) {
  await removeObject(key).catch(() => console.error('hosted_page_cleanup_failed'));
}

// Keep slow bucket writes outside the transaction. The caller rechecks its authority under lock.
async function store(bytes: Uint8Array, write: (tx: Prisma.TransactionClient, key: string) => Promise<Row>) {
  assertHtmlPage(bytes);
  if (!fileStorageConfigured()) throw new HostedPageError(503, 'storage_unavailable');
  const warnings = outsideReferences(new TextDecoder().decode(bytes));
  const key = await storeObject('pages', bytes);
  try {
    const row = await prisma.$transaction(tx => write(tx, key));
    return { page: view(row), warnings };
  } catch (error) {
    await discard(key);
    throw error;
  }
}

export async function publishPage(userId: string, input: Scope & Changes & { bytes: Uint8Array; ownerId: string }, guard?: Guard) {
  const { workspaceId, projectId, issueId, ownerId, bytes } = input;
  const name = title(input.title);
  const access = visibility(input.visibility === undefined ? 'private' : input.visibility);
  return store(bytes, async (tx, storageUrl) => {
    await guard?.(tx);
    if (!(await getWorkspaceAuthority(userId, workspaceId, tx))?.level) missing();
    if (ownerId !== userId && !(await getWorkspaceAuthority(ownerId, workspaceId, tx))?.level) {
      throw new HostedPageError(400, 'not_a_member');
    }
    if (projectId && !await tx.project.findFirst({ where: { id: projectId, workspaceId }, select: { id: true } })) missing();
    if (issueId && !await tx.issue.findFirst({ where: { id: issueId, workspaceId, projectId }, select: { id: true } })) missing();
    const create = await shares(tx, workspaceId, userId, input.shareWith === undefined ? [] : input.shareWith);
    return tx.hostedPage.create({ include, data: {
      title: name, ownerId, createdById: userId, workspaceId, projectId, issueId, storageUrl,
      size: bytes.length, visibility: access, shares: { create },
    } });
  });
}

export async function replacePageContent(userId: string, id: string, bytes: Uint8Array, workspaceId?: string, guard?: Guard) {
  const prior = await load(prisma, userId, id, 'replace', workspaceId);
  const result = await store(bytes, async (tx, storageUrl) => {
    await guard?.(tx);
    const current = await load(tx, userId, id, 'replace', workspaceId);
    if (current.version !== prior.version) throw new HostedPageError(409, 'version_conflict');
    try {
      return await tx.hostedPage.update({
        where: { id, version: prior.version, deletedAt: null }, include,
        data: { storageUrl, size: bytes.length, version: { increment: 1 } },
      });
    } catch (error) {
      if ((error as { code?: string })?.code === 'P2025') throw new HostedPageError(409, 'version_conflict');
      throw error;
    }
  });
  await discard(prior.storageUrl);
  return result;
}

export async function readPage(userId: string, id: string, workspaceId?: string) {
  return view(await load(prisma, userId, id, 'read', workspaceId), true);
}

export async function readPageBytes(userId: string, id: string, version?: string | null) {
  const row = await load(prisma, userId, id);
  if (version != null && version !== String(row.version)) {
    throw new HostedPageError(409, 'version_conflict', 'This page changed. Refresh the viewer to see the latest version.');
  }
  return { page: view(row), body: await openObject(row.storageUrl) };
}

export async function listPages(userId: string, { workspaceId, projectId, issueId, limit, cursor }: Scope & {
  limit?: string | null; cursor?: string | null;
}) {
  const size = Number(limit ?? 50);
  if (!Number.isInteger(size) || size < 1 || size > 100 || (cursor != null && (!cursor || cursor.length > 128))) {
    throw new HostedPageError(400, 'invalid_pagination');
  }
  if (!workspaceId) throw new HostedPageError(400, 'workspace_required');
  if (!(await getWorkspaceAuthority(userId, workspaceId))?.level) missing();
  const rows = await prisma.hostedPage.findMany({
    where: { workspaceId, projectId, issueId, deletedAt: null, OR: [
      { ownerId: userId }, { createdById: userId }, { visibility: 'WORKSPACE' },
      { visibility: 'PEOPLE', shares: { some: { userId } } },
    ] },
    omit: { storageUrl: true },
    orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
    take: size + 1, ...(cursor && { cursor: { id: cursor }, skip: 1 }),
  });
  return {
    pages: rows.slice(0, size).map(row => view(row)),
    nextCursor: rows.length > size ? rows[size - 1].id : null,
  };
}

export async function updatePage(userId: string, id: string, input: Changes & { expectedUpdatedAt?: unknown }) {
  return prisma.$transaction(async tx => {
    const row = await load(tx, userId, id, 'manage');
    if (input.expectedUpdatedAt !== undefined && input.expectedUpdatedAt !== row.updatedAt.toISOString()) {
      throw new HostedPageError(409, 'visibility_conflict');
    }
    const create = input.shareWith === undefined ? undefined : await shares(tx, row.workspaceId, userId, input.shareWith);
    try {
      return view(await tx.hostedPage.update({
        where: { id, deletedAt: null, updatedAt: row.updatedAt }, include, data: {
          updatedAt: new Date(Math.max(Date.now(), row.updatedAt.getTime() + 1)),
          ...(input.title !== undefined && { title: title(input.title) }),
          ...(input.visibility !== undefined && { visibility: visibility(input.visibility) }),
          ...(create && { shares: { deleteMany: {}, create } }),
        },
      }), true);
    } catch (error) {
      if ((error as { code?: string })?.code === 'P2025') throw new HostedPageError(409, 'visibility_conflict');
      throw error;
    }
  });
}

export async function trashPage(userId: string, id: string) {
  await prisma.$transaction(async tx => {
    await load(tx, userId, id, 'manage');
    await tx.hostedPage.update({ where: { id, deletedAt: null }, data: { deletedAt: new Date(), deletedById: userId } });
  });
}

export function hostedPageErrorResponse(error: unknown): Response {
  if (error instanceof FileStorageError) {
    error = new HostedPageError(error.reason === 'not_configured' ? 503 : 502, 'storage_unavailable');
  }
  const failure = error instanceof HostedPageError ? error : new HostedPageError(500, 'internal_error');
  return Response.json({ error: failure.code, error_description: failure.message }, { status: failure.status });
}

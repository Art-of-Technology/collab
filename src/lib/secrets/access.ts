import { userHasWorkspaceAccess } from '@/lib/issue-finder';
/**
 * Secrets Access Control Helpers
 *
 * Handles access control logic for secrets and restricted notes,
 * working with existing NoteScope + NoteShare system.
 */

import { prisma } from '@/lib/prisma';
import { getWorkspaceAuthority, levelOfRole, may, type WorkspaceLevel } from '@/lib/workspace-authority';
import { NoteScope, NoteSharePermission, NoteActivityAction, Prisma } from '@prisma/client';

interface NoteWithAccess {
  id: string;
  authorId: string;
  scope: NoteScope;
  isRestricted: boolean;
  isEncrypted: boolean;
  expiresAt: Date | null;
  workspaceId: string | null;
  projectId: string | null;
  sharedWith?: {
    userId: string;
    permission: NoteSharePermission;
  }[];
}

export interface AccessCheckResult {
  canAccess: boolean;
  canEdit: boolean;
  canShare: boolean;
  canDelete: boolean;
  isOwner: boolean;
  isExpired: boolean;
  reason?: string;
}

/**
 * Check if a user can access a secret/restricted note
 * Respects the isRestricted flag which limits access even for PROJECT/WORKSPACE scope
 *
 * @param userId - ID of the user trying to access
 * @param note - Note with access-related fields
 * @param workspaceMembership - Verified active membership or workspace ownership, with its level when known; null if inaccessible
 * @returns Access check result with permissions
 */
export async function checkNoteAccess(
  userId: string,
  note: NoteWithAccess,
  workspaceMembership?: { role: string | null; level?: WorkspaceLevel | null } | null
): Promise<AccessCheckResult> {
  const isOwner = note.authorId === userId;
  const isExpired = note.expiresAt ? new Date() > note.expiresAt : false;

  // Tenant notes require current membership, including for their former author.
  const needsMembership = note.scope === NoteScope.PROJECT ||
    note.scope === NoteScope.WORKSPACE ||
    ((note.isEncrypted || note.isRestricted) && !!(note.workspaceId || note.projectId));
  if (!userId || (needsMembership && !workspaceMembership)) {
    return {
      canAccess: false, canEdit: false, canShare: false, canDelete: false,
      isOwner, isExpired, reason: 'Workspace access required'
    };
  }

  // Check if expired
  if (isExpired && !isOwner) {
    return {
      canAccess: false,
      canEdit: false,
      canShare: false,
      canDelete: false,
      isOwner,
      isExpired: true,
      reason: 'This secret has expired'
    };
  }

  // Authorship grants full access only after the tenant check above.
  if (isOwner) {
    return {
      canAccess: true,
      canEdit: true,
      canShare: true,
      canDelete: true,
      isOwner: true,
      isExpired
    };
  }

  // Check share list for edit permission
  const shareRecord = note.sharedWith?.find(s => s.userId === userId);
  const hasEditPermission = shareRecord?.permission === NoteSharePermission.EDIT;

  // For restricted notes, MUST be in share list
  if (note.isRestricted) {
    if (!shareRecord) {
      return {
        canAccess: false,
        canEdit: false,
        canShare: false,
        canDelete: false,
        isOwner: false,
        isExpired,
        reason: 'Access to this restricted note requires explicit permission'
      };
    }

    return {
      canAccess: true,
      canEdit: hasEditPermission,
      canShare: false,
      canDelete: false,
      isOwner: false,
      isExpired
    };
  }

  // Workspace admin has full access; a caller that knows only the stored role gets that role's level.
  const level = workspaceMembership?.level ?? (workspaceMembership?.role ? levelOfRole(workspaceMembership.role) : null);
  const isAdmin = may({ level }, 'content.manage');
  if (isAdmin) {
    return {
      canAccess: true,
      canEdit: true,
      canShare: true,
      canDelete: true,
      isOwner: false,
      isExpired
    };
  }

  // For non-restricted notes, use standard scope-based access
  switch (note.scope) {
    case NoteScope.PERSONAL:
      // Personal notes: only accessible if shared
      if (!shareRecord) {
        return {
          canAccess: false,
          canEdit: false,
          canShare: false,
          canDelete: false,
          isOwner: false,
          isExpired,
          reason: 'This is a personal note'
        };
      }
      return {
        canAccess: true,
        canEdit: hasEditPermission,
        canShare: false,
        canDelete: false,
        isOwner: false,
        isExpired
      };

    case NoteScope.PROJECT:
    case NoteScope.WORKSPACE:
      // Project/Workspace notes: accessible to all members
      return {
        canAccess: true,
        canEdit: hasEditPermission,
        canShare: false,
        canDelete: false,
        isOwner: false,
        isExpired
      };

    case NoteScope.PUBLIC:
      // Public notes: accessible to authenticated users after the tenant check above.
      return {
        canAccess: true,
        canEdit: hasEditPermission,
        canShare: false,
        canDelete: false,
        isOwner: false,
        isExpired
      };

    case NoteScope.SHARED:
      // Deprecated scope - treat as personal + shares
      if (!shareRecord) {
        return {
          canAccess: false,
          canEdit: false,
          canShare: false,
          canDelete: false,
          isOwner: false,
          isExpired,
          reason: 'This note has not been shared with you'
        };
      }
      return {
        canAccess: true,
        canEdit: hasEditPermission,
        canShare: false,
        canDelete: false,
        isOwner: false,
        isExpired
      };

    default:
      return {
        canAccess: false,
        canEdit: false,
        canShare: false,
        canDelete: false,
        isOwner: false,
        isExpired,
        reason: 'Unknown note scope'
      };
  }
}

/** Apply the same read boundary to collections before content or counts are fetched. */
/**
 * The workspace a Note belongs to: its own, or the workspace of the project it was written for,
 * which is how a project Note that carries no workspace of its own is still scoped to one.
 */
export const noteWorkspaceWhere = (workspaceId: string): Prisma.NoteWhereInput => ({
  OR: [{ workspaceId }, { workspaceId: null, project: { workspaceId } }],
});

export function noteAccessWhere(userId: string): Prisma.NoteWhereInput {
  if (!userId) return { id: { in: [] } };
  const membership: Prisma.WorkspaceWhereInput = {
    OR: [{ ownerId: userId }, { members: { some: { userId, status: true } } }]
  };
  const admin: Prisma.WorkspaceWhereInput = {
    OR: [{ ownerId: userId }, { members: { some: { userId, status: true, role: { in: ['ADMIN', 'OWNER'] } } } }]
  };
  // A direct workspace takes precedence over a project's workspace, as in canAccessNote.
  const inWorkspace = (where: Prisma.WorkspaceWhereInput): Prisma.NoteWhereInput => ({
    OR: [{ workspace: where }, { workspaceId: null, project: { workspace: where } }]
  });
  return {
    AND: [
      // A note in a folder that is in Trash went there with it.
      { NOT: { folder: { deletedAt: { not: null } } } },
      { OR: [
        inWorkspace(membership),
        { scope: { notIn: [NoteScope.PROJECT, NoteScope.WORKSPACE] }, OR: [
          { isEncrypted: false, isRestricted: false },
          { workspaceId: null, projectId: null }
        ] }
      ] },
      { OR: [{ authorId: userId }, { expiresAt: null }, { expiresAt: { gte: new Date() } }] },
      { OR: [
        { authorId: userId },
        { sharedWith: { some: { userId } } },
        { isRestricted: false, OR: [
          inWorkspace(admin),
          { scope: { in: [NoteScope.PROJECT, NoteScope.WORKSPACE, NoteScope.PUBLIC] } }
        ] }
      ] }
    ]
  };
}

/** Conditions for editing a PROJECT note with a direct workspace, evaluated by the mutation. */
export function projectNoteEditWhere(userId: string): Prisma.NoteWhereInput {
  return {
    scope: NoteScope.PROJECT,
    workspaceId: { not: null },
    AND: [
      noteAccessWhere(userId),
      { OR: [
        { authorId: userId },
        { sharedWith: { some: { userId, permission: NoteSharePermission.EDIT } } },
        { isRestricted: false, workspace: { OR: [
          { ownerId: userId },
          { members: { some: { userId, status: true, role: { in: ['ADMIN', 'OWNER'], mode: 'insensitive' } } } },
        ] } },
      ] },
    ],
  };
}

/**
 * Quick check if a user can access a note by ID
 * @param userId - ID of the user trying to access
 * @param noteId - ID of the note to check
 * @returns Access check result
 */
export async function canAccessNote(
  userId: string,
  noteId: string
): Promise<AccessCheckResult> {
  const note = await prisma.note.findUnique({
    where: { id: noteId },
    select: {
      id: true,
      authorId: true,
      scope: true,
      isRestricted: true,
      isEncrypted: true,
      expiresAt: true,
      workspaceId: true,
      projectId: true,
      project: { select: { workspaceId: true } },
      folder: { select: { deletedAt: true } },
      sharedWith: {
        select: {
          userId: true,
          permission: true
        }
      }
    }
  });

  // A note in a folder that is in Trash is out of reach until the folder is restored.
  if (note?.folder?.deletedAt) {
    return {
      canAccess: false, canEdit: false, canShare: false, canDelete: false,
      isOwner: note.authorId === userId, isExpired: false, reason: 'This note is in Trash'
    };
  }

  if (!note) {
    return {
      canAccess: false,
      canEdit: false,
      canShare: false,
      canDelete: false,
      isOwner: false,
      isExpired: false,
      reason: 'Note not found'
    };
  }

  const workspaceId = note.workspaceId ?? note.project?.workspaceId;
  let workspaceMembership = null;
  if (workspaceId) {
    const authority = await getWorkspaceAuthority(userId, workspaceId);
    // A platform admin who is neither the owner nor an active member has no level, and no membership here.
    workspaceMembership = authority?.level ? authority : null;
  }

  return checkNoteAccess(userId, note, workspaceMembership);
}

/**
 * Log a note access attempt
 * @param noteId - ID of the note
 * @param userId - ID of the user
 * @param action - Action being performed
 * @param details - Additional details
 * @param request - Request object for IP/user agent
 */
export async function logNoteAccess(
  noteId: string,
  userId: string,
  action: 'VIEW' | 'CREATE' | 'UPDATE' | 'DELETE' | 'REVEAL' | 'COPY' | 'COPY_ALL' | 'EXPORT' | 'SHARE' | 'UNSHARE' | 'PIN' | 'UNPIN' | 'ACCESS_DENIED',
  details?: Record<string, unknown>,
  request?: Request
) {
  let ipAddress: string | undefined;
  let userAgent: string | undefined;

  if (request) {
    // Try to get IP from various headers
    ipAddress = request.headers.get('x-forwarded-for')?.split(',')[0].trim() ||
                request.headers.get('x-real-ip') ||
                undefined;
    userAgent = request.headers.get('user-agent') || undefined;
  }

  await prisma.noteActivityLog.create({
    data: {
      noteId,
      userId,
      action,
      details: details ? JSON.stringify(details) : null,
      ipAddress,
      userAgent
    }
  });
}

/**
 * Get the access list for a note (for UI display)
 * @param noteId - ID of the note
 * @returns List of users with access
 */
export async function getNoteAccessList(noteId: string) {
  const shares = await prisma.noteShare.findMany({
    where: { noteId },
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          image: true
        }
      },
      sharer: {
        select: {
          id: true,
          name: true
        }
      }
    },
    orderBy: { sharedAt: 'desc' }
  });

  return shares.map(s => ({
    userId: s.userId,
    userName: s.user.name,
    userEmail: s.user.email,
    userImage: s.user.image,
    permission: s.permission,
    sharedAt: s.sharedAt,
    sharedBy: s.sharer.name
  }));
}

/**
 * Get audit log for a note
 * @param noteId - ID of the note
 * @param options - Pagination and filtering options
 * @returns Activity logs with user info
 */
// Valid action values for filtering
const VALID_ACTIONS = Object.values(NoteActivityAction);

function isValidAction(action: string): action is NoteActivityAction {
  return VALID_ACTIONS.includes(action as NoteActivityAction);
}

export async function getNoteAuditLog(
  noteId: string,
  options: {
    limit?: number;
    offset?: number;
    action?: string;
  } = {}
) {
  const { limit = 50, offset = 0, action } = options;

  // Validate action if provided
  const validatedAction = action && isValidAction(action) ? action : undefined;

  const [logs, total] = await Promise.all([
    prisma.noteActivityLog.findMany({
      where: {
        noteId,
        ...(validatedAction && { action: validatedAction })
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            image: true
          }
        }
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
      skip: offset
    }),
    prisma.noteActivityLog.count({
      where: {
        noteId,
        ...(validatedAction && { action: validatedAction })
      }
    })
  ]);

  return {
    logs: logs.map(log => ({
      id: log.id,
      action: log.action,
      details: log.details ? JSON.parse(log.details) : null,
      ipAddress: log.ipAddress,
      createdAt: log.createdAt,
      user: log.user
    })),
    total,
    hasMore: offset + logs.length < total
  };
}


/** Validate the destination before creating a note or changing its project. */
export async function canWriteNoteDestination(userId: string, workspaceId: string | null, projectId: string | null): Promise<boolean> {
  if (!userId) return false;
  if (workspaceId && !await userHasWorkspaceAccess(userId, workspaceId)) return false;
  if (!projectId) return true;
  const project = await prisma.project.findUnique({ where: { id: projectId }, select: { workspaceId: true } });
  if (!project || (workspaceId && project.workspaceId !== workspaceId)) return false;
  return workspaceId ? true : userHasWorkspaceAccess(userId, project.workspaceId);
}

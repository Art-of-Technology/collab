/**
 * Third-Party App API: Single Context Endpoint
 * GET /api/apps/auth/context/[id] - Get a single context document by ID
 * PUT /api/apps/auth/context/[id] - Update a context document
 * DELETE /api/apps/auth/context/[id] - Permanently delete a context document
 *
 * Required scopes: context:read (GET), context:write (PUT, DELETE)
 */

import { NextRequest, NextResponse } from 'next/server';
import { userHasWorkspaceAccess } from '@/lib/issue-finder';
import { noteAccessWhere, projectNoteEditWhere, noteWorkspaceWhere, canAccessNote, canWriteNoteDestination } from '@/lib/secrets/access';
import { noteTagAccessWhere, noteTagConnections } from '@/lib/note-tag-access';
import { HandoffError, lockSeatWrite, seatWriteGuard } from '@/lib/agent-seats';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { withAppAuth, AppAuthContext } from '@/lib/apps/auth-middleware';
import { NoteType, NoteScope } from '@prisma/client';
import { z } from 'zod';
import { emitContextDeleted, emitContextUpdated } from '@/lib/event-bus';

const SECRET_TYPES: NoteType[] = [NoteType.ENV_VARS, NoteType.API_KEYS, NoteType.CREDENTIALS];

/**
 * GET /api/apps/auth/context/[id]
 * Get a single context document by ID
 */
export const GET = withAppAuth(
  // Note: In Next.js 15, withAppAuth injects context as 2nd arg, so route params come as 3rd arg
  // with structure { params: Promise<{ id: string }> } due to async params in App Router
  async (request: NextRequest, context: AppAuthContext, routeParams: { params: Promise<{ id: string }> }) => {
    try {
      if (!await userHasWorkspaceAccess(context.user.id, context.workspace.id)) {
        return NextResponse.json(
          { error: 'workspace_access_denied', error_description: 'Active workspace access required' },
          { status: 403 }
        );
      }
      const { id } = await routeParams.params;

      // Find the context document
      const note = await prisma.note.findFirst({
        where: {
          // A project Note of this workspace may carry no workspace of its own, so it is scoped
          // through its project; without this it would be listed in a folder and then unreadable.
          AND: [noteAccessWhere(context.user.id), noteWorkspaceWhere(context.workspace.id)],
          id,
          // Only allow access to non-personal notes via MCP
          scope: { in: [NoteScope.WORKSPACE, NoteScope.PUBLIC, NoteScope.PROJECT] },
        },
        select: {
          id: true,
          title: true,
          content: true,
          type: true,
          scope: true,
          isAiContext: true,
          aiContextPriority: true,
          isPinned: true,
          version: true,
          isEncrypted: true,
          createdAt: true,
          updatedAt: true,
          projectId: true,
          project: {
            select: {
              id: true,
              name: true,
              slug: true,
            },
          },
          author: {
            select: {
              id: true,
              name: true,
            },
          },
          tags: {
            where: noteTagAccessWhere(context.user.id),
            select: {
              id: true,
              name: true,
              color: true,
            },
          },
        },
      });

      if (!note) {
        return NextResponse.json(
          { error: 'context_not_found', error_description: 'Context document not found or access denied' },
          { status: 404 }
        );
      }

      // Check if it's a secret type - mask content unless secrets:read scope
      const secretTypes: NoteType[] = [NoteType.ENV_VARS, NoteType.API_KEYS, NoteType.CREDENTIALS];
      if (secretTypes.includes(note.type) || note.isEncrypted) {
        // Check if user has secrets:read scope
        const hasSecretsScope = context.token.scopes.includes('secrets:read');
        if (!hasSecretsScope) {
          // Return explicit fields to avoid exposing sensitive metadata
          return NextResponse.json({
            id: note.id,
            title: note.title,
            content: '[REDACTED - secrets:read scope required]',
            type: note.type,
            scope: note.scope,
            isAiContext: note.isAiContext,
            aiContextPriority: note.aiContextPriority,
            isPinned: note.isPinned,
            version: note.version,
            projectId: note.projectId,
            projectName: note.project?.name || null,
            author: note.author,
            tags: note.tags,
            createdAt: note.createdAt,
            updatedAt: note.updatedAt,
          });
        }
      }

      return NextResponse.json({
        id: note.id,
        title: note.title,
        content: note.content,
        type: note.type,
        scope: note.scope,
        isAiContext: note.isAiContext,
        aiContextPriority: note.aiContextPriority,
        isPinned: note.isPinned,
        version: note.version,
        projectId: note.projectId,
        projectName: note.project?.name || null,
        author: note.author,
        tags: note.tags,
        createdAt: note.createdAt,
        updatedAt: note.updatedAt,
      });
    } catch (error) {
      console.error('Error fetching context document:', error);
      return NextResponse.json(
        { error: 'server_error', error_description: 'Internal server error' },
        { status: 500 }
      );
    }
  },
  { requiredScopes: ['context:read'] }
);

/**
 * PUT /api/apps/auth/context/[id]
 * Update an existing context document
 */
export const PUT = withAppAuth(
  async (request: NextRequest, context: AppAuthContext, routeParams: { params: Promise<{ id: string }> }) => {
    try {
      if (!await userHasWorkspaceAccess(context.user.id, context.workspace.id)) {
        return NextResponse.json(
          { error: 'workspace_access_denied', error_description: 'Active workspace access required' },
          { status: 403 }
        );
      }
      const seat = await prisma.agentSeat.findUnique({ where: { userId: context.user.id }, select: { role: true } });
      if (seat && seat.role !== 'planner') {
        throw new HandoffError('seat_scope', 'A seat token may not make this change', 403);
      }
      const { id } = await routeParams.params;
      const access = await canAccessNote(context.user.id, id);
      if (!access.canEdit) {
        return NextResponse.json(
          { error: 'context_not_found', error_description: 'Context document not found or edit denied' },
          { status: 404 }
        );
      }
      const body = await request.json();

      // Validate request body
      const UpdateNoteSchema = z.object({
        title: z.string().min(1).max(500).optional(),
        content: z.string().optional(),
        type: z.nativeEnum(NoteType).optional(),
        scope: z.nativeEnum(NoteScope).optional(),
        projectId: z.string().cuid().optional().nullable(),
        isAiContext: z.boolean().optional(),
        aiContextPriority: z.number().int().min(0).max(100).optional(),
        tagIds: z.array(z.string()).optional(),
      });

      const validationResult = UpdateNoteSchema.safeParse(body);
      if (!validationResult.success) {
        return NextResponse.json(
          { error: 'invalid_request', error_description: 'Invalid request body' },
          { status: 400 }
        );
      }

      const updateData = validationResult.data;

      // Verify note exists in the workspace
      const existingNote = await prisma.note.findFirst({
        where: {
          AND: [noteAccessWhere(context.user.id)],
          id,
          workspaceId: context.workspace.id,
          scope: { in: [NoteScope.WORKSPACE, NoteScope.PUBLIC, NoteScope.PROJECT] },
        },
      });

      if (!existingNote) {
        return NextResponse.json(
          { error: 'context_not_found', error_description: 'Context document not found or access denied' },
          { status: 404 }
        );
      }

      if (seat) {
        if (existingNote.scope !== NoteScope.PROJECT || !existingNote.projectId ||
            (updateData.scope !== undefined && updateData.scope !== existingNote.scope) ||
            (updateData.projectId !== undefined && updateData.projectId !== existingNote.projectId)) {
          throw new HandoffError('seat_scope', 'A planner may only update notes in their current project', 403);
        }
        await seatWriteGuard(prisma, context, existingNote.projectId);
      }

      if (!access.isOwner && ['type', 'scope', 'projectId', 'isAiContext', 'aiContextPriority'].some(field => field in updateData)) {
        return NextResponse.json(
          { error: 'forbidden', error_description: 'Only the owner can change note settings' },
          { status: 403 }
        );
      }

      if (existingNote.isEncrypted || SECRET_TYPES.includes(existingNote.type) || (updateData.type && SECRET_TYPES.includes(updateData.type))) {
        return NextResponse.json(
          { error: 'invalid_request', error_description: 'Cannot update secret documents via this endpoint' },
          { status: 400 }
        );
      }

      const finalScope = updateData.scope ?? existingNote.scope;
      const finalProjectId = updateData.projectId !== undefined ? updateData.projectId : existingNote.projectId;
      if (finalScope === NoteScope.PROJECT && !finalProjectId) {
        return NextResponse.json(
          { error: 'invalid_request', error_description: 'projectId is required for PROJECT scope' },
          { status: 400 }
        );
      }

      if ((updateData.projectId !== undefined || updateData.scope !== undefined) &&
          !await canWriteNoteDestination(context.user.id, context.workspace.id, finalProjectId)) {
        return NextResponse.json(
          { error: 'forbidden', error_description: 'Invalid note destination' },
          { status: 403 }
        );
      }

      const tagConnections = await noteTagConnections(
        context.user.id, updateData.tagIds, context.workspace.id, finalProjectId,
      );
      if (!tagConnections) {
        return NextResponse.json(
          { error: 'forbidden', error_description: 'Invalid note tags' },
          { status: 403 }
        );
      }

      // Build update object
      const updatePayload: any = {};
      if (updateData.title !== undefined) updatePayload.title = updateData.title;
      if (updateData.content !== undefined) updatePayload.content = updateData.content;
      if (updateData.type !== undefined) updatePayload.type = updateData.type;
      if (updateData.scope !== undefined) updatePayload.scope = updateData.scope;
      if (updateData.projectId !== undefined) updatePayload.projectId = updateData.projectId;
      if (updateData.isAiContext !== undefined) updatePayload.isAiContext = updateData.isAiContext;
      if (updateData.aiContextPriority !== undefined) updatePayload.aiContextPriority = updateData.aiContextPriority;

      // Handle tags
      if (updateData.tagIds !== undefined) {
        updatePayload.tags = {
          set: tagConnections,
        };
      }

      // Update the note
      const args = {
        where: { id, ...(seat && { projectId: existingNote.projectId, scope: NoteScope.PROJECT,
          type: existingNote.type, isEncrypted: false, workspaceId: context.workspace.id }) },
        data: updatePayload,
        select: {
          id: true,
          title: true,
          content: true,
          type: true,
          scope: true,
          isAiContext: true,
          aiContextPriority: true,
          isPinned: true,
          version: true,
          isEncrypted: true,
          createdAt: true,
          updatedAt: true,
          projectId: true,
          project: {
            select: {
              id: true,
              name: true,
              slug: true,
            },
          },
          author: {
            select: {
              id: true,
              name: true,
            },
          },
          tags: {
            where: noteTagAccessWhere(context.user.id),
            select: {
              id: true,
              name: true,
              color: true,
            },
          },
        },
      } satisfies Prisma.NoteUpdateArgs;

      const projectId = existingNote.projectId;
      const updatedNote = seat && projectId ? await prisma.$transaction(async tx => {
        await lockSeatWrite(tx, context, { project: { workspaceId: context.workspace.id, projectId } });
        const planner = await tx.agentSeat.findUnique({ where: { userId: context.user.id }, select: { role: true } });
        if (planner?.role !== 'planner') throw new HandoffError('seat_scope', 'A seat token may not make this change', 403);
        return tx.note.update({
          ...args,
          where: {
            ...args.where,
            AND: [projectNoteEditWhere(context.user.id)],
            ...(access.isOwner && { authorId: context.user.id }),
          },
        });
      }) : await prisma.note.update(args);

      // Fire-and-forget: emit context event for Qdrant sync
      emitContextUpdated(
        {
          id: updatedNote.id,
          title: updatedNote.title,
          content: updatedNote.content,
          type: updatedNote.type,
          scope: updatedNote.scope,
          isAiContext: updatedNote.isAiContext,
          aiContextPriority: updatedNote.aiContextPriority,
          projectId: updatedNote.projectId,
          authorId: context.user.id,
        },
        updatePayload,
        {
          workspaceId: context.workspace.id,
          workspaceName: context.workspace.name,
          workspaceSlug: context.workspace.slug,
          source: 'mcp',
        },
        { async: true }
      ).catch((err) => console.error('Failed to emit context.updated from MCP:', err));

      return NextResponse.json({
        id: updatedNote.id,
        title: updatedNote.title,
        content: updatedNote.content,
        type: updatedNote.type,
        scope: updatedNote.scope,
        isAiContext: updatedNote.isAiContext,
        aiContextPriority: updatedNote.aiContextPriority,
        isPinned: updatedNote.isPinned,
        version: updatedNote.version,
        projectId: updatedNote.projectId,
        projectName: updatedNote.project?.name || null,
        author: updatedNote.author,
        tags: updatedNote.tags,
        createdAt: updatedNote.createdAt,
        updatedAt: updatedNote.updatedAt,
      });
    } catch (error) {
      if (error instanceof HandoffError) {
        return NextResponse.json({ error: error.code, error_description: error.message }, { status: error.status });
      }
      if (error && typeof error === 'object' && 'code' in error && error.code === 'P2025') {
        return NextResponse.json(
          { error: 'context_not_found', error_description: 'Context document not found or edit denied' },
          { status: 404 }
        );
      }
      console.error('Error updating context document:', error);
      return NextResponse.json(
        { error: 'server_error', error_description: 'Internal server error' },
        { status: 500 }
      );
    }
  },
  { requiredScopes: ['context:write'], seatWrites: true }
);

/**
 * DELETE /api/apps/auth/context/[id]
 * Permanently delete a context document. Notes have no trash.
 */
export const DELETE = withAppAuth(
  async (_request: NextRequest, context: AppAuthContext, routeParams: { params: Promise<{ id: string }> }) => {
    try {
      if (!await userHasWorkspaceAccess(context.user.id, context.workspace.id)) {
        return NextResponse.json(
          { error: 'workspace_access_denied', error_description: 'Active workspace access required' },
          { status: 403 }
        );
      }
      const { id } = await routeParams.params;
      const access = await canAccessNote(context.user.id, id);
      // As in the web app, only the author deletes. The note must also be one this API can read:
      // in the token's workspace and not personal.
      const note = access.canDelete ? await prisma.note.findFirst({
        where: {
          id,
          authorId: context.user.id,
          workspaceId: context.workspace.id,
          scope: { in: [NoteScope.WORKSPACE, NoteScope.PUBLIC, NoteScope.PROJECT] },
        },
        select: { id: true, title: true, type: true, isEncrypted: true },
      }) : null;
      if (!note) {
        return NextResponse.json(
          { error: 'context_not_found', error_description: 'Context document not found or delete denied' },
          { status: 404 }
        );
      }
      if (note.isEncrypted || SECRET_TYPES.includes(note.type)) {
        return NextResponse.json(
          { error: 'invalid_request', error_description: 'Cannot delete secret documents via this endpoint' },
          { status: 400 }
        );
      }

      const deleted = await prisma.note.deleteMany({
        where: {
          id: note.id,
          authorId: context.user.id,
          workspaceId: context.workspace.id,
          workspace: { OR: [
            { ownerId: context.user.id },
            { members: { some: { userId: context.user.id, status: true } } },
          ] },
          scope: { in: [NoteScope.WORKSPACE, NoteScope.PUBLIC, NoteScope.PROJECT] },
          type: { notIn: SECRET_TYPES },
          isEncrypted: false,
        },
      });
      if (deleted.count === 0) {
        return NextResponse.json(
          { error: 'context_not_found', error_description: 'Context document not found or delete denied' },
          { status: 404 }
        );
      }

      // Fire-and-forget: emit context event for Qdrant sync
      emitContextDeleted(
        { id: note.id },
        {
          workspaceId: context.workspace.id,
          workspaceName: context.workspace.name,
          workspaceSlug: context.workspace.slug,
          source: 'mcp',
        },
        { async: true }
      ).catch((err) => console.error('Failed to emit context.deleted from MCP:', err));

      return NextResponse.json({ deleted: true, id: note.id, title: note.title });
    } catch (error) {
      console.error('Error deleting context document:', error);
      return NextResponse.json(
        { error: 'server_error', error_description: 'Internal server error' },
        { status: 500 }
      );
    }
  },
  { requiredScopes: ['context:write'] }
);

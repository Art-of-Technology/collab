/**
 * Third-Party App API: Context Endpoints
 * GET /api/apps/auth/context - List context documents with filtering
 * POST /api/apps/auth/context - Create a new context document
 *
 * Required scopes:
 * - context:read for GET
 * - context:write for POST
 */

import { NextRequest, NextResponse } from 'next/server';
import { userHasWorkspaceAccess } from '@/lib/issue-finder';
import { noteAccessWhere } from '@/lib/secrets/access';
import { noteTagAccessWhere, noteTagConnections } from '@/lib/note-tag-access';
import { HandoffError, lockSeatWrite, seatWriteGuard } from '@/lib/agent-seats';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { withAppAuth, AppAuthContext } from '@/lib/apps/auth-middleware';
import { z } from 'zod';
import { NoteType, NoteScope } from '@prisma/client';
import { stripHtmlToPlainText as stripHtml } from '@/lib/html-sanitizer';
import { emitContextCreated } from '@/lib/event-bus';

// Schema for creating context documents
// Note: Default scope is WORKSPACE (not PERSONAL) because PERSONAL context
// are not accessible via MCP API endpoints - this prevents confusion where
// documents cannot be retrieved via the same API
const CreateNoteSchema = z.object({
  title: z.string().min(1).max(500),
  content: z.string(),
  type: z.nativeEnum(NoteType).optional().default(NoteType.GENERAL),
  scope: z.nativeEnum(NoteScope).optional().default(NoteScope.WORKSPACE),
  projectId: z.string().cuid().optional(),
  isAiContext: z.boolean().optional().default(false),
  aiContextPriority: z.number().int().min(0).max(100).optional().default(0),
  tagIds: z.array(z.string()).optional(),
});

/**
 * GET /api/apps/auth/context
 * List context documents accessible to the app user
 */
export const GET = withAppAuth(
  async (request: NextRequest, context: AppAuthContext) => {
    try {
      if (!await userHasWorkspaceAccess(context.user.id, context.workspace.id)) {
        return NextResponse.json(
          { error: 'workspace_access_denied', error_description: 'Active workspace access required' },
          { status: 403 }
        );
      }
      const { searchParams } = new URL(request.url);
      const projectId = searchParams.get('projectId');
      const type = searchParams.get('type') as NoteType | null;
      const scope = searchParams.get('scope') as NoteScope | null;
      const search = searchParams.get('search');
      const isAiContext = searchParams.get('aiContext') === 'true';
      const limit = Math.min(parseInt(searchParams.get('limit') || '50'), 100);
      const offset = parseInt(searchParams.get('offset') || '0');

      // Build where clause - only show context docs accessible via MCP
      // PERSONAL context is excluded (it's private to the owner)
      const where: any = {
        AND: [noteAccessWhere(context.user.id)],
        workspaceId: context.workspace.id,
        scope: { in: [NoteScope.WORKSPACE, NoteScope.PUBLIC, NoteScope.PROJECT] },
      };

      if (projectId) {
        where.projectId = projectId;
      }

      if (type) {
        where.type = type;
      }

      if (scope && scope !== NoteScope.PERSONAL) {
        where.scope = scope;
      }

      if (isAiContext) {
        where.isAiContext = true;
      }

      if (search) {
        where.AND = where.AND || [];
        where.AND.push({
          OR: [
            { title: { contains: search, mode: 'insensitive' } },
            { content: { contains: search, mode: 'insensitive' } },
          ],
        });
      }

      // Exclude secret context types (use secrets endpoint instead)
      const secretTypes: NoteType[] = [NoteType.ENV_VARS, NoteType.API_KEYS, NoteType.CREDENTIALS];

      // Handle type filter: if specific type requested, validate and use it
      // Otherwise, exclude secret types from results
      if (type) {
        // Check if requested type is a secret type
        if (secretTypes.includes(type)) {
          return NextResponse.json(
            { error: 'invalid_type', error_description: 'Use /api/apps/auth/secrets endpoint for secret context documents' },
            { status: 400 }
          );
        }
        where.type = type;
      } else {
        where.type = { notIn: secretTypes };
      }

      const [contextDocs, total] = await Promise.all([
        prisma.note.findMany({
          where,
          skip: offset,
          take: limit,
          orderBy: [
            { aiContextPriority: 'desc' },
            { updatedAt: 'desc' },
          ],
          select: {
            id: true,
            title: true,
            content: true,
            type: true,
            scope: true,
            isAiContext: true,
            aiContextPriority: true,
            isPinned: true,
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
        }),
        prisma.note.count({ where }),
      ]);

      const response = {
        context: contextDocs.map(note => ({
          id: note.id,
          title: note.title,
          excerpt: stripHtml(note.content).substring(0, 500) + (note.content.length > 500 ? '...' : ''),
          type: note.type,
          scope: note.scope,
          isAiContext: note.isAiContext,
          aiContextPriority: note.aiContextPriority,
          isPinned: note.isPinned,
          projectId: note.projectId,
          projectName: note.project?.name || null,
          author: note.author,
          tags: note.tags,
          createdAt: note.createdAt,
          updatedAt: note.updatedAt,
        })),
        total,
        hasMore: offset + contextDocs.length < total,
      };

      return NextResponse.json(response);
    } catch (error) {
      console.error('Error fetching context documents:', error);
      return NextResponse.json(
        { error: 'server_error', error_description: 'Internal server error' },
        { status: 500 }
      );
    }
  },
  { requiredScopes: ['context:read'] }
);

/**
 * POST /api/apps/auth/context
 * Create a new context document
 */
export const POST = withAppAuth(
  async (request: NextRequest, context: AppAuthContext) => {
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
      const body = await request.json();
      const noteData = CreateNoteSchema.parse(body);
      if (seat) {
        if (!noteData.projectId || (body.scope !== undefined && noteData.scope !== NoteScope.PROJECT)) {
          throw new HandoffError('seat_scope', 'A planner may only create project notes', 403);
        }
        noteData.scope = NoteScope.PROJECT;
        await seatWriteGuard(prisma, context, noteData.projectId);
      }

      // Validate project if projectId is provided
      if (noteData.projectId) {
        const project = await prisma.project.findFirst({
          where: {
            id: noteData.projectId,
            workspaceId: context.workspace.id,
          },
        });

        if (!project) {
          return NextResponse.json(
            { error: 'project_not_found', error_description: 'Project not found or access denied' },
            { status: 404 }
          );
        }
      }

      // Validate scope requirements
      if (noteData.scope === NoteScope.PROJECT && !noteData.projectId) {
        return NextResponse.json(
          { error: 'validation_error', error_description: 'Project ID is required for PROJECT scope context documents' },
          { status: 400 }
        );
      }

      // Prevent creating secret context documents via this endpoint
      const secretTypes: NoteType[] = [NoteType.ENV_VARS, NoteType.API_KEYS, NoteType.CREDENTIALS];
      if (secretTypes.includes(noteData.type)) {
        return NextResponse.json(
          { error: 'forbidden', error_description: 'Cannot create secret context documents via this endpoint' },
          { status: 403 }
        );
      }

      const tagConnections = await noteTagConnections(
        context.user.id, noteData.tagIds, context.workspace.id, noteData.projectId || null,
      );
      if (!tagConnections) {
        return NextResponse.json(
          { error: 'forbidden', error_description: 'Invalid note tags' },
          { status: 403 }
        );
      }

      const create = (db: Prisma.TransactionClient) => db.note.create({
        data: {
          title: noteData.title,
          content: noteData.content,
          type: noteData.type,
          scope: noteData.scope,
          projectId: noteData.projectId || null,
          workspaceId: context.workspace.id,
          authorId: context.user.id,
          isAiContext: noteData.isAiContext,
          aiContextPriority: noteData.aiContextPriority,
          isFavorite: false,
          ...(noteData.tagIds && noteData.tagIds.length > 0 && {
            tags: {
              connect: tagConnections,
            },
          }),
        },
        select: {
          id: true,
          title: true,
          content: true,
          type: true,
          scope: true,
          isAiContext: true,
          aiContextPriority: true,
          projectId: true,
          createdAt: true,
          updatedAt: true,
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

      const projectId = noteData.projectId;
      const note = seat && projectId ? await prisma.$transaction(async tx => {
        await lockSeatWrite(tx, context, { project: { workspaceId: context.workspace.id, projectId } });
        const planner = await tx.agentSeat.findUnique({ where: { userId: context.user.id }, select: { role: true } });
        if (planner?.role !== 'planner') throw new HandoffError('seat_scope', 'A seat token may not make this change', 403);
        return create(tx);
      }) : await create(prisma);

      // Fire-and-forget: emit context event for Qdrant sync
      emitContextCreated(
        {
          id: note.id,
          title: note.title,
          content: note.content,
          type: note.type,
          scope: note.scope,
          isAiContext: note.isAiContext,
          aiContextPriority: note.aiContextPriority,
          projectId: note.projectId,
          authorId: context.user.id,
        },
        {
          workspaceId: context.workspace.id,
          workspaceName: context.workspace.name,
          workspaceSlug: context.workspace.slug,
          source: 'mcp',
        },
        { async: true }
      ).catch((err) => console.error('Failed to emit context.created from MCP:', err));

      return NextResponse.json(note, { status: 201 });
    } catch (error) {
      if (error instanceof HandoffError) {
        return NextResponse.json({ error: error.code, error_description: error.message }, { status: error.status });
      }
      if (error instanceof z.ZodError) {
        return NextResponse.json(
          {
            error: 'validation_error',
            error_description: 'Invalid request data',
            details: error.errors,
          },
          { status: 400 }
        );
      }

      console.error('Error creating context document:', error);
      return NextResponse.json(
        { error: 'server_error', error_description: 'Internal server error' },
        { status: 500 }
      );
    }
  },
  { requiredScopes: ['context:write'], seatWrites: true }
);

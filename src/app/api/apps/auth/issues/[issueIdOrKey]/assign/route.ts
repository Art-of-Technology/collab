import { assertLegacyIssueWriteAllowed, ForgeProjectWriteError } from '@/lib/forge/legacy-write-guard';
/**
 * Third-Party App API: Issue Assignment Endpoint
 * POST /api/apps/auth/issues/:issueIdOrKey/assign - Assign/unassign issue
 */

import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { withAppAuth, AppAuthContext } from '@/lib/apps/auth-middleware';
import { tokenIssueReadWhere } from '@/lib/issue-finder';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { getWorkspaceTemplates } from '@/lib/issue-template-store';
import { ISSUE_SHAPE_SELECT, TemplateRefused, issueShape, updateRefusal } from '@/lib/issue-template-enforcement';
import { assertAssignable, HandoffError } from '@/lib/issue-assignee';
import { assertTokenMayAssign, lockSeatWrite } from '@/lib/agent-seats';
import { tellIssueEvent } from '@/lib/notification-issue-events';

const AssignIssueSchema = z.object({
  assigneeId: z.string().cuid().optional(),
  role: z.enum(['ASSIGNEE', 'HELPER']).optional().default('ASSIGNEE'),
  unassign: z.boolean().optional(),
});

/**
 * POST /api/apps/auth/issues/:issueIdOrKey/assign
 * Assign or unassign an issue
 */
export const POST = withAppAuth(
  async (request: NextRequest, context: AppAuthContext, { params }: { params: Promise<{ issueIdOrKey: string }> }) => {
    try {
      const { issueIdOrKey } = await params;
      const body = await request.json();
      const data = AssignIssueSchema.parse(body);

      // Find the issue, by the issue read rule
      const issue = await prisma.issue.findFirst({
        where: {
          ...tokenIssueReadWhere(context),
          OR: [
            { id: issueIdOrKey },
            { issueKey: issueIdOrKey },
          ],
        },
        include: {
          assignee: {
            select: {
              id: true,
              name: true,
              email: true,
            },
          },
        },
      });

      if (!issue) {
        return NextResponse.json(
          { error: 'not_found', error_description: 'Issue not found' },
          { status: 404 }
        );
      }

      await assertLegacyIssueWriteAllowed(issue.id);

      const oldAssigneeId = issue.assigneeId;

      // Handle unassign
      if (data.unassign) {
        const { enforced, templates } = await getWorkspaceTemplates(context.workspace.id);
        await prisma.$transaction(async tx => {
          const before = await tx.issue.findUniqueOrThrow({ where: { id: issue.id }, select: ISSUE_SHAPE_SELECT });
          const refusal = enforced && updateRefusal(templates, issueShape(before), issueShape({ ...before, assigneeId: null }));
          if (refusal) throw new TemplateRefused(refusal);
          await tx.issue.update({
            where: { id: issue.id },
            data: { assigneeId: null },
          });

          // Remove from IssueAssignee if exists
          if (before.assigneeId) {
            await tx.issueAssignee.deleteMany({
              where: {
                issueId: issue.id,
                userId: before.assigneeId,
              },
            });
          }

          // Log activity
          await tx.issueActivity.create({
            data: {
              action: 'UNASSIGNED',
              itemType: 'ISSUE',
              itemId: issue.id,
              userId: context.user.id,
              workspaceId: context.workspace.id,
              fieldName: 'assignee',
              oldValue: before.assigneeId || '',
              newValue: '',
            },
          });
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

        return NextResponse.json({
          message: 'Issue unassigned successfully',
          issue: {
            id: issue.id,
            issueKey: issue.issueKey,
            assignee: null,
          },
        });
      }

      // Validate assignee exists in workspace
      if (!data.assigneeId) {
        return NextResponse.json(
          { error: 'validation_error', error_description: 'assigneeId is required when not unassigning' },
          { status: 400 }
        );
      }

      await assertTokenMayAssign(prisma, context, data.assigneeId, true);
      await assertAssignable(prisma, issue, data.assigneeId);
      const assigneeId = data.assigneeId;

      // Update issue assignee
      const updatedIssue = await prisma.$transaction(async tx => {
        // Decided again with the write (CLB-957): a seat retired since the checks above, or an issue moved out of its project, is refused here.
        await lockSeatWrite(tx, context, { issueId: issue.id, assigneeId });
        const updated = await tx.issue.update({
          where: { id: issue.id },
          data: { assigneeId },
          include: {
            assignee: {
              select: {
                id: true,
                name: true,
                email: true,
                image: true,
              },
            },
          },
        });

        // Create or update IssueAssignee record
        await tx.issueAssignee.upsert({
          where: {
            issueId_userId: {
              issueId: issue.id,
              userId: assigneeId,
            },
          },
          create: {
            issueId: issue.id,
            userId: assigneeId,
            role: data.role || 'ASSIGNEE',
            status: 'APPROVED',
            assignedAt: new Date(),
            approvedAt: new Date(),
            approvedBy: context.user.id,
          },
          update: {
            role: data.role || 'ASSIGNEE',
            status: 'APPROVED',
            approvedAt: new Date(),
            approvedBy: context.user.id,
          },
        });
        return updated;
      });

      // The write is committed: tell the notifier, without waiting for it, when the assignee really changed.
      if (assigneeId !== oldAssigneeId) {
        tellIssueEvent({ kind: 'assigned', issueId: issue.id, actorId: context.user.id, assigneeId });
      }

      // Log activity
      await prisma.issueActivity.create({
        data: {
          action: 'ASSIGNED',
          itemType: 'ISSUE',
          itemId: issue.id,
          userId: context.user.id,
          workspaceId: context.workspace.id,
          fieldName: 'assignee',
          oldValue: oldAssigneeId || '',
          newValue: data.assigneeId,
        },
      });

      return NextResponse.json({
        message: 'Issue assigned successfully',
        issue: {
          id: updatedIssue.id,
          issueKey: updatedIssue.issueKey,
        },
        assignee: updatedIssue.assignee,
        assignment: {
          userId: data.assigneeId,
          role: data.role || 'ASSIGNEE',
          user: updatedIssue.assignee,
        },
      });
    } catch (error) {
      if (error instanceof TemplateRefused) return NextResponse.json(error.refusal, { status: 422 });
      if (error instanceof HandoffError) return NextResponse.json({ error: error.code, error_description: error.message }, { status: error.status });
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') return NextResponse.json({ error: 'issue_conflict', error_description: 'Issue changed; reload and retry' }, { status: 409 });
      if (error instanceof ForgeProjectWriteError) return NextResponse.json({ error: 'forge_connected_project', error_description: error.message }, { status: 409 });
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

      console.error('Error assigning issue:', error);
      return NextResponse.json(
        { error: 'server_error', error_description: 'Internal server error' },
        { status: 500 }
      );
    }
  },
  { requiredScopes: ['issues:write'] }
);

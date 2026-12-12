import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { getCurrentUser } from "@/lib/session";
import { resolveWorkspaceSlug } from '@/lib/slug-resolvers';
import { checkMemberStatusChange } from '@/lib/workspace-membership';

// PATCH /api/workspaces/[workspaceId]/members/[memberId] - Update member status
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ workspaceId: string; memberId: string }> }
) {
  const _params = await params;
  try {
    const user = await getCurrentUser();

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { workspaceId: workspaceSlugOrId, memberId } = _params;
    const body = await request.json();
    const { status } = body;

    if (typeof status !== 'boolean') {
      return NextResponse.json({ error: "Status must be a boolean" }, { status: 400 });
    }

    // Resolve workspace slug/ID to actual workspace ID
    const workspaceId = await resolveWorkspaceSlug(workspaceSlugOrId);
    if (!workspaceId) {
      return NextResponse.json({ error: "Workspace not found" }, { status: 404 });
    }

    return await prisma.$transaction(async tx => {
      const refusal = await checkMemberStatusChange(tx, workspaceId, user.id, memberId);
      if (refusal) return NextResponse.json({ error: refusal.error }, { status: refusal.status });

      const updatedMember = await tx.workspaceMember.update({
        where: {
          id: memberId,
        },
        data: {
          status,
        },
        include: {
          user: {
            select: {
              id: true,
              name: true,
              email: true,
              useCustomAvatar: true,
              avatarAccessory: true,
              avatarBrows: true,
              avatarEyes: true,
              avatarEyewear: true,
              avatarHair: true,
              avatarMouth: true,
              avatarNose: true,
              avatarSkinTone: true,
            },
          },
        },
      });

      return NextResponse.json(updatedMember);
    });
  } catch (error) {
    console.error("Error updating member status:", error);
    return NextResponse.json(
      { error: "Failed to update member status" },
      { status: 500 }
    );
  }
}

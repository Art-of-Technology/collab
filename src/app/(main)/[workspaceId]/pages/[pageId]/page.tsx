import { notFound } from "next/navigation";
import { PageViewer } from "@/components/pages/PageViewer";
import { HostedPageError, readPage } from "@/lib/hosted-pages";
import { prisma } from "@/lib/prisma";
import { getCurrentUser } from "@/lib/session";
import { getWorkspaceAuthority, may } from "@/lib/workspace-authority";

export default async function HostedPage({
  params,
}: {
  params: Promise<{ workspaceId: string; pageId: string }>;
}) {
  const { workspaceId, pageId } = await params;
  const user = await getCurrentUser();
  if (!user) notFound();

  const page = await readPage(user.id, pageId).catch(error => {
    if (error instanceof HostedPageError && error.status === 404) notFound();
    throw error;
  });

  const workspace = await prisma.workspace.findUnique({
    where: { id: page.workspaceId },
    select: { name: true, slug: true, ownerId: true },
  });
  if (!workspace || (workspaceId !== page.workspaceId && workspaceId !== workspace.slug)) notFound();

  const [author, authority] = await Promise.all([
    prisma.user.findUnique({ where: { id: page.createdById }, select: { name: true } }),
    getWorkspaceAuthority(user.id, page.workspaceId),
  ]);
  const canManage = user.id === page.ownerId || may(authority, "content.manage");
  const members = canManage ? await prisma.user.findMany({
    where: {
      id: { not: page.ownerId },
      OR: [
        { id: workspace.ownerId },
        { workspaceMemberships: { some: { workspaceId: page.workspaceId, status: true } } },
      ],
    },
    select: { id: true, name: true, email: true },
    orderBy: { name: "asc" },
  }) : [];

  return (
    <PageViewer
      id={page.id}
      title={page.title}
      author={author?.name || "Unknown author"}
      version={page.version}
      issueHref={page.issueId ? `/${encodeURIComponent(workspace.slug)}/issues/${encodeURIComponent(page.issueId)}` : undefined}
      management={canManage ? {
        updatedAt: page.updatedAt.toISOString(),
        workspaceName: workspace.name,
        visibility: page.visibility,
        sharedWith: page.sharedWith,
        members: members.map(member => ({ id: member.id, name: member.name || member.email || member.id })),
        isOwner: user.id === page.ownerId,
      } : undefined}
    />
  );
}

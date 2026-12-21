export type PageFacts = {
  workspaceId: string;
  visibility: 'PRIVATE' | 'WORKSPACE' | 'PEOPLE';
  ownerId: string;
  createdById: string;
  sharedUserIds: string[];
};

export function mayReplacePage(userId: string, page: PageFacts) {
  return userId === page.ownerId || userId === page.createdById;
}

export function mayReadPage(userId: string, isWorkspaceMember: boolean, page: PageFacts) {
  return isWorkspaceMember && (page.visibility === 'WORKSPACE' || mayReplacePage(userId, page)
    || (page.visibility === 'PEOPLE' && page.sharedUserIds.includes(userId)));
}

export function mayManagePage(userId: string, isWorkspaceAdmin: boolean, page: PageFacts) {
  return userId === page.ownerId || isWorkspaceAdmin;
}

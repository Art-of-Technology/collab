-- CreateEnum
CREATE TYPE "PageVisibility" AS ENUM ('PRIVATE', 'WORKSPACE', 'PEOPLE');

-- CreateTable
CREATE TABLE "HostedPage" (
    "id" TEXT NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "projectId" TEXT,
    "issueId" TEXT,
    "storageUrl" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "visibility" "PageVisibility" NOT NULL DEFAULT 'PRIVATE',
    "createdById" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),
    "deletedById" TEXT,

    CONSTRAINT "HostedPage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HostedPageShare" (
    "id" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "sharedById" TEXT NOT NULL,
    "sharedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HostedPageShare_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "HostedPage_workspaceId_projectId_idx" ON "HostedPage"("workspaceId", "projectId");

-- CreateIndex
CREATE INDEX "HostedPage_issueId_idx" ON "HostedPage"("issueId");

-- CreateIndex
CREATE INDEX "HostedPage_deletedAt_idx" ON "HostedPage"("deletedAt");

-- CreateIndex
CREATE INDEX "HostedPageShare_userId_idx" ON "HostedPageShare"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "HostedPageShare_pageId_userId_key" ON "HostedPageShare"("pageId", "userId");

-- AddForeignKey
ALTER TABLE "HostedPage" ADD CONSTRAINT "HostedPage_deletedById_fkey" FOREIGN KEY ("deletedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HostedPage" ADD CONSTRAINT "HostedPage_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HostedPage" ADD CONSTRAINT "HostedPage_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HostedPage" ADD CONSTRAINT "HostedPage_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HostedPage" ADD CONSTRAINT "HostedPage_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HostedPage" ADD CONSTRAINT "HostedPage_issueId_fkey" FOREIGN KEY ("issueId") REFERENCES "Issue"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HostedPageShare" ADD CONSTRAINT "HostedPageShare_sharedById_fkey" FOREIGN KEY ("sharedById") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HostedPageShare" ADD CONSTRAINT "HostedPageShare_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HostedPageShare" ADD CONSTRAINT "HostedPageShare_pageId_fkey" FOREIGN KEY ("pageId") REFERENCES "HostedPage"("id") ON DELETE CASCADE ON UPDATE CASCADE;


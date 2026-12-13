-- Grant SELECT, INSERT, UPDATE, DELETE on both new tables to the application role in the window.
BEGIN;

CREATE TABLE "ProjectProductOwner" (
  "id" TEXT NOT NULL,
  "projectId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "addedById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ProjectProductOwner_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ProjectProductOwner_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ProjectProductOwner_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ProjectProductOwner_addedById_fkey" FOREIGN KEY ("addedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "ProjectProductOwner_projectId_userId_key" ON "ProjectProductOwner"("projectId", "userId");

ALTER TABLE "AgentRun" ADD COLUMN "reason" TEXT;

CREATE TABLE "AgentWake" (
  "id" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "issueId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "runId" TEXT,
  CONSTRAINT "AgentWake_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AgentWake_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "AgentWake_issueId_fkey" FOREIGN KEY ("issueId") REFERENCES "Issue"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "AgentWake_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "AgentWake_runId_fkey" FOREIGN KEY ("runId") REFERENCES "AgentRun"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "AgentWake_workspaceId_userId_runId_idx" ON "AgentWake"("workspaceId", "userId", "runId");
CREATE INDEX "AgentWake_issueId_createdAt_idx" ON "AgentWake"("issueId", "createdAt");

COMMIT;

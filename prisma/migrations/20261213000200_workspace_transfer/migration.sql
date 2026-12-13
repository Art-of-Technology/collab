-- Dated workspace handovers (CLB-1426). Additive: no existing row changes and history starts empty.
-- The user IDs carry no foreign key so an account can still be deleted; the workspace's deletion removes its history.
-- Grant SELECT and INSERT on the new table to the application role in the window; entries are never edited.
BEGIN;

CREATE TABLE "WorkspaceTransfer" (
  "id" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "previousOwnerId" TEXT NOT NULL,
  "newOwnerId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "WorkspaceTransfer_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "WorkspaceTransfer_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "WorkspaceTransfer_workspaceId_createdAt_idx" ON "WorkspaceTransfer"("workspaceId", "createdAt");

COMMIT;

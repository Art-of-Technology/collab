-- After rehearsal and backup verification, Release may grant SELECT, INSERT, UPDATE, DELETE on these four tables to the application role in the approved stopped-app window.
-- For rollback, revert the app and stop the worker. If search was activated, Release must save and verify a separate copy of "SearchEmbeddingUsage" before dropping the tables.
-- DROP TABLE "SearchIndexItem", "SearchIndexWorkspace", "SearchIndexCollection", "SearchEmbeddingUsage";
BEGIN;
SET LOCAL lock_timeout = '2s';

CREATE TABLE "SearchIndexCollection" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "model" TEXT NOT NULL,
  "dimensions" INTEGER NOT NULL,
  "status" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "activatedAt" TIMESTAMP(3),
  "retiredAt" TIMESTAMP(3),
  CONSTRAINT "SearchIndexCollection_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "SearchIndexItem" (
  "id" TEXT NOT NULL,
  "collectionId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "projectId" TEXT,
  "sourceKind" TEXT NOT NULL,
  "sourceId" TEXT NOT NULL,
  "state" TEXT NOT NULL DEFAULT 'PENDING',
  "priority" INTEGER NOT NULL DEFAULT 0,
  "sourceUpdatedAt" TIMESTAMP(3) NOT NULL,
  "indexedSourceUpdatedAt" TIMESTAMP(3),
  "contentHash" VARCHAR(64),
  "parts" INTEGER NOT NULL DEFAULT 0,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastErrorCode" VARCHAR(64),
  "indexedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SearchIndexItem_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "SearchIndexWorkspace" (
  "id" TEXT NOT NULL,
  "collectionId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "sweptThrough" TIMESTAMP(3) NOT NULL,
  "fillRequestedAt" TIMESTAMP(3),
  "fillCompletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SearchIndexWorkspace_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "SearchEmbeddingUsage" (
  "id" TEXT NOT NULL,
  "month" TEXT NOT NULL,
  "model" TEXT NOT NULL,
  "purpose" TEXT NOT NULL,
  "tokens" BIGINT NOT NULL DEFAULT 0,
  "requests" INTEGER NOT NULL DEFAULT 0,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SearchEmbeddingUsage_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SearchIndexCollection_name_key" ON "SearchIndexCollection"("name");

CREATE INDEX "SearchIndexItem_claim_idx" ON "SearchIndexItem"("collectionId", "state", "priority", "sourceUpdatedAt" DESC);

CREATE INDEX "SearchIndexItem_counts_idx" ON "SearchIndexItem"("collectionId", "workspaceId", "sourceKind", "state");

CREATE UNIQUE INDEX "SearchIndexItem_collectionId_sourceKind_sourceId_key" ON "SearchIndexItem"("collectionId", "sourceKind", "sourceId");

CREATE UNIQUE INDEX "SearchIndexWorkspace_collectionId_workspaceId_key" ON "SearchIndexWorkspace"("collectionId", "workspaceId");

CREATE UNIQUE INDEX "SearchEmbeddingUsage_month_model_purpose_key" ON "SearchEmbeddingUsage"("month", "model", "purpose");

ALTER TABLE "SearchIndexItem" ADD CONSTRAINT "SearchIndexItem_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "SearchIndexCollection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "SearchIndexWorkspace" ADD CONSTRAINT "SearchIndexWorkspace_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "SearchIndexCollection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The empty database bootstrap also installs these rules, which Prisma cannot express.
CREATE UNIQUE INDEX "SearchIndexCollection_one_active" ON "SearchIndexCollection" ("status") WHERE "status" = 'ACTIVE';
ALTER TABLE "SearchIndexCollection"
  ADD CONSTRAINT "SearchIndexCollection_status_check" CHECK ("status" IN ('BUILDING', 'ACTIVE', 'RETIRED')),
  ADD CONSTRAINT "SearchIndexCollection_dimensions_check" CHECK ("dimensions" > 0);

ALTER TABLE "SearchIndexItem"
  ADD CONSTRAINT "SearchIndexItem_kind_check" CHECK ("sourceKind" IN ('issue', 'note', 'comment', 'exitNote')),
  ADD CONSTRAINT "SearchIndexItem_state_check" CHECK ("state" IN ('PENDING', 'INDEXED', 'FAILED', 'DELETE_PENDING')),
  ADD CONSTRAINT "SearchIndexItem_counts_check" CHECK ("parts" >= 0 AND "attempts" >= 0),
  ADD CONSTRAINT "SearchIndexItem_hash_check" CHECK ("contentHash" ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT "SearchIndexItem_error_check" CHECK ("lastErrorCode" ~ '^[a-z][a-z0-9_]{0,63}$');

ALTER TABLE "SearchEmbeddingUsage"
  ADD CONSTRAINT "SearchEmbeddingUsage_month_check" CHECK ("month" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  ADD CONSTRAINT "SearchEmbeddingUsage_purpose_check" CHECK ("purpose" IN ('index', 'query')),
  ADD CONSTRAINT "SearchEmbeddingUsage_counts_check" CHECK ("tokens" >= 0 AND "requests" >= 0);
COMMIT;

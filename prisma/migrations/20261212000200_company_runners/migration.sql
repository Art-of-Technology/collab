-- Grant SELECT, INSERT, UPDATE, DELETE on "AgentSeatRoom" to the application role in the window.
BEGIN;

ALTER TABLE "AgentRunner" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'person';
ALTER TABLE "AgentRun"
  ADD COLUMN "runnerId" TEXT,
  ADD COLUMN "account" TEXT,
  ADD CONSTRAINT "AgentRun_runnerId_fkey" FOREIGN KEY ("runnerId") REFERENCES "AgentRunner"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "AgentSeatRoom" (
  "id" TEXT NOT NULL,
  "seatId" TEXT NOT NULL,
  "runnerId" TEXT NOT NULL,
  "room" INTEGER NOT NULL,
  "program" TEXT,
  "at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AgentSeatRoom_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AgentSeatRoom_seatId_fkey" FOREIGN KEY ("seatId") REFERENCES "AgentSeat"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "AgentSeatRoom_runnerId_fkey" FOREIGN KEY ("runnerId") REFERENCES "AgentRunner"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "AgentSeatRoom_seatId_runnerId_key" ON "AgentSeatRoom"("seatId", "runnerId");

-- Rules Prisma cannot model, also applied by the empty database bootstrap.
ALTER TABLE "AgentRunner" ADD CONSTRAINT "AgentRunner_kind_check" CHECK (
  "kind" = 'person' OR ("kind" = 'company' AND "workspaceId" IS NOT NULL AND "ownerId" IS NULL)
);
ALTER TABLE "AgentSeatRoom" ADD CONSTRAINT "AgentSeatRoom_room_check" CHECK ("room" BETWEEN 0 AND 100);
CREATE UNIQUE INDEX "AgentRun_one_live_per_seat" ON "AgentRun"("seatId") WHERE "endedAt" IS NULL AND "state" IN ('running', 'waiting');
COMMIT;

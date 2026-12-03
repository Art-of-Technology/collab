ALTER TABLE "IssueNotificationSetting"
  ADD COLUMN "onSeatAssigned" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "onSeatStatus" BOOLEAN NOT NULL DEFAULT false;

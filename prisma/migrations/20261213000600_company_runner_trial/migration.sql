-- Keep the selected ID after a seat is retired or deleted. A null ID means all
-- otherwise eligible seats, so a foreign key with ON DELETE SET NULL is unsafe.
BEGIN;
ALTER TABLE "AgentRunner"
  ADD COLUMN "trialSeatId" TEXT,
  ADD COLUMN "trialUsedAt" TIMESTAMP(3);

ALTER TABLE "AgentRunner" ADD CONSTRAINT "AgentRunner_trial_check" CHECK (
  ("trialSeatId" IS NULL AND "trialUsedAt" IS NULL) OR
  ("trialSeatId" IS NOT NULL AND "trialSeatId" ~ '[^[:space:]]'
   AND "kind" = 'company' AND "workspaceId" IS NOT NULL AND "admittedAt" IS NOT NULL)
);

-- Admission may set the scope. Checkout may stamp first use once. Neither a
-- later settings change nor removal of a run or issue can restore the trial.
CREATE FUNCTION "guard_runner_trial"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD."workspaceId" IS NOT NULL AND OLD."trialSeatId" IS DISTINCT FROM NEW."trialSeatId")
    OR (OLD."trialSeatId" IS NOT NULL AND OLD."workspaceId" IS DISTINCT FROM NEW."workspaceId")
    OR (OLD."trialUsedAt" IS NOT NULL AND OLD."trialUsedAt" IS DISTINCT FROM NEW."trialUsedAt") THEN
    RAISE EXCEPTION 'A runner trial cannot be moved or reset' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "guard_runner_trial"
  BEFORE UPDATE OF "workspaceId", "trialSeatId", "trialUsedAt" ON "AgentRunner"
  FOR EACH ROW EXECUTE FUNCTION "guard_runner_trial"();
COMMIT;

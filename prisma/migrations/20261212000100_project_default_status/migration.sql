BEGIN;

LOCK TABLE "ProjectStatus" IN SHARE MODE;

DO $$
DECLARE
  affected_projects bigint;
BEGIN
  SELECT count(*) INTO affected_projects
  FROM (
    SELECT "projectId"
    FROM "ProjectStatus"
    WHERE "isDefault"
    GROUP BY "projectId"
    HAVING count(*) > 1
  ) AS duplicates;

  IF affected_projects > 0 THEN
    RAISE EXCEPTION 'Projects with multiple default statuses: %', affected_projects;
  END IF;
END $$;

CREATE UNIQUE INDEX "ProjectStatus_one_default" ON "ProjectStatus" ("projectId") WHERE "isDefault";

COMMIT;

-- UEE-4.2B — a reliable n8n execution lifecycle.
--
-- ADDITIVE: three nullable columns and two indexes on "N8nExecution", plus one
-- conservative backfill. No column is altered or dropped, so a release from
-- before this stage starts against this database unchanged (it never reads the
-- new columns). Rolling back never undoes this migration.
--
--   transmitted_at     when JARVIS reached the point of sending the outbound
--                      request, written immediately BEFORE it is dispatched.
--                      NULL means the request provably never left: only then
--                      may a failed attempt be retried. Non-NULL is never
--                      retried automatically.
--   timed_out_at       when the 30-minute sweep marked the run TIMED_OUT. A late
--                      signed callback may still settle the run; this keeps the
--                      moment it timed out after status has moved on.
--   tool_execution_id  the executor's id for the call that triggered the run,
--                      so a confirmed callback can resolve the task that ran it.
--
-- The (status, triggered_at) index serves the stale-run sweep; the
-- (user_id, tool_execution_id) index serves the callback's task lookup.

-- AlterTable
ALTER TABLE "N8nExecution" ADD COLUMN     "transmitted_at" TIMESTAMP(3),
ADD COLUMN     "timed_out_at" TIMESTAMP(3),
ADD COLUMN     "tool_execution_id" TEXT;

-- CreateIndex
CREATE INDEX "N8nExecution_status_triggered_at_idx" ON "N8nExecution"("status", "triggered_at");

-- CreateIndex
CREATE INDEX "N8nExecution_user_id_tool_execution_id_idx" ON "N8nExecution"("user_id", "tool_execution_id");

-- Backfill. Every row written before this migration has no record of whether
-- its request was sent. A trigger that was sent and then looked "not sent"
-- would be retried, and a retry can start a workflow twice, so the safe
-- reading is the conservative one: treat every existing row as transmitted.
-- Nothing already recorded becomes retryable or becomes "provably not sent".
UPDATE "N8nExecution" SET "transmitted_at" = "triggered_at" WHERE "transmitted_at" IS NULL;

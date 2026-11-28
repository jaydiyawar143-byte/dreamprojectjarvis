-- Phase B.1 — what somebody declared about a registered workflow.
--
-- ADDITIVE: two nullable columns on "N8nWorkflow". No column is changed or
-- removed and no data is moved. An existing row has neither, which reads as no
-- description and an UNKNOWN input contract; nothing is invented for it.
--
-- "input_contract" holds only a contract the application validated (field
-- names, types, bounds and short descriptions). No credential, webhook secret,
-- node setting or workflow source is stored.
ALTER TABLE "N8nWorkflow" ADD COLUMN     "description" TEXT,
ADD COLUMN     "input_contract" JSONB;

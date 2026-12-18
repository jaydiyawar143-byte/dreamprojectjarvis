-- Conversation archive. Apply AFTER 20261215120000_proposals.
--
-- ADDITIVE: one nullable column. No existing row changes; null means active.

ALTER TABLE "Conversation" ADD COLUMN "archivedAt" TIMESTAMP(3);

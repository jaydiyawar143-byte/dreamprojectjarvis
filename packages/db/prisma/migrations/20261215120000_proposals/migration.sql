-- Proposals — client proposals JARVIS made from a sentence. Apply AFTER
-- 20261126240000_phaseb3_n8n_access_requests.
--
-- ADDITIVE: one new table. No existing table or row is touched. Proposal
-- settings live in the existing "UserSetting" table (key "prefs:proposals").

CREATE TABLE "Proposal" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "client_name" TEXT NOT NULL,
    "document" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Proposal_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "Proposal_user_id_created_at_idx" ON "Proposal"("user_id", "created_at");

ALTER TABLE "Proposal" ADD CONSTRAINT "Proposal_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

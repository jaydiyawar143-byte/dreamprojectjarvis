-- Phase B.3 — workflow access requests. Apply AFTER
-- 20261126180000_phaseb2_n8n_grants_and_binding.
--
-- ADDITIVE: one new table. No existing table or row is touched, and no request,
-- assignment or grant is created. An assignment stays a row of "N8nWorkflow".

CREATE TABLE "N8nWorkflowAccessRequest" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "requester_id" TEXT NOT NULL,
    "instance_key" TEXT NOT NULL,
    "entry_id" TEXT NOT NULL,
    "version_id" TEXT NOT NULL,
    "workflow_name" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "pending_key" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_at" TIMESTAMP(3),
    "decided_by_id" TEXT,

    CONSTRAINT "N8nWorkflowAccessRequest_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "N8nWorkflowAccessRequest_status_check" CHECK ("status" IN ('PENDING', 'APPROVED', 'REJECTED'))
);

-- Set only while PENDING (NULLs never collide): one waiting request per
-- organization, connection, member, workflow and version.
CREATE UNIQUE INDEX "N8nWorkflowAccessRequest_pending_key_key"
    ON "N8nWorkflowAccessRequest"("pending_key");

CREATE INDEX "N8nWorkflowAccessRequest_tenant_id_instance_key_status_crea_idx"
    ON "N8nWorkflowAccessRequest"("tenant_id", "instance_key", "status", "created_at");

CREATE INDEX "N8nWorkflowAccessRequest_tenant_id_requester_id_idx"
    ON "N8nWorkflowAccessRequest"("tenant_id", "requester_id");

ALTER TABLE "N8nWorkflowAccessRequest" ADD CONSTRAINT "N8nWorkflowAccessRequest_tenant_id_requester_id_fkey"
    FOREIGN KEY ("tenant_id", "requester_id") REFERENCES "TenantMembership"("tenant_id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;

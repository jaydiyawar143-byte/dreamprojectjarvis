-- Phase B.2 — workflow connection identity, version review and Organization
-- permission grants. Apply AFTER 20261126120000_phaseb1_n8n_workflow_metadata.
--
-- ADDITIVE: four nullable columns on "N8nWorkflow" and one new table. Nothing is
-- changed, removed or back-filled, and no grant is created.
--
-- An existing row records no Organization and no instance. It is therefore bound
-- to nothing: it is not listed and not run until it is approved again through the
-- Automation Library. Its connection is never guessed.

ALTER TABLE "N8nWorkflow" ADD COLUMN "tenant_id" TEXT,
ADD COLUMN "instance_key" TEXT,
ADD COLUMN "metadata_version_id" TEXT,
ADD COLUMN "observed_version_id" TEXT;

CREATE TABLE "N8nWorkflowGrant" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "instance_key" TEXT NOT NULL,
    "permission" TEXT NOT NULL,
    "granted_by_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "N8nWorkflowGrant_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "N8nWorkflowGrant_permission_check" CHECK ("permission" IN ('workflow_read', 'workflow_execute'))
);

CREATE UNIQUE INDEX "N8nWorkflowGrant_tenant_id_user_id_instance_key_permission_key"
    ON "N8nWorkflowGrant"("tenant_id", "user_id", "instance_key", "permission");

-- A grant belongs to a membership: removing the member removes their grants, so
-- adding them again later starts from nothing.
ALTER TABLE "N8nWorkflowGrant" ADD CONSTRAINT "N8nWorkflowGrant_tenant_id_user_id_fkey"
    FOREIGN KEY ("tenant_id", "user_id") REFERENCES "TenantMembership"("tenant_id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;

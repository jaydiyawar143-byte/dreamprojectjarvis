import { PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log:
      process.env.NODE_ENV === "development"
        ? ["query", "error", "warn"]
        : ["error"],
  });

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;

export * from "@prisma/client";
export {
  ApprovalParamsSealingUnavailableError,
  PrismaApprovalRepository,
  SharedConnectionOwnerUnavailableError,
  type ApprovalForDecision,
} from "./repositories/approval-repository.js";
export { PrismaAuditRepository } from "./repositories/audit-repository.js";
// Phase 19.6 — the Windows desktop agent: devices, grants, commands, nonces.
export {
  PrismaDesktopRepository,
  type DesktopCommandRecord,
  type DesktopCommandState,
  type DesktopCommandTransition,
  type DesktopDeviceRecord,
  type DesktopDeviceState,
  type DesktopGrantRecord,
  type DesktopGrantState,
  type NewDesktopDevice,
} from "./repositories/desktop-repository.js";
export { PrismaUserRepository } from "./repositories/user-repository.js";
export { PrismaRefreshTokenRepository } from "./repositories/refresh-token-repository.js";
export { PrismaConversationRepository } from "./repositories/conversation-repository.js";
export type { CreateConversationInput, AddMessageInput } from "./repositories/conversation-repository.js";
export { PrismaMemoryRepository } from "./repositories/memory-repository.js";
export { PrismaToolExecutionRepository } from "./repositories/tool-execution-repository.js";
export {
  PrismaRecommendationRepository,
  DuplicateRecommendationError,
} from "./repositories/recommendation-repository.js";
export {
  PrismaOutcomeRepository,
  DuplicateOutcomeError,
  FinalizedOutcomeImmutableError,
} from "./repositories/outcome-repository.js";
export { PrismaKnowledgeRepository } from "./repositories/knowledge-repository.js";
export {
  PrismaGoogleConnectionRepository,
  PrismaOAuthStateRepository,
} from "./repositories/google-connection-repository.js";
export { PrismaWhatsAppRepository } from "./repositories/whatsapp-repository.js";
export { PrismaN8nRepository } from "./repositories/n8n-repository.js";
export { PrismaN8nGrantRepository } from "./repositories/n8n-grant-repository.js";
export { PrismaN8nAccessRepository } from "./repositories/n8n-access-repository.js";

// UI V2 — per-user third-party credentials (encrypted envelopes at rest).
export { PrismaCredentialRepository, type StoredCredential } from "./repositories/credential-repository.js";

// V3 — Command Center: tasks/reminders and per-user dashboard preferences.
export {
  PrismaTaskRepository,
  type TaskRecord,
  type TaskPriority,
  type CreateTaskInput,
  type UpdateTaskInput,
  type TaskStatusCounts,
  type AgentWorkRows,
  AGENT_WORK_ACTIVE_LIMIT,
} from "./repositories/task-repository.js";
export { PrismaPreferenceRepository } from "./repositories/preference-repository.js";
// Phase 14 — projects: the scope a memory may belong to.
export { PrismaProjectRepository } from "./repositories/project-repository.js";
export {
  PrismaMapsUsageRepository,
  currentPeriod,
  type MapsService,
  type MapsServiceUsage,
  type MapsUserUsage,
} from "./repositories/maps-usage-repository.js";

// Per-user integration enable/disable, service selection and last-sync marker.
export {
  PrismaIntegrationStateRepository,
  type IntegrationState,
} from "./repositories/integration-state-repository.js";

// Phase 13 — durable confirmation state for external writes.
export { PrismaConfirmationRepository } from "./repositories/confirmation-repository.js";

// S7 Step 8 — the controlled Memory vector backfill. Operator-driven only
// (apps/api/scripts/s7-memory-backfill); nothing in the runtime calls it.
export {
  planMemoryVectorBackfill,
  applyMemoryVectorCastBatch,
  rollbackMemoryVectorCastBatch,
  reembedMemoryVectors,
  rollbackMemoryVectorReembed,
  BACKFILL_EMBEDDING_DIMENSIONS,
  SUSPICIOUS_SIMILARITY,
  SUSPICIOUS_MIN_GAP_SECONDS,
  type MemoryBackfillPlan,
  type MemoryBackfillScope,
  type MemoryVectorCastResult,
  type MemoryVectorCastRow,
  type MemoryVectorReembedResult,
  type MemoryVectorRollbackResult,
} from "./maintenance/memory-vector-backfill.js";
// Phase 15 — the marketing workspace: campaigns, content, reports, research.
export {
  PrismaMarketingRepository,
  PostRecordedElsewhereError,
  type CampaignWrite,
  type ContentWrite,
  type ContentPatch,
  type ContentFilter,
  type VerifiedPublication,
  type PublishClaim,
  type PublishDecisionRecord,
  type ResearchWrite,
  type ReportWrite,
} from "./repositories/marketing-repository.js";
export { PrismaProposalRepository, type ProposalRow, type ProposalSummaryRow } from "./repositories/proposal-repository.js";

// Phase 17 Stage 3A — tenants (Organizations). The repository READS what an
// authorization boundary asks on every protected request. The writer is
// operator-driven only (apps/api/scripts/tenant-admin): nothing in the
// runtime creates or changes a tenant, a membership or a connector owner.
export { PrismaTenantRepository } from "./repositories/tenant-repository.js";
// Phase 18, Stage 18.1 — the Automation Library: catalog entries, the scan
// checkpoint and its lease, and the run history.
export { PrismaAutomationLibraryRepository } from "./repositories/automation-library-repository.js";
export { PrismaAutomationDraftRepository } from "./repositories/automation-draft-repository.js";
export {
  runTenantAdminCommand,
  validateTenantAdminCommand,
  TENANT_ADMIN_VERBS,
  type TenantAdminCommand,
  type TenantAdminVerb,
  type TenantAdminResult,
  type TenantAdminRefusalCode,
  type TenantAdminDetail,
  type TenantAdminOptions,
  type TenantAuditRow,
} from "./maintenance/tenant-admin.js";

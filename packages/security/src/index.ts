export { AuthService } from "./auth.js";
export { PermissionService } from "./permissions.js";
export {
  authorizeAutomationOperation,
  classifyAutomationRisk,
  capabilityKindForRisk,
  grantsForTenantRole,
  AUTOMATION_PERMISSIONS,
  type AutomationSurface,
  type AutomationPermission,
  type AutomationCallSubject,
  type AutomationResourceScope,
  type AutomationAuthzInput,
  type AutomationAuthzDecision,
  type AutomationAuthzDenyCode,
} from "./automation-authz.js";
export {
  authorizeSharedConnection,
  authorizeIndependentApproval,
  sharedConnectionGrantsFor,
  rolesHoldingSharedPermission,
  sharedWriteScope,
  SHARED_CONNECTION_OPERATIONS,
  type SharedConnectionOperation,
  type SharedConnectionPermission,
  type SharedConnectionSubject,
  type SharedConnectionAuthzInput,
  type SharedConnectionAuthzDecision,
  type SharedConnectionDenyCode,
  // n8n Phase B.2
  n8nWorkflowPermissions,
  N8N_GRANTABLE_BY_ROLE,
} from "./shared-connection-authz.js";
export { AuditLogger, redactAuditParams, type AuditObserver } from "./audit.js";
export { ApprovalService } from "./approval.js";
export { ToolApprovalService } from "./tool-approval.js";
export type { ToolApprovalConfig } from "./tool-approval.js";
export { PasswordHasher } from "./password.js";
export { TokenService } from "./tokens.js";
export { AuthService as AuthManager } from "./auth-service.js";
export {
  EncryptionService,
  EncryptionError,
  parseKey,
  generateKey,
  safeEqual,
  type EncryptionKey,
  type EncryptionErrorCode,
} from "./crypto.js";

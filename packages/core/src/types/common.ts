import { z } from "zod";
import { ToolPermissionSchema, type ToolPermission, type RiskLevel } from "./tool.js";
import type { SharedConnectionScope } from "./tenant.js";
import { N8nApprovalBindingSchema, type N8nApprovedRun } from "../n8n-approval-binding.js";

export const RoleSchema = {
  OWNER: "owner",
  ADMIN: "admin",
  MEMBER: "member",
  VIEWER: "viewer",
} as const;

export type Role = (typeof RoleSchema)[keyof typeof RoleSchema];

export const RoleZodSchema = z.enum(["owner", "admin", "member", "viewer"]);

export const PermissionSchema = z.object({
  resource: z.string(),
  action: ToolPermissionSchema,
});

export type Permission = z.infer<typeof PermissionSchema>;

export const ApprovalStatusSchema = z.enum([
  "pending",
  "approved",
  "consumed",
  "rejected",
  "expired",
]);

export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

// ---------------------------------------------------------------------------
// PHASE 10.7 — ONE authoritative approval TTL.
//
// Every code path that creates or validates an approval MUST derive expiry
// from this single constant. Previous implementations used divergent values
// (e.g. a 10-minute default in the security package vs a hardcoded 1-hour
// value in the executor); those are consolidated here so an approval's
// lifetime is predictable for humans and identical across all surfaces.
// Expiry is never extended automatically.
// ---------------------------------------------------------------------------
export const APPROVAL_TTL_MS = 10 * 60 * 1000;

export const ApprovalSchema = z.object({
  id: z.string(),
  userId: z.string(),
  agentId: z.string().optional(),
  conversationId: z.string().optional(),
  toolId: z.string(),
  action: z.string(),
  params: z.record(z.unknown()),
  // SHA-256 hex of canonical(params) — binds the approval to the exact
  // parameters a human approved. Absent on legacy approvals, which must
  // never authorize approval-gated (write) tool execution.
  paramsHash: z.string().optional(),
  riskLevel: z.string().optional(),
  status: ApprovalStatusSchema,
  expiresAt: z.string().datetime(),
  resolvedAt: z.string().datetime().nullable().optional(),
  createdAt: z.string().datetime(),
  // Phase 17 multi-business hardening. Set ONLY by the approval store, from
  // the owner record, when the approval is for a write through a shared
  // connection (`SHARED_CONNECTION_TOOLS`): the Organization the write acts
  // for. Such an approval is decided by one of that Organization's owners or
  // admins who is not the requester — never by the requester. Never read from
  // a request.
  tenantId: z.string().optional(),
  // A3 — set ONLY by the approval store, from the requester's own row, for
  // n8n.trigger: the destination that was approved. Never read from a request.
  binding: N8nApprovalBindingSchema.optional(),
  /** Who decided it, when someone other than the requester did. */
  decidedById: z.string().optional(),
});

export type Approval = z.infer<typeof ApprovalSchema>;

/** True when only someone other than the requester may approve this. */
export function needsIndependentApproval(approval: Pick<Approval, "tenantId">): boolean {
  return typeof approval.tenantId === "string" && approval.tenantId.length > 0;
}

export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  createdAt: Date;
  updatedAt: Date;
}

export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  message?: string;
  timestamp: string;
}

export interface PaginatedResponse<T> extends ApiResponse<T[]> {
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export interface AuditEntry {
  id: string;
  timestamp: Date;
  userId: string;
  agentId?: string;
  toolId?: string;
  action: string;
  parameters?: Record<string, unknown>;
  result: "success" | "failure" | "rejected" | "pending";
  traceId?: string;
  ipAddress?: string;
  metadata?: Record<string, unknown>;
}

export interface AuditQueryFilters {
  userId?: string;
  agentId?: string;
  toolId?: string;
  startDate?: Date;
  endDate?: Date;
  /**
   * Sprint 9.5 — page size. Repositories clamp this to their own ceiling, so a
   * caller can ask for less but never for an unbounded scan.
   */
  limit?: number;
}

export interface IApprovalRepository {
  create(data: Omit<Approval, "id" | "status" | "createdAt">): Promise<Approval>;
  findById(id: string): Promise<Approval | null>;
  updateStatus(id: string, status: ApprovalStatus, resolvedAt?: string): Promise<Approval | null>;
  findPending(): Promise<Approval[]>;
  findExistingForTool(toolId: string, userId: string): Promise<Approval | null>;
  /**
   * Phase 11.6A: optional user-scoped listing used by
   * IApprovalManager.findApprovalsForTool. When absent, managers degrade
   * to single-candidate lookups.
   */
  listByUser?(
    userId: string,
    options?: { status?: ApprovalStatus; page?: number; limit?: number }
  ): Promise<{ items: Approval[]; total: number }>;
}

// ---------------------------------------------------------------------------
// One-time approval consumption (Phase 10.3)
// ---------------------------------------------------------------------------
// An approval is a ONE-TIME authorization for one exact tool execution.
// Consumption must be database-atomic and verify ALL of: approval id, user,
// tool, paramsHash, APPROVED state and expiry. CONSUMED is terminal — no
// code path may return a consumed approval to APPROVED. Legacy approvals
// without paramsHash fail closed (they can never match a required hash).
// ---------------------------------------------------------------------------

export interface ApprovalConsumptionInput {
  approvalId: string;
  userId: string;
  toolId: string;
  /** SHA-256 hex of canonical(current params) — must equal the stored hash. */
  paramsHash: string;
  /** Execution journal record this consumption authorizes. */
  executionId: string;
  /**
   * Phase 17 — for a write through a shared connection, who may take part,
   * resolved by the server as the write runs. When present, only an approval
   * belonging to `tenantScope.tenantId` and decided by an independent approver
   * can be consumed, and only while every condition of the scope still holds.
   * When absent, an approval that belongs to an Organization can never be
   * consumed: the store refuses rather than skip the checks.
   */
  tenantScope?: SharedConnectionScope;
}

export type ApprovalConsumptionResult =
  | { ok: true }
  | { ok: false; reason: string };

export interface IApprovalConsumptionPort {
  /**
   * Atomically consume the approval AND claim the execution record
   * (PENDING/APPROVED/FAILED -> EXECUTING with lease) in one durable
   * transaction. Either both happen or neither does; only ONE concurrent
   * caller can win.
   */
  consumeForExecution(
    input: ApprovalConsumptionInput
  ): Promise<ApprovalConsumptionResult>;
}

export interface IAuditRepository {
  create(entry: Omit<AuditEntry, "id" | "timestamp">): Promise<AuditEntry>;
  query(filters: AuditQueryFilters): Promise<AuditEntry[]>;
}

export interface IPermissionChecker {
  hasPermission(role: Role, resource: string, action: ToolPermission): boolean;
}

export interface IApprovalManager {
  requestApproval(
    request: Omit<Approval, "id" | "status" | "createdAt">
  ): Promise<Approval>;
  findExistingForTool(
    toolId: string,
    userId: string
  ): Promise<Approval | null>;
  /**
   * Phase 11.6A: all candidate approvals for (toolId, userId), newest first.
   * Optional — when present, execution gates may resolve the approval that
   * actually BINDS to the current params instead of relying on a single
   * latest-row lookup, which an unrelated pending/rejected proposal would
   * otherwise shadow.
   */
  findApprovalsForTool?(
    toolId: string,
    userId: string
  ): Promise<Approval[]>;
}

// ---------------------------------------------------------------------------
// ApprovalRequest — For Tool Intelligence approval gates
// ---------------------------------------------------------------------------

export interface ApprovalRequest {
  id: string;
  userId: string;
  tool: string;
  action: string;
  risk: RiskLevel;
  params: Record<string, unknown>;
  estimatedImpact?: string;
  cost?: { amount: number; currency: string };
  traceId: string;
  conversationId?: string;
  expiresAt: Date;
  status: "pending" | "approved" | "rejected" | "expired";
  decidedAt?: Date;
  decidedBy?: string;
  createdAt: Date;
}

// ---------------------------------------------------------------------------
// ApprovalDecision — User's response to approval request
// ---------------------------------------------------------------------------

export interface ApprovalDecision {
  approvalId: string;
  status: "approved" | "rejected";
  reason?: string;
}

// ---------------------------------------------------------------------------
// ToolApprovalCheck — Result of pre-execution approval gate
// ---------------------------------------------------------------------------

export interface ToolApprovalCheck {
  allowed: boolean;
  requiresApproval: boolean;
  approvalId?: string;
  reason?: string;
}

// ---------------------------------------------------------------------------
// ToolExecutionAudit — Recorded for every tool step execution attempt
// ---------------------------------------------------------------------------

export interface ToolExecutionAudit {
  executionId: string;
  stepIndex: number;
  userId: string;
  tool: string;
  action: string;
  risk: RiskLevel;
  arguments: Record<string, unknown>;
  status:
    | "success"
    | "failed"
    | "timeout"
    | "denied"
    | "approval_pending"
    | "approval_rejected";
  durationMs: number;
  approvalId?: string;
  traceId: string;
  conversationId?: string;
  error?: { code: string; message: string };
  timestamp: Date;
}

// ---------------------------------------------------------------------------
// ToolAuditEntry — Extended audit for tool executions
// ---------------------------------------------------------------------------

export interface ToolAuditEntry {
  id: string;
  executionId: string;
  stepIndex: number;
  userId: string;
  tool: string;
  action: string;
  risk: RiskLevel;
  arguments: Record<string, unknown>;
  resultSummary: string;
  status:
    | "success"
    | "failed"
    | "timeout"
    | "denied"
    | "approval_pending"
    | "approval_rejected";
  durationMs: number;
  approvalId?: string;
  traceId: string;
  conversationId?: string;
  ipAddress?: string;
  error?: { code: string; message: string };
  timestamp: Date;
}

// ---------------------------------------------------------------------------
// PHASE 11.9 — Pending Action State Machine
// ---------------------------------------------------------------------------

export const PendingActionStateSchema = z.enum([
  "NONE",
  "WAITING_CONFIRMATION",
  "APPROVED",
  "REJECTED",
  "EXECUTING",
  "COMPLETED",
  "FAILED",
]);

export type PendingActionState = z.infer<typeof PendingActionStateSchema>;

export interface PendingAction {
  id: string;
  conversationId: string;
  userId: string;
  toolId: string;
  action: string;
  params: Record<string, unknown>;
  paramsHash?: string;
  riskLevel: string;
  state: PendingActionState;
  approvalId: string;
  expiresAt: string;
  createdAt: string;
  /**
   * Phase 17 — a write through a shared connection. The requester cannot
   * confirm it: it waits (`WAITING_CONFIRMATION`) until an owner or admin of
   * the Organization approves it, and is then `APPROVED`, which the requester
   * confirms to run it.
   */
  needsIndependentApproval?: boolean;
  /** A3 — for n8n.trigger: the approved run, described from the store's record. */
  n8nRun?: N8nApprovedRun;
}

export type IntentType = "CONFIRM" | "REJECT" | "MODIFY" | "NEW_ACTION" | "CLARIFY";

export interface IntentResult {
  type: IntentType;
  confidence: number;
  extractedParams?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Extended approval repository for conversation-scoped lookups
// ---------------------------------------------------------------------------

export interface IApprovalRepositoryExtended extends IApprovalRepository {
  findPendingByConversationId(
    conversationId: string,
    userId: string
  ): Promise<Approval | null>;

  updateParams(
    id: string,
    params: Record<string, unknown>,
    paramsHash: string
  ): Promise<Approval | null>;
}

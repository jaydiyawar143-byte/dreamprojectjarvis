// ---------------------------------------------------------------------------
// n8n Phase B.3 — access requests and workflow assignments.
//
// EVERY CHANGE IS ONE SERIALIZABLE TRANSACTION with its audit row, and checks
// again inside it that n8n is still owned by the Organization and the actor
// still holds a permitted role there.
//
// A DECISION is one conditional UPDATE (`status = 'PENDING'`). The assignment is
// written only after it succeeded, in the same transaction, so a decided
// request never writes again — a repeat cannot restore a revoked assignment.
//
// AN ASSIGNMENT is an active "N8nWorkflow" row. Revoking deactivates it; the
// row and its run history stay.
// ---------------------------------------------------------------------------

import type { Prisma, PrismaClient } from "@prisma/client";
import { libraryEntryRef } from "@jarvis/core";
import type {
  N8nAccessActor,
  N8nAccessRequestRecord,
  N8nAccessRequestStatus,
  N8nAccessStore,
  N8nConnectionScope,
  TenantRole,
} from "@jarvis/core";
import { registerWorkflowRow } from "./n8n-repository.js";

const ROLE_FROM_DB: Readonly<Record<string, TenantRole>> = { OWNER: "owner", ADMIN: "admin", MEMBER: "member", VIEWER: "viewer" };
const N8N_CONNECTOR = { providerId: "n8n", connector: "rest" } as const;
const MAX_ROWS = 200;
const UNIQUE_CONSTRAINT = "P2002";

type Tx = Prisma.TransactionClient;

/** Thrown to roll a decision back when the assignment cannot be written. */
class WebhookTaken extends Error {}

const WITH_NAME = { membership: { select: { user: { select: { name: true } } } } } as const;

function toRequest(row: {
  id: string;
  tenantId: string;
  requesterId: string;
  instanceKey: string;
  entryId: string;
  versionId: string;
  workflowName: string;
  status: string;
  createdAt: Date;
  decidedAt: Date | null;
  decidedById: string | null;
  membership?: { user: { name: string } } | null;
}): N8nAccessRequestRecord {
  return {
    id: row.id,
    tenantId: row.tenantId,
    requesterId: row.requesterId,
    requesterName: row.membership?.user.name ?? "",
    instanceKey: row.instanceKey,
    entryId: row.entryId,
    versionId: row.versionId,
    workflowName: row.workflowName,
    status: row.status as N8nAccessRequestStatus,
    createdAt: row.createdAt.toISOString(),
    decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
    decidedById: row.decidedById,
  };
}

export class PrismaN8nAccessRepository implements N8nAccessStore {
  constructor(private readonly prisma: PrismaClient) {}

  async createRequest(
    scope: N8nConnectionScope,
    input: { requesterId: string; entryId: string; versionId: string; workflowName: string }
  ) {
    const pendingKey = [scope.tenantId, scope.instanceKey, input.requesterId, input.entryId, input.versionId].join("|");
    const waiting = async () => {
      const row = await this.prisma.n8nWorkflowAccessRequest.findUnique({ where: { pendingKey }, include: WITH_NAME });
      return row ? { request: toRequest(row), existing: true } : null;
    };
    const found = await waiting();
    if (found) return found;
    try {
      return await this.serializable(async (tx) => {
        const row = await tx.n8nWorkflowAccessRequest.create({
          data: { tenantId: scope.tenantId, instanceKey: scope.instanceKey, ...input, status: "PENDING", pendingKey },
          include: WITH_NAME,
        });
        await this.audit(tx, input.requesterId, "n8n.access.request", scope, { requestId: row.id, entryId: input.entryId, versionId: input.versionId });
        return { request: toRequest(row), existing: false };
      });
    } catch (err) {
      if ((err as { code?: string }).code !== UNIQUE_CONSTRAINT) throw err;
      // The same request arrived twice at once: the other one is waiting.
      const other = await waiting();
      if (other) return other;
      throw err;
    }
  }

  async findRequest(scope: N8nConnectionScope, requestId: string) {
    const row = await this.prisma.n8nWorkflowAccessRequest.findFirst({
      where: { id: requestId, tenantId: scope.tenantId, instanceKey: scope.instanceKey },
      include: WITH_NAME,
    });
    return row ? toRequest(row) : null;
  }

  async listRequests(scope: N8nConnectionScope, filter: { requesterId?: string; status?: N8nAccessRequestStatus }) {
    const rows = await this.prisma.n8nWorkflowAccessRequest.findMany({
      where: {
        tenantId: scope.tenantId,
        instanceKey: scope.instanceKey,
        ...(filter.requesterId ? { requesterId: filter.requesterId } : {}),
        ...(filter.status ? { status: filter.status } : {}),
      },
      include: WITH_NAME,
      orderBy: { createdAt: "desc" },
      take: MAX_ROWS,
    });
    return rows.map(toRequest);
  }

  async approveRequest(
    scope: N8nConnectionScope,
    input: N8nAccessActor & { requestId: string; assigneeRoles: readonly TenantRole[]; webhookPath: string; name: string }
  ) {
    try {
      return await this.serializable(async (tx) => {
        const request = await this.reviewable(tx, scope, input);
        if (typeof request === "string") return request;

        const member = await this.roleOf(tx, scope.tenantId, request.requesterId);
        if (!member || !input.assigneeRoles.includes(member)) return "requester_not_eligible" as const;
        if (member === "member") {
          const grant = await tx.n8nWorkflowGrant.findFirst({
            where: { tenantId: scope.tenantId, userId: request.requesterId, instanceKey: scope.instanceKey, permission: "workflow_read" },
            select: { id: true },
          });
          if (!grant) return "requester_not_eligible" as const;
        }

        if (!(await this.decide(tx, scope, input, "APPROVED"))) return "not_pending" as const;
        const { outcome } = await registerWorkflowRow(tx, {
          userId: request.requesterId,
          name: input.name,
          webhookPath: input.webhookPath,
          entryRef: libraryEntryRef(scope.instanceKey, request.entryId),
          versionId: request.versionId,
          ...scope,
        });
        if (outcome === "conflict") throw new WebhookTaken();
        await this.audit(tx, input.actorId, "n8n.access.approve", scope, {
          requestId: request.id,
          targetUserId: request.requesterId,
          entryId: request.entryId,
          versionId: request.versionId,
        });
        return "approved" as const;
      });
    } catch (err) {
      if (err instanceof WebhookTaken) return "conflict" as const;
      throw err;
    }
  }

  async rejectRequest(scope: N8nConnectionScope, input: N8nAccessActor & { requestId: string }) {
    return this.serializable(async (tx) => {
      const request = await this.reviewable(tx, scope, input);
      // "requester_not_eligible" cannot come from `reviewable`.
      if (typeof request === "string") return request;
      if (!(await this.decide(tx, scope, input, "REJECTED"))) return "not_pending" as const;
      await this.audit(tx, input.actorId, "n8n.access.reject", scope, {
        requestId: request.id,
        targetUserId: request.requesterId,
        entryId: request.entryId,
      });
      return "rejected" as const;
    });
  }

  async assignOwn(
    scope: N8nConnectionScope,
    input: N8nAccessActor & { entryId: string; versionId: string; webhookPath: string; name: string }
  ) {
    return this.serializable(async (tx) => {
      if (!(await this.permitted(tx, scope, input))) return "actor_not_allowed" as const;
      const { outcome } = await registerWorkflowRow(tx, {
        userId: input.actorId,
        name: input.name,
        webhookPath: input.webhookPath,
        entryRef: libraryEntryRef(scope.instanceKey, input.entryId),
        versionId: input.versionId,
        ...scope,
      });
      if (outcome !== "conflict") {
        await this.audit(tx, input.actorId, "n8n.workflow.self_add", scope, { entryId: input.entryId, versionId: input.versionId, outcome });
      }
      return outcome;
    });
  }

  async listAssignments(scope: N8nConnectionScope, userId?: string) {
    const rows = await this.prisma.n8nWorkflow.findMany({
      where: { tenantId: scope.tenantId, instanceKey: scope.instanceKey, isActive: true, ...(userId ? { userId } : {}) },
      select: { id: true, userId: true, name: true, libraryEntryRef: true, libraryVersionId: true, createdAt: true, user: { select: { name: true } } },
      orderBy: { createdAt: "desc" },
      take: MAX_ROWS,
    });
    return rows.map((row) => ({
      assignmentId: row.id,
      userId: row.userId,
      userName: row.user.name,
      name: row.name,
      entryRef: row.libraryEntryRef ?? "",
      versionId: row.libraryVersionId,
      assignedAt: row.createdAt.toISOString(),
    }));
  }

  async revokeAssignment(scope: N8nConnectionScope, input: N8nAccessActor & { assignmentId: string }) {
    return this.serializable(async (tx) => {
      if (!(await this.permitted(tx, scope, input))) return "actor_not_allowed" as const;
      const where = { id: input.assignmentId, tenantId: scope.tenantId, instanceKey: scope.instanceKey, isActive: true };
      const row = await tx.n8nWorkflow.findFirst({ where, select: { id: true, userId: true, libraryEntryRef: true } });
      if (!row) return "not_found" as const;
      const { count } = await tx.n8nWorkflow.updateMany({ where, data: { isActive: false } });
      if (count !== 1) return "not_found" as const;
      await this.audit(tx, input.actorId, "n8n.workflow.revoke", scope, { assignmentId: row.id, targetUserId: row.userId });
      return "revoked" as const;
    });
  }

  async assignmentMetadata(scope: N8nConnectionScope, userId: string, entryId: string) {
    const row = await this.prisma.n8nWorkflow.findFirst({
      where: { userId, tenantId: scope.tenantId, instanceKey: scope.instanceKey, libraryEntryRef: libraryEntryRef(scope.instanceKey, entryId) },
      select: { description: true, inputContract: true },
    });
    return row ? { description: row.description, declaresInputs: row.inputContract !== null } : null;
  }

  private serializable<T>(run: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(run, { isolationLevel: "Serializable" });
  }

  private async roleOf(tx: Tx, tenantId: string, userId: string): Promise<TenantRole | undefined> {
    const membership = await tx.tenantMembership.findUnique({
      where: { tenantId_userId: { tenantId, userId } },
      select: { role: true },
    });
    return membership ? ROLE_FROM_DB[membership.role] : undefined;
  }

  private async permitted(tx: Tx, scope: N8nConnectionScope, actor: N8nAccessActor): Promise<boolean> {
    const owner = await tx.automationConnectorOwner.findUnique({
      where: { providerId_connector: { ...N8N_CONNECTOR } },
      select: { tenantId: true },
    });
    const role = await this.roleOf(tx, scope.tenantId, actor.actorId);
    return owner?.tenantId === scope.tenantId && !!role && actor.actorRoles.includes(role);
  }

  /** The pending request this actor may decide, or why not. Never their own. */
  private async reviewable(tx: Tx, scope: N8nConnectionScope, input: N8nAccessActor & { requestId: string }) {
    if (!(await this.permitted(tx, scope, input))) return "actor_not_allowed" as const;
    const request = await tx.n8nWorkflowAccessRequest.findFirst({
      where: { id: input.requestId, tenantId: scope.tenantId, instanceKey: scope.instanceKey },
    });
    if (request?.requesterId === input.actorId) return "actor_not_allowed" as const;
    if (!request || request.status !== "PENDING") return "not_pending" as const;
    return request;
  }

  private async decide(tx: Tx, scope: N8nConnectionScope, input: { requestId: string; actorId: string }, status: "APPROVED" | "REJECTED") {
    const { count } = await tx.n8nWorkflowAccessRequest.updateMany({
      where: { id: input.requestId, tenantId: scope.tenantId, instanceKey: scope.instanceKey, status: "PENDING" },
      data: { status, decidedById: input.actorId, decidedAt: new Date(), pendingKey: null },
    });
    return count === 1;
  }

  private async audit(tx: Tx, userId: string, action: string, scope: N8nConnectionScope, metadata: Record<string, string>): Promise<void> {
    await tx.auditLog.create({
      data: { userId, action, result: "SUCCESS", metadata: { tenantId: scope.tenantId, connectionId: scope.instanceKey, ...metadata } },
    });
  }
}

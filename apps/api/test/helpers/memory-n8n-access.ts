// n8n Phase B.3 — the access store's rules, in memory. Assignments are the very
// workflow rows the trigger tool and discovery read, so a decision or a
// revocation is seen by the real execution path.
import type { N8nAccessRequestRecord, N8nAccessStore, N8nConnectionScope, N8nWorkflowRecord, TenantRole } from "@jarvis/core";
import type { MemoryTenancy } from "./shared-access.js";
import type { MemoryN8nGrants } from "./memory-n8n-grants.js";

export interface MemoryN8nAccess extends N8nAccessStore {
  requests: Array<N8nAccessRequestRecord & { pendingKey: string | null }>;
  /** "<actor> <action> <target>" in order. */
  audit: string[];
  failing: boolean;
}

export function memoryN8nAccess(tenancy: MemoryTenancy, grants: MemoryN8nGrants, rows: () => N8nWorkflowRecord[]): MemoryN8nAccess {
  const reachable = () => {
    if (store.failing) throw new Error("access store unreachable");
  };
  const roleOf = async (scope: N8nConnectionScope, userId: string): Promise<TenantRole | null> =>
    (await tenancy.findMembership(userId, scope.tenantId))?.role ?? null;
  const may = async (scope: N8nConnectionScope, actorId: string, roles: readonly TenantRole[]) => {
    const role = await roleOf(scope, actorId);
    return !!role && roles.includes(role);
  };
  const bound = (row: N8nWorkflowRecord, scope: N8nConnectionScope) => row.tenantId === scope.tenantId && row.instanceKey === scope.instanceKey;
  let ids = 0;

  function assign(scope: N8nConnectionScope, userId: string, entryId: string, versionId: string, webhookPath: string, name: string) {
    const ref = `${scope.instanceKey}:${entryId}`;
    const mine = rows().filter((r) => r.userId === userId);
    const existing = mine.find((r) => r.libraryEntryRef === ref);
    if (mine.some((r) => r !== existing && r.webhookPath === webhookPath)) return "conflict" as const;
    if (existing) {
      const same = existing.isActive && existing.libraryVersionId === versionId && existing.webhookPath === webhookPath && bound(existing, scope);
      Object.assign(existing, { name, webhookPath, isActive: true, libraryVersionId: versionId, tenantId: scope.tenantId, instanceKey: scope.instanceKey, observedVersionId: null });
      return same ? ("unchanged" as const) : ("updated" as const);
    }
    rows().push({
      id: `assigned-${++ids}`, userId, name, webhookPath, isActive: true, createdAt: new Date(0), description: null, inputContract: null,
      tenantId: scope.tenantId, instanceKey: scope.instanceKey, libraryEntryRef: ref, libraryVersionId: versionId, metadataVersionId: null, observedVersionId: null,
    });
    return "created" as const;
  }

  const find = (scope: N8nConnectionScope, id: string) =>
    store.requests.find((r) => r.id === id && r.tenantId === scope.tenantId && r.instanceKey === scope.instanceKey);

  const store: MemoryN8nAccess = {
    requests: [],
    audit: [],
    failing: false,
    async createRequest(scope, input) {
      reachable();
      const pendingKey = [scope.tenantId, scope.instanceKey, input.requesterId, input.entryId, input.versionId].join("|");
      const waiting = store.requests.find((r) => r.pendingKey === pendingKey);
      if (waiting) return { request: { ...waiting }, existing: true };
      const request = {
        id: `req-${++ids}`, ...scope, ...input, requesterName: input.requesterId, status: "PENDING" as const,
        createdAt: new Date(0).toISOString(), decidedAt: null, decidedById: null, pendingKey,
      };
      store.requests.push(request);
      store.audit.push(`${input.requesterId} request ${input.entryId}`);
      return { request: { ...request }, existing: false };
    },
    async findRequest(scope, id) {
      reachable();
      const hit = find(scope, id);
      return hit ? { ...hit } : null;
    },
    async listRequests(scope, filter) {
      reachable();
      return store.requests
        .filter((r) => r.tenantId === scope.tenantId && r.instanceKey === scope.instanceKey)
        .filter((r) => (!filter.requesterId || r.requesterId === filter.requesterId) && (!filter.status || r.status === filter.status))
        .map((r) => ({ ...r }));
    },
    async approveRequest(scope, input) {
      reachable();
      const request = find(scope, input.requestId);
      if (!(await may(scope, input.actorId, input.actorRoles)) || request?.requesterId === input.actorId) return "actor_not_allowed";
      if (!request || request.status !== "PENDING") return "not_pending";
      const role = await roleOf(scope, request.requesterId);
      if (!role || !input.assigneeRoles.includes(role)) return "requester_not_eligible";
      if (role === "member" && !(await grants.listUserGrants(scope, request.requesterId)).includes("workflow_read")) return "requester_not_eligible";
      if (assign(scope, request.requesterId, request.entryId, request.versionId, input.webhookPath, input.name) === "conflict") return "conflict";
      Object.assign(request, { status: "APPROVED", decidedById: input.actorId, decidedAt: new Date(0).toISOString(), pendingKey: null });
      store.audit.push(`${input.actorId} approve ${request.requesterId}`);
      return "approved";
    },
    async rejectRequest(scope, input) {
      reachable();
      const request = find(scope, input.requestId);
      if (!(await may(scope, input.actorId, input.actorRoles)) || request?.requesterId === input.actorId) return "actor_not_allowed";
      if (!request || request.status !== "PENDING") return "not_pending";
      Object.assign(request, { status: "REJECTED", decidedById: input.actorId, decidedAt: new Date(0).toISOString(), pendingKey: null });
      store.audit.push(`${input.actorId} reject ${request.requesterId}`);
      return "rejected";
    },
    async assignOwn(scope, input) {
      reachable();
      if (!(await may(scope, input.actorId, input.actorRoles))) return "actor_not_allowed";
      const outcome = assign(scope, input.actorId, input.entryId, input.versionId, input.webhookPath, input.name);
      if (outcome !== "conflict") store.audit.push(`${input.actorId} self_add ${input.entryId}`);
      return outcome;
    },
    async listAssignments(scope, userId) {
      reachable();
      return rows()
        .filter((r) => r.isActive && bound(r, scope) && (!userId || r.userId === userId))
        .map((r) => ({
          assignmentId: r.id, userId: r.userId, userName: r.userId, name: r.name,
          entryRef: r.libraryEntryRef ?? "", versionId: r.libraryVersionId ?? null, assignedAt: new Date(0).toISOString(),
        }));
    },
    async revokeAssignment(scope, input) {
      reachable();
      if (!(await may(scope, input.actorId, input.actorRoles))) return "actor_not_allowed";
      const row = rows().find((r) => r.id === input.assignmentId && r.isActive && bound(r, scope));
      if (!row) return "not_found";
      row.isActive = false;
      store.audit.push(`${input.actorId} revoke ${row.userId}`);
      return "revoked";
    },
    async assignmentMetadata(scope, userId, entryId) {
      reachable();
      const row = rows().find((r) => r.userId === userId && bound(r, scope) && r.libraryEntryRef === `${scope.instanceKey}:${entryId}`);
      return row ? { description: row.description ?? null, declaresInputs: !!row.inputContract } : null;
    },
  };
  return store;
}

// n8n Phase B.2 — the grant store's rules, in memory. Membership comes from the
// same in-memory tenancy the real access reader reads, so a grant belongs to a
// real (fake) member and an actor is checked as the Prisma store checks them.
import type { N8nConnectionScope, N8nGrantStore, N8nPermission } from "@jarvis/core";
import type { MemoryTenancy } from "./shared-access.js";

export interface MemoryN8nGrants extends N8nGrantStore {
  /** Puts a grant in place directly, for the first instance of the test. */
  set(userId: string, permission: N8nPermission): void;
  clear(userId: string): void;
  /** Every call throws while true. */
  failing: boolean;
}

export function memoryN8nGrants(tenancy: MemoryTenancy, tenantId: string, userIds: readonly string[], instanceKey = "inst1"): MemoryN8nGrants {
  const held = new Set<string>();
  const key = (scope: N8nConnectionScope, userId: string, permission: string) => `${scope.tenantId}|${scope.instanceKey}|${userId}|${permission}`;
  const first = { tenantId, instanceKey };
  const reachable = (store: { failing: boolean }) => {
    if (store.failing) throw new Error("grant store unreachable");
  };

  const store: MemoryN8nGrants = {
    failing: false,
    set: (userId, permission) => void held.add(key(first, userId, permission)),
    clear: (userId) => {
      for (const entry of held) if (entry.split("|")[2] === userId) held.delete(entry);
    },
    async listUserGrants(scope, userId) {
      reachable(store);
      return (["workflow_read", "workflow_execute"] as const).filter((p) => held.has(key(scope, userId, p)));
    },
    async listMembers(scope) {
      reachable(store);
      const members = [];
      for (const userId of userIds) {
        const membership = await tenancy.findMembership(userId, scope.tenantId);
        if (membership) members.push({ userId, name: userId, role: membership.role, grants: await store.listUserGrants(scope, userId) });
      }
      return members;
    },
    async grant(scope, change) {
      reachable(store);
      const actor = await tenancy.findMembership(change.actorId, scope.tenantId);
      if (!actor || !change.actorRoles.includes(actor.role)) return "actor_not_allowed";
      if (!(await tenancy.findMembership(change.userId, scope.tenantId))) return "not_a_member";
      if (held.has(key(scope, change.userId, change.permission))) return "already_granted";
      held.add(key(scope, change.userId, change.permission));
      return "granted";
    },
    async revoke(scope, change) {
      reachable(store);
      const actor = await tenancy.findMembership(change.actorId, scope.tenantId);
      if (!actor || !change.actorRoles.includes(actor.role)) return "actor_not_allowed";
      return held.delete(key(scope, change.userId, change.permission)) ? "revoked" : "not_granted";
    },
  };
  return store;
}

// ---------------------------------------------------------------------------
// n8n Phase B.2 — owners and admins deciding who else may see and run the
// Organization's n8n workflows.
//
// WHO MANAGES: the roles that may change things through the shared n8n
// connection (owner, admin), asked of the one access reader. The Organization is
// the connection's owner and the instance is the server's configured one;
// nothing a request carries names either. A grant is for another MEMBER of that
// Organization and only for what their role does not already hold.
//
// A grant approves nothing: running a workflow still needs the requester's own
// approval. The store writes each change with its audit row in one transaction.
// ---------------------------------------------------------------------------

import { isN8nPermission, SHARED_INTEGRATION_CONNECTORS, type N8nGrantStore, type N8nPermission, type TenantRole } from "@jarvis/core";
import { N8N_GRANTABLE_BY_ROLE, n8nWorkflowPermissions, rolesHoldingSharedPermission } from "@jarvis/security";
import { SHARED_ACCESS_UNVERIFIED, sharedConnectionUnavailable, type SharedConnectionAccessPort } from "./tenancy/shared-connection-access.js";

export type N8nPermissionResult<T> = { ok: true; value: T } | { ok: false; status: number; code: string; message: string };

export interface N8nPermissionView {
  /** The connection these grants apply to. `connectionId` is a hash, never a URL. */
  connection: { provider: "n8n"; connectionId: string; kind: "customer_owned" };
  members: Array<{
    userId: string;
    name: string;
    role: TenantRole;
    granted: N8nPermission[];
    effective: { workflow_read: boolean; workflow_execute: boolean };
  }>;
}

export interface N8nPermissionServiceDeps {
  access: SharedConnectionAccessPort;
  grants: N8nGrantStore;
  /** Null when n8n is not configured on this server. */
  instanceKey: string | null;
  /** For refused attempts; a change that happens is audited by the store itself. */
  audit: { log(entry: { userId: string; action: string; result: "rejected"; metadata?: Record<string, unknown> }): Promise<unknown> };
}

const N8N_REST = SHARED_INTEGRATION_CONNECTORS.n8n;
const USER_ID = /^[A-Za-z0-9_-]{1,64}$/;

const refuse = (status: number, code: string, message: string) => ({ ok: false as const, status, code, message });
const UNVERIFIED = () => refuse(503, "AUTHORIZATION_UNAVAILABLE", SHARED_ACCESS_UNVERIFIED);
const NOT_A_MEMBER = () => refuse(404, "NOT_A_MEMBER", "That account is not a member of your organization.");
const NOT_MANAGER = () => refuse(403, "PERMISSION_DENIED", "Only an owner or admin of your organization can manage n8n workflow permissions.");
const UNSAVED = () => refuse(503, "PERMISSIONS_UNAVAILABLE", "n8n permissions could not be read or saved right now, so nothing was changed.");

export class N8nPermissionService {
  constructor(private readonly deps: N8nPermissionServiceDeps) {}

  async view(actorId: string): Promise<N8nPermissionResult<N8nPermissionView>> {
    const found = await this.manager(actorId);
    if (!found.ok) return found;
    try {
      const members = await this.deps.grants.listMembers(found.value);
      return {
        ok: true,
        value: {
          connection: { provider: "n8n", connectionId: found.value.instanceKey, kind: "customer_owned" },
          members: members.map((m) => {
            const effective = n8nWorkflowPermissions(m.role, m.grants);
            return {
              userId: m.userId,
              name: m.name,
              role: m.role,
              granted: m.grants,
              effective: { workflow_read: effective.read, workflow_execute: effective.execute },
            };
          }),
        },
      };
    } catch {
      return UNSAVED();
    }
  }

  async grant(actorId: string, userId: string, permission: string) {
    return this.change("grant", actorId, userId, permission);
  }

  async revoke(actorId: string, userId: string, permission: string) {
    return this.change("revoke", actorId, userId, permission);
  }

  private async change(
    kind: "grant" | "revoke",
    actorId: string,
    userId: string,
    permission: string
  ): Promise<N8nPermissionResult<{ userId: string; permission: N8nPermission; outcome: string }>> {
    const refused = async <T extends { code: string }>(result: T) => {
      try {
        await this.deps.audit.log({ userId: actorId, action: `n8n.permission.${kind}`, result: "rejected", metadata: { reason: result.code } });
      } catch {
        /* the refusal stands */
      }
      return result;
    };

    const found = await this.manager(actorId);
    if (!found.ok) return refused(found);
    if (!isN8nPermission(permission)) return refused(refuse(400, "INVALID_PERMISSION", "The permission is workflow_read or workflow_execute."));
    if (!USER_ID.test(userId)) return refused(NOT_A_MEMBER());

    if (kind === "grant") {
      const target = await this.deps.access.check(userId, N8N_REST, "read").catch(() => null);
      if (!target || (!target.allowed && target.code === "AUTHORIZATION_UNAVAILABLE")) return refused(UNVERIFIED());
      if (!target.allowed || target.tenantId !== found.value.tenantId) return refused(NOT_A_MEMBER());
      if (!(N8N_GRANTABLE_BY_ROLE[target.role] ?? []).includes(permission)) {
        return refused(
          refuse(
            409,
            "ROLE_NOT_ELIGIBLE",
            target.role === "viewer" ? "A viewer cannot be given permission to run workflows." : "Owners and admins already hold both permissions."
          )
        );
      }
    }

    try {
      const outcome = await this.deps.grants[kind](found.value, {
        actorId,
        actorRoles: rolesHoldingSharedPermission("shared:write"),
        userId,
        permission,
      });
      if (outcome === "actor_not_allowed") return refused(NOT_MANAGER());
      if (outcome === "not_a_member") return refused(NOT_A_MEMBER());
      return { ok: true, value: { userId, permission, outcome } };
    } catch {
      return UNSAVED();
    }
  }

  /** The Organization and instance this actor may manage, or why not. */
  private async manager(actorId: string): Promise<N8nPermissionResult<{ tenantId: string; instanceKey: string }>> {
    let decision;
    try {
      decision = await this.deps.access.check(actorId, N8N_REST, "write");
    } catch {
      return UNVERIFIED();
    }
    if (!decision.allowed) {
      if (decision.code === "AUTHORIZATION_UNAVAILABLE") return UNVERIFIED();
      return decision.member ? NOT_MANAGER() : refuse(403, "NOT_AVAILABLE", sharedConnectionUnavailable("n8n"));
    }
    if (!this.deps.instanceKey) return refuse(503, "N8N_NOT_CONFIGURED", "n8n is not configured on this server.");
    return { ok: true, value: { tenantId: decision.tenantId, instanceKey: this.deps.instanceKey } };
  }
}

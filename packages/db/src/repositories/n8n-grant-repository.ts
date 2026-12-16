// ---------------------------------------------------------------------------
// n8n Phase B.2 — Organization workflow permission grants.
//
// EVERY CHANGE IS ONE SERIALIZABLE TRANSACTION: that n8n is still owned by the
// Organization and the person asking still holds a managing role in it, the one
// grant row, and its audit row. If the audit row cannot be written the change is
// not made. Ids and permission names only.
//
// A grant is read by BOTH ids and the instance, at the moment of the check:
// there is no cache, so a revocation is in force for the next question asked.
// `listMembers` reads the members of ONE named Organization, for its owners and
// admins to manage; the service authorizes them before calling it.
// ---------------------------------------------------------------------------

import type { PrismaClient } from "@prisma/client";
import { isN8nPermission } from "@jarvis/core";
import type { N8nConnectionScope, N8nGrantChange, N8nGrantStore, N8nPermission, TenantRole } from "@jarvis/core";

const ROLE_FROM_DB: Readonly<Record<string, TenantRole>> = { OWNER: "owner", ADMIN: "admin", MEMBER: "member", VIEWER: "viewer" };

/** The owner record of the connection workflows are run through. */
const N8N_CONNECTOR = { providerId: "n8n", connector: "rest" } as const;

/** The most members one listing returns. */
const MAX_MEMBERS = 500;

type Tx = Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0];

export class PrismaN8nGrantRepository implements N8nGrantStore {
  constructor(private readonly prisma: PrismaClient) {}

  async listUserGrants(scope: N8nConnectionScope, userId: string): Promise<N8nPermission[]> {
    const rows = await this.prisma.n8nWorkflowGrant.findMany({
      where: { tenantId: scope.tenantId, instanceKey: scope.instanceKey, userId },
      select: { permission: true },
    });
    return rows.map((row) => row.permission).filter(isN8nPermission);
  }

  async listMembers(scope: N8nConnectionScope) {
    const members = await this.prisma.tenantMembership.findMany({
      where: { tenantId: scope.tenantId },
      select: { userId: true, role: true, user: { select: { name: true } } },
      orderBy: { createdAt: "asc" },
      take: MAX_MEMBERS,
    });
    const grants = await this.prisma.n8nWorkflowGrant.findMany({
      where: { tenantId: scope.tenantId, instanceKey: scope.instanceKey },
      select: { userId: true, permission: true },
    });
    return members.flatMap((member) => {
      const role = ROLE_FROM_DB[member.role];
      if (!role) return [];
      const held = grants.filter((g) => g.userId === member.userId).map((g) => g.permission).filter(isN8nPermission);
      return [{ userId: member.userId, name: member.user.name, role, grants: held }];
    });
  }

  async grant(scope: N8nConnectionScope, change: N8nGrantChange) {
    return this.managed(scope, change, async (tx) => {
      const member = await tx.tenantMembership.findUnique({
        where: { tenantId_userId: { tenantId: scope.tenantId, userId: change.userId } },
        select: { role: true },
      });
      if (!member) return "not_a_member" as const;
      const { count } = await tx.n8nWorkflowGrant.createMany({
        data: [{ tenantId: scope.tenantId, userId: change.userId, instanceKey: scope.instanceKey, permission: change.permission, grantedById: change.actorId }],
        skipDuplicates: true,
      });
      if (count === 0) return "already_granted" as const;
      await this.audit(tx, "n8n.permission.grant", scope, change);
      return "granted" as const;
    });
  }

  async revoke(scope: N8nConnectionScope, change: N8nGrantChange) {
    return this.managed(scope, change, async (tx) => {
      const { count } = await tx.n8nWorkflowGrant.deleteMany({
        where: { tenantId: scope.tenantId, userId: change.userId, instanceKey: scope.instanceKey, permission: change.permission },
      });
      if (count === 0) return "not_granted" as const;
      await this.audit(tx, "n8n.permission.revoke", scope, change);
      return "revoked" as const;
    });
  }

  private managed<T>(scope: N8nConnectionScope, change: N8nGrantChange, run: (tx: Tx) => Promise<T>): Promise<T | "actor_not_allowed"> {
    return this.prisma.$transaction(
      async (tx) => {
        const owner = await tx.automationConnectorOwner.findUnique({
          where: { providerId_connector: { ...N8N_CONNECTOR } },
          select: { tenantId: true },
        });
        const actor = await tx.tenantMembership.findUnique({
          where: { tenantId_userId: { tenantId: scope.tenantId, userId: change.actorId } },
          select: { role: true },
        });
        const role = actor ? ROLE_FROM_DB[actor.role] : undefined;
        if (owner?.tenantId !== scope.tenantId || !role || !change.actorRoles.includes(role)) return "actor_not_allowed" as const;
        return run(tx);
      },
      { isolationLevel: "Serializable" }
    );
  }

  private async audit(tx: Tx, action: string, scope: N8nConnectionScope, change: N8nGrantChange): Promise<void> {
    await tx.auditLog.create({
      data: {
        userId: change.actorId,
        action,
        result: "SUCCESS",
        metadata: { tenantId: scope.tenantId, targetUserId: change.userId, permission: change.permission, connectionId: scope.instanceKey },
      },
    });
  }
}

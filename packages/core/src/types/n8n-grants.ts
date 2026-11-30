// ---------------------------------------------------------------------------
// n8n Phase B.2 — where an Organization's workflow permission grants are kept.
// A grant belongs to one member, one Organization and one n8n instance. The
// store re-checks, in the same transaction as the write and its audit row, that
// the person asking still administers the Organization that owns n8n.
// ---------------------------------------------------------------------------

import type { N8nConnectionScope, N8nPermission } from "../n8n-workflow-identity.js";
import type { TenantRole } from "./tenant.js";

export interface N8nGrantChange {
  actorId: string;
  /** Roles that may manage grants, from the one role table. */
  actorRoles: readonly TenantRole[];
  userId: string;
  permission: N8nPermission;
}

export interface N8nGrantReader {
  listUserGrants(scope: N8nConnectionScope, userId: string): Promise<N8nPermission[]>;
}

export interface N8nGrantStore extends N8nGrantReader {
  /** Every member of ONE Organization, with the grants stored for this connection. */
  listMembers(scope: N8nConnectionScope): Promise<Array<{ userId: string; name: string; role: TenantRole; grants: N8nPermission[] }>>;
  grant(scope: N8nConnectionScope, change: N8nGrantChange): Promise<"granted" | "already_granted" | "not_a_member" | "actor_not_allowed">;
  revoke(scope: N8nConnectionScope, change: N8nGrantChange): Promise<"revoked" | "not_granted" | "actor_not_allowed">;
}

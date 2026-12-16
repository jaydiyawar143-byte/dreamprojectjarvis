import type { Role, Permission, ToolPermission } from "@jarvis/core";

const ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  owner: [
    { resource: "*", action: "admin" },
  ],
  admin: [
    { resource: "agents", action: "read" },
    { resource: "agents", action: "write" },
    { resource: "agents", action: "execute" },
    { resource: "conversations", action: "read" },
    { resource: "conversations", action: "write" },
    { resource: "approvals", action: "read" },
    { resource: "approvals", action: "write" },
    { resource: "audit", action: "read" },
    { resource: "settings", action: "read" },
    { resource: "tools", action: "read" },
    { resource: "tools", action: "write" },
    { resource: "tools", action: "execute" },
  ],
  member: [
    { resource: "conversations", action: "read" },
    { resource: "conversations", action: "write" },
    { resource: "agents", action: "execute" },
    { resource: "knowledge", action: "read" },
    { resource: "knowledge", action: "write" },
    { resource: "tools", action: "read" },
    { resource: "tools", action: "write" },
  ],
  viewer: [
    { resource: "conversations", action: "read" },
    { resource: "agents", action: "read" },
    { resource: "knowledge", action: "read" },
    { resource: "tools", action: "read" },
  ],
};

const ROLE_KEYS = Object.keys(ROLE_PERMISSIONS) as Role[];

/**
 * The role reaching this service is not guaranteed to be one of the `Role`
 * literals, even though the type says so. An access token is signed elsewhere
 * and verified without narrowing, so `"MEMBER"` — the database enum's casing —
 * arrives as a plain string. Permission is the one authority every gate asks
 * (agent selection, pending-action gating, tool approval, the executor), so
 * the casing is settled here, once, instead of at each caller.
 *
 * An unrecognised role has no entry and is refused. It is never widened into
 * `owner`'s wildcard.
 */
function canonicalRole(role: unknown): Role | undefined {
  if (typeof role !== "string") return undefined;
  const normalised = role.toLowerCase();
  return (ROLE_KEYS as string[]).includes(normalised)
    ? (normalised as Role)
    : undefined;
}

function permissionsFor(role: unknown): Permission[] {
  const canonical = canonicalRole(role);
  return canonical ? ROLE_PERMISSIONS[canonical] : [];
}

export class PermissionService {
  hasPermission(
    role: Role,
    resource: string,
    action: Permission["action"]
  ): boolean {
    return permissionsFor(role).some(
      (p) =>
        (p.resource === "*" || p.resource === resource) &&
        (p.action === "admin" || p.action === action)
    );
  }

  getPermissions(role: Role): Permission[] {
    return permissionsFor(role);
  }

  checkToolPermissions(
    role: Role,
    requiredPermissions: ToolPermission[]
  ): boolean {
    return requiredPermissions.every((perm) =>
      this.hasPermission(role, "tools", perm)
    );
  }
}

// ---------------------------------------------------------------------------
// The role that reaches a permission check is a string, not a union.
//
// An access token is signed by one process and verified by another without
// narrowing `payload.role`, and the database stores the Prisma enum's casing
// (`MEMBER`). `ROLE_PERMISSIONS` is keyed by the lowercase `Role` literals, so
// an un-normalised role used to find no entry at all and every permission was
// refused — including `read`, which the general assistant requires. The symptom
// was a live `AGENT_ERROR: No available agents` on every chat turn.
//
// The canonicalisation is settled once, in this service, because it is the
// authority the orchestrator, the pending-action gate, the approval service and
// the executor all ask.
// ---------------------------------------------------------------------------

import { describe, it, expect } from "vitest";
import type { Role } from "@jarvis/core";

import { PermissionService } from "../src/permissions.js";

/** The runtime value a verified token can carry, which the type does not admit. */
const asTokenRole = (role: string) => role as unknown as Role;

describe("PermissionService — role casing", () => {
  const permissions = new PermissionService();

  it("grants a lowercase member its permissions", () => {
    expect(permissions.hasPermission("member", "tools", "read")).toBe(true);
    expect(permissions.hasPermission("member", "conversations", "write")).toBe(true);
  });

  it("grants the same permissions to an uppercase MEMBER token", () => {
    expect(permissions.hasPermission(asTokenRole("MEMBER"), "tools", "read")).toBe(true);
    expect(permissions.hasPermission(asTokenRole("MEMBER"), "tools", "write")).toBe(true);
    expect(permissions.hasPermission(asTokenRole("MEMBER"), "conversations", "write")).toBe(true);
  });

  it("returns the same permission set for either casing", () => {
    expect(permissions.getPermissions(asTokenRole("MEMBER"))).toEqual(
      permissions.getPermissions("member")
    );
  });

  it("answers checkToolPermissions for an uppercase role", () => {
    expect(permissions.checkToolPermissions(asTokenRole("MEMBER"), ["read"])).toBe(true);
    // A member may read and write tools, but not execute them.
    expect(permissions.checkToolPermissions(asTokenRole("MEMBER"), ["execute"])).toBe(false);
  });

  it("still refuses what the role does not hold, in either casing", () => {
    expect(permissions.hasPermission("viewer", "tools", "write")).toBe(false);
    expect(permissions.hasPermission(asTokenRole("VIEWER"), "tools", "write")).toBe(false);
    expect(permissions.hasPermission(asTokenRole("MEMBER"), "audit", "read")).toBe(false);
  });

  it("never widens an unknown role into a wildcard", () => {
    // `owner` is the only wildcard. An unrecognised role must stay refused.
    for (const role of ["SUPERUSER", "root", "owner ", "admin\n", ""]) {
      expect(permissions.hasPermission(asTokenRole(role), "tools", "read")).toBe(false);
      expect(permissions.hasPermission(asTokenRole(role), "settings", "admin")).toBe(false);
      expect(permissions.getPermissions(asTokenRole(role))).toEqual([]);
    }
  });

  it("fails closed for a missing role instead of throwing", () => {
    const missing = undefined as unknown as Role;

    expect(() => permissions.hasPermission(missing, "tools", "read")).not.toThrow();
    expect(permissions.hasPermission(missing, "tools", "read")).toBe(false);
    expect(permissions.getPermissions(missing)).toEqual([]);
  });

  it("keeps the owner wildcard case-insensitive too", () => {
    expect(permissions.hasPermission(asTokenRole("OWNER"), "anything", "admin")).toBe(true);
    expect(permissions.hasPermission(asTokenRole("OWNER"), "settings", "write")).toBe(true);
  });
});

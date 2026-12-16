// n8n Phase B.2 — the grant store, the binding the allow-list writer records and
// the migration. A fake Prisma client: no database is reached.
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { PrismaN8nRepository } from "../src/repositories/n8n-repository.js";
import { PrismaN8nGrantRepository } from "../src/repositories/n8n-grant-repository.js";

const scope = { tenantId: "org-a", instanceKey: "inst1" };

function grantFake(over: { actorRole?: string | null; ownerTenant?: string; targetRole?: string | null; existing?: boolean; auditFails?: boolean } = {}) {
  const actorRole = over.actorRole === undefined ? "OWNER" : over.actorRole;
  const targetRole = over.targetRole === undefined ? "MEMBER" : over.targetRole;
  const writes: string[] = [];
  const tx = {
    automationConnectorOwner: { findUnique: vi.fn(async () => ({ tenantId: over.ownerTenant ?? "org-a" })) },
    tenantMembership: {
      findUnique: vi.fn(async ({ where }: any) => {
        const role = where.tenantId_userId.userId === "actor" ? actorRole : targetRole;
        return role ? { role } : null;
      }),
    },
    n8nWorkflowGrant: {
      createMany: vi.fn(async () => (writes.push("grant"), { count: over.existing ? 0 : 1 })),
      deleteMany: vi.fn(async () => (writes.push("revoke"), { count: over.existing === false ? 0 : 1 })),
      findMany: vi.fn(async () => [{ permission: "workflow_read" }, { permission: "something_else" }]),
    },
    auditLog: {
      create: vi.fn(async (_args: any) => {
        if (over.auditFails) throw new Error("audit down");
        writes.push("audit");
      }),
    },
  };
  const options: unknown[] = [];
  const prisma = {
    ...tx,
    $transaction: vi.fn(async (fn: any, opts: unknown) => (options.push(opts), fn(tx))),
  };
  return { repo: new PrismaN8nGrantRepository(prisma as never), tx, writes, options };
}

const change = { actorId: "actor", actorRoles: ["owner", "admin"] as const, userId: "target", permission: "workflow_execute" as const };

describe("the grant store", () => {
  it("writes the grant and its audit row in one serializable transaction", async () => {
    const { repo, tx, writes, options } = grantFake();
    expect(await repo.grant(scope, change)).toBe("granted");
    expect(writes).toEqual(["grant", "audit"]);
    expect(options).toEqual([{ isolationLevel: "Serializable" }]);
    expect(tx.n8nWorkflowGrant.createMany).toHaveBeenCalledWith({
      data: [{ tenantId: "org-a", userId: "target", instanceKey: "inst1", permission: "workflow_execute", grantedById: "actor" }],
      skipDuplicates: true,
    });
    expect(tx.auditLog.create.mock.calls[0]![0].data).toMatchObject({
      userId: "actor",
      action: "n8n.permission.grant",
      result: "SUCCESS",
      metadata: { tenantId: "org-a", targetUserId: "target", permission: "workflow_execute", connectionId: "inst1" },
    });
  });

  it("revokes exactly one member's one permission on this connection, with its audit row", async () => {
    const { repo, tx, writes } = grantFake();
    expect(await repo.revoke(scope, change)).toBe("revoked");
    expect(writes).toEqual(["revoke", "audit"]);
    expect(tx.n8nWorkflowGrant.deleteMany).toHaveBeenCalledWith({
      where: { tenantId: "org-a", userId: "target", instanceKey: "inst1", permission: "workflow_execute" },
    });
  });

  it("changes nothing for an actor who no longer administers the owning organization", async () => {
    for (const over of [{ actorRole: "MEMBER" }, { actorRole: null }, { ownerTenant: "org-b" }]) {
      const { repo, writes } = grantFake(over);
      expect(await repo.grant(scope, change), JSON.stringify(over)).toBe("actor_not_allowed");
      expect(await repo.revoke(scope, change), JSON.stringify(over)).toBe("actor_not_allowed");
      expect(writes).toEqual([]);
    }
  });

  it("grants nothing to somebody who is not a member", async () => {
    const { repo, writes } = grantFake({ targetRole: null });
    expect(await repo.grant(scope, change)).toBe("not_a_member");
    expect(writes).toEqual([]);
  });

  it("does not report success when the audit row cannot be written", async () => {
    const { repo } = grantFake({ auditFails: true });
    await expect(repo.grant(scope, change)).rejects.toThrow();
    await expect(repo.revoke(scope, change)).rejects.toThrow();
  });

  it("says when there was nothing to change, and audits nothing", async () => {
    const granted = grantFake({ existing: true });
    expect(await granted.repo.grant(scope, change)).toBe("already_granted");
    const revoked = grantFake({ existing: false });
    expect(await revoked.repo.revoke(scope, change)).toBe("not_granted");
    expect(granted.writes).not.toContain("audit");
    expect(revoked.writes).not.toContain("audit");
  });

  it("reads one member's grants for one organization and connection, ignoring anything unknown", async () => {
    const { repo, tx } = grantFake();
    expect(await repo.listUserGrants(scope, "target")).toEqual(["workflow_read"]);
    expect(tx.n8nWorkflowGrant.findMany).toHaveBeenCalledWith({
      where: { tenantId: "org-a", instanceKey: "inst1", userId: "target" },
      select: { permission: true },
    });
  });
});

describe("the allow-list writer binds a row to its connection", () => {
  const input = { userId: "u1", name: "W", webhookPath: "p", entryRef: "inst1:7", versionId: "v2", tenantId: "org-a", instanceKey: "inst1" };

  function workflowFake(existing: Record<string, unknown> | null) {
    const calls: { create: any[]; update: any[] } = { create: [], update: [] };
    const tx = {
      n8nWorkflow: {
        findFirst: vi.fn(async () => existing),
        findUnique: vi.fn(async () => null),
        create: vi.fn(async (args: any) => void calls.create.push(args.data)),
        update: vi.fn(async (args: any) => void calls.update.push(args.data)),
      },
    };
    return { repo: new PrismaN8nRepository({ $transaction: async (fn: any) => fn(tx) } as never), calls };
  }
  const existing = { id: "w1", webhookPath: "p", libraryVersionId: "v2", isActive: true, tenantId: "org-a", instanceKey: "inst1" };

  it("records the organization and instance on a new row", async () => {
    const { repo, calls } = workflowFake(null);
    expect(await repo.registerLibraryWorkflow(input)).toEqual({ outcome: "created" });
    expect(calls.create[0]).toMatchObject({ tenantId: "org-a", instanceKey: "inst1", libraryVersionId: "v2" });
  });

  it("leaves a row already bound at this version alone", async () => {
    const { repo, calls } = workflowFake(existing);
    expect(await repo.registerLibraryWorkflow(input)).toEqual({ outcome: "unchanged" });
    expect(calls.update).toEqual([]);
  });

  it("binds a legacy row only through this approved write, keeping its metadata for review", async () => {
    const { repo, calls } = workflowFake({ ...existing, tenantId: null, instanceKey: null });
    expect(await repo.registerLibraryWorkflow(input)).toEqual({ outcome: "updated" });
    expect(calls.update[0]).toMatchObject({ tenantId: "org-a", instanceKey: "inst1" });
    expect(calls.update[0]).not.toHaveProperty("description");
    // Nothing stamps old metadata as current.
    expect(calls.update[0]).not.toHaveProperty("metadataVersionId");
  });

  it("clears what another organization wrote when the connection changed hands", async () => {
    const { repo, calls } = workflowFake({ ...existing, tenantId: "org-b" });
    await repo.registerLibraryWorkflow(input);
    expect(calls.update[0]).toMatchObject({ tenantId: "org-a", description: null, inputContract: Prisma.DbNull, metadataVersionId: null });
  });

  it("clears the observed version when a new one is approved", async () => {
    const { repo, calls } = workflowFake({ ...existing, libraryVersionId: "v1" });
    expect(await repo.registerLibraryWorkflow(input)).toEqual({ outcome: "updated" });
    expect(calls.update[0]).toMatchObject({ libraryVersionId: "v2", observedVersionId: null });
  });

  it("counts only rows bound to the given connection as registered", async () => {
    const findMany = vi.fn(async () => []);
    await new PrismaN8nRepository({ n8nWorkflow: { findMany } } as never).findLibraryRegistrations("u1", ["inst1:7"], scope);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ tenantId: "org-a", instanceKey: "inst1" }) }));
  });

  it("stamps the metadata version and records an observed one, scoped by owner", async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const repo = new PrismaN8nRepository({ n8nWorkflow: { updateMany } } as never);
    await repo.updateWorkflowMetadata("u1", "w1", { description: "d" }, { metadataVersionId: "v2" });
    expect(updateMany).toHaveBeenLastCalledWith({ where: { id: "w1", userId: "u1" }, data: { description: "d", metadataVersionId: "v2" } });
    await repo.recordObservedVersion("u1", "w1", "v9");
    expect(updateMany).toHaveBeenLastCalledWith({ where: { id: "w1", userId: "u1" }, data: { observedVersionId: "v9" } });
  });
});

describe("the migration", () => {
  const dir = new URL("../prisma/migrations/", import.meta.url);
  const name = "20261126180000_phaseb2_n8n_grants_and_binding";
  const sql = () => readFileSync(new URL(`${name}/migration.sql`, dir), "utf8");

  it("comes after the Phase B.1 migration, which is untouched", () => {
    const names = readdirSync(dir).filter((entry) => /^\d/.test(entry)).sort();
    const at = names.indexOf("20261126120000_phaseb1_n8n_workflow_metadata");
    expect(names.slice(at, at + 2)).toEqual(["20261126120000_phaseb1_n8n_workflow_metadata", name]);
  });

  it("only adds: nullable columns, one table, no backfill and no default grant", () => {
    const text = sql().replace(/--.*$/gm, "");
    for (const column of ["tenant_id", "instance_key", "metadata_version_id", "observed_version_id"]) {
      expect(text).toMatch(new RegExp(`ADD COLUMN "${column}" TEXT(,|;)`));
    }
    expect(text).not.toMatch(/\b(DROP|DELETE FROM|UPDATE "|INSERT INTO)\b/);
    expect(text).toContain('CREATE TABLE "N8nWorkflowGrant"');
    // A grant cannot outlive the membership it was given to.
    expect(text).toMatch(/FOREIGN KEY \("tenant_id", "user_id"\) REFERENCES "TenantMembership"\("tenant_id", "user_id"\) ON DELETE CASCADE/);
    expect(text).toMatch(/CHECK \("permission" IN \('workflow_read', 'workflow_execute'\)\)/);
  });

  it("matches the Prisma schema", () => {
    const schema = readFileSync(new URL("../prisma/schema.prisma", import.meta.url), "utf8");
    expect(schema).toContain("model N8nWorkflowGrant {");
    for (const column of ["tenant_id", "instance_key", "metadata_version_id", "observed_version_id"]) {
      expect(schema).toContain(`@map("${column}")`);
    }
  });
});

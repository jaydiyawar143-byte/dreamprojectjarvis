// n8n Phase B.3 — access requests and assignments: the store's rules and the
// migration. A fake Prisma client: no database is reached.
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { PrismaN8nAccessRepository } from "../src/repositories/n8n-access-repository.js";

const scope = { tenantId: "org-a", instanceKey: "inst1" };
const managers = ["owner", "admin"] as const;
const assignees = ["owner", "admin", "member"] as const;

interface Over {
  actorRole?: string | null;
  requesterRole?: string | null;
  requesterGrant?: boolean;
  ownerTenant?: string;
  request?: Record<string, unknown> | null;
  decided?: number;
  rowByRef?: Record<string, unknown> | null;
  pathHolder?: Record<string, unknown> | null;
  assignment?: Record<string, unknown> | null;
  auditFails?: boolean;
}

const stored = {
  id: "req-1",
  tenantId: "org-a",
  requesterId: "u-member",
  instanceKey: "inst1",
  entryId: "wf7",
  versionId: "v1",
  workflowName: "New Lead Follow-up",
  status: "PENDING",
  createdAt: new Date(0),
  decidedAt: null,
  decidedById: null,
  membership: { user: { name: "Mira" } },
};

function fake(over: Over = {}) {
  const writes: string[] = [];
  const tx = {
    automationConnectorOwner: { findUnique: vi.fn(async () => ({ tenantId: over.ownerTenant ?? "org-a" })) },
    tenantMembership: {
      findUnique: vi.fn(async ({ where }: any) => {
        const isActor = where.tenantId_userId.userId === "actor";
        const role = isActor
          ? over.actorRole === undefined ? "OWNER" : over.actorRole
          : over.requesterRole === undefined ? "MEMBER" : over.requesterRole;
        return role ? { role } : null;
      }),
    },
    n8nWorkflowGrant: { findFirst: vi.fn(async () => (over.requesterGrant === false ? null : { id: "g" })) },
    n8nWorkflowAccessRequest: {
      findFirst: vi.fn(async (_args: any) => (over.request === undefined ? stored : over.request)),
      findMany: vi.fn(async (_args: any) => [stored]),
      findUnique: vi.fn(async (_args: any) => (over.request === undefined ? null : over.request)),
      create: vi.fn(async ({ data }: any) => (writes.push("request"), { ...stored, ...data })),
      updateMany: vi.fn(async (_args: any) => (writes.push("decide"), { count: over.decided ?? 1 })),
    },
    n8nWorkflow: {
      findFirst: vi.fn(async (_args: any) => (over.assignment !== undefined ? over.assignment : (over.rowByRef ?? null))),
      findUnique: vi.fn(async () => over.pathHolder ?? null),
      findMany: vi.fn(async (_args: any) => []),
      create: vi.fn(async (_args: any) => void writes.push("assign")),
      update: vi.fn(async (_args: any) => void writes.push("assign")),
      updateMany: vi.fn(async (_args: any) => (writes.push("deactivate"), { count: 1 })),
      delete: vi.fn(),
      deleteMany: vi.fn(),
    },
    auditLog: {
      create: vi.fn(async (_args: any) => {
        if (over.auditFails) throw new Error("audit down");
        writes.push("audit");
      }),
    },
  };
  const options: unknown[] = [];
  const prisma = { ...tx, $transaction: vi.fn(async (fn: any, opts: unknown) => (options.push(opts), fn(tx))) };
  return { repo: new PrismaN8nAccessRepository(prisma as never), tx, writes, options };
}

const approval = { actorId: "actor", actorRoles: managers, assigneeRoles: assignees, requestId: "req-1", webhookPath: "lead", name: "New Lead Follow-up" };

describe("access requests", () => {
  const input = { requesterId: "u-member", entryId: "wf7", versionId: "v1", workflowName: "New Lead Follow-up" };

  it("records a pending request with a duplicate key and its audit row, assigning nothing", async () => {
    const { repo, tx, writes } = fake({ request: undefined });
    const made = await repo.createRequest(scope, input);
    expect(made.existing).toBe(false);
    expect(writes).toEqual(["request", "audit"]);
    const data = tx.n8nWorkflowAccessRequest.create.mock.calls[0]![0].data;
    expect(data).toMatchObject({ tenantId: "org-a", instanceKey: "inst1", requesterId: "u-member", entryId: "wf7", versionId: "v1", status: "PENDING" });
    expect(data.pendingKey).toEqual(expect.any(String));
    expect(tx.auditLog.create.mock.calls[0]![0].data).toMatchObject({ userId: "u-member", action: "n8n.access.request" });
  });

  it("answers a duplicate with the request already waiting", async () => {
    const { repo, tx, writes } = fake({ request: stored });
    expect(await repo.createRequest(scope, input)).toMatchObject({ existing: true, request: { id: "req-1" } });
    expect(tx.n8nWorkflowAccessRequest.create).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("reads only this organization's and connection's requests", async () => {
    const { repo, tx } = fake();
    await repo.listRequests(scope, { status: "PENDING" });
    await repo.findRequest(scope, "req-1");
    expect(tx.n8nWorkflowAccessRequest.findMany.mock.calls[0]![0].where).toEqual({ tenantId: "org-a", instanceKey: "inst1", status: "PENDING" });
    expect(tx.n8nWorkflowAccessRequest.findFirst.mock.calls[0]![0].where).toEqual({ id: "req-1", tenantId: "org-a", instanceKey: "inst1" });
  });
});

describe("deciding a request", () => {
  it("decides, assigns to the requester and audits in one serializable transaction", async () => {
    const { repo, tx, writes, options } = fake();
    expect(await repo.approveRequest(scope, approval)).toBe("approved");
    expect(writes).toEqual(["decide", "assign", "audit"]);
    expect(options).toEqual([{ isolationLevel: "Serializable" }]);
    expect(tx.n8nWorkflowAccessRequest.updateMany.mock.calls[0]![0]).toMatchObject({
      where: { id: "req-1", tenantId: "org-a", instanceKey: "inst1", status: "PENDING" },
      data: { status: "APPROVED", decidedById: "actor", pendingKey: null },
    });
    expect(tx.n8nWorkflow.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ userId: "u-member", webhookPath: "lead", libraryEntryRef: "inst1:wf7", libraryVersionId: "v1", tenantId: "org-a", instanceKey: "inst1", isActive: true }),
    });
    expect(tx.auditLog.create.mock.calls[0]![0].data).toMatchObject({ userId: "actor", action: "n8n.access.approve", metadata: expect.objectContaining({ targetUserId: "u-member" }) });
  });

  it("writes nothing once the request is decided, so a revoked assignment is never brought back", async () => {
    for (const status of ["APPROVED", "REJECTED"]) {
      const { repo, writes } = fake({ request: { ...stored, status } });
      expect(await repo.approveRequest(scope, approval)).toBe("not_pending");
      expect(await repo.rejectRequest(scope, { actorId: "actor", actorRoles: managers, requestId: "req-1" })).toBe("not_pending");
      expect(writes).toEqual([]);
    }
    const raced = fake({ decided: 0 });
    expect(await raced.repo.approveRequest(scope, approval)).toBe("not_pending");
    expect(raced.writes).toEqual(["decide"]);
  });

  it("refuses an actor who no longer administers the owning organization, and a reviewer of their own request", async () => {
    for (const over of [{ actorRole: "MEMBER" }, { actorRole: null }, { ownerTenant: "org-b" }, { request: { ...stored, requesterId: "actor" } }]) {
      const { repo, writes } = fake(over);
      expect(await repo.approveRequest(scope, approval), JSON.stringify(over)).toBe("actor_not_allowed");
      expect(writes).toEqual([]);
    }
  });

  it("assigns nothing to somebody who left, became a viewer or lost workflow_read", async () => {
    for (const over of [{ requesterRole: null }, { requesterRole: "VIEWER" }, { requesterGrant: false }]) {
      const { repo, writes } = fake(over);
      expect(await repo.approveRequest(scope, approval), JSON.stringify(over)).toBe("requester_not_eligible");
      expect(writes).toEqual([]);
    }
  });

  it("rolls the decision back when the webhook belongs to another row, or the audit cannot be written", async () => {
    const taken = fake({ pathHolder: { id: "other", libraryEntryRef: "inst1:other" } });
    expect(await taken.repo.approveRequest(scope, approval)).toBe("conflict");
    expect(taken.writes).toEqual(["decide"]); // thrown out of the transaction
    await expect(fake({ auditFails: true }).repo.approveRequest(scope, approval)).rejects.toThrow();
  });

  it("rejects without assigning", async () => {
    const { repo, writes } = fake();
    expect(await repo.rejectRequest(scope, { actorId: "actor", actorRoles: managers, requestId: "req-1" })).toBe("rejected");
    expect(writes).toEqual(["decide", "audit"]);
  });
});

describe("assignments", () => {
  it("assigns to the actor alone when an owner adds their own", async () => {
    const { repo, tx, writes } = fake();
    expect(await repo.assignOwn(scope, { actorId: "actor", actorRoles: ["owner"], entryId: "wf7", versionId: "v1", webhookPath: "lead", name: "N" })).toBe("created");
    expect(writes).toEqual(["assign", "audit"]);
    expect(tx.n8nWorkflow.create).toHaveBeenCalledTimes(1);
    expect(tx.n8nWorkflow.create.mock.calls[0]![0].data.userId).toBe("actor");
    const admin = fake({ actorRole: "ADMIN" });
    expect(await admin.repo.assignOwn(scope, { actorId: "actor", actorRoles: ["owner"], entryId: "wf7", versionId: "v1", webhookPath: "lead", name: "N" })).toBe("actor_not_allowed");
    expect(admin.writes).toEqual([]);
  });

  it("deactivates exactly the one assignment, keeping the row and its history", async () => {
    const { repo, tx, writes } = fake({ assignment: { id: "w1", userId: "u-member", libraryEntryRef: "inst1:wf7" } });
    expect(await repo.revokeAssignment(scope, { actorId: "actor", actorRoles: managers, assignmentId: "w1" })).toBe("revoked");
    expect(writes).toEqual(["deactivate", "audit"]);
    expect(tx.n8nWorkflow.updateMany).toHaveBeenCalledWith({
      where: { id: "w1", tenantId: "org-a", instanceKey: "inst1", isActive: true },
      data: { isActive: false },
    });
    expect(tx.n8nWorkflow.delete).not.toHaveBeenCalled();
    expect(tx.n8nWorkflow.deleteMany).not.toHaveBeenCalled();
  });

  it("finds nothing of another organization or connection, and refuses a non-manager", async () => {
    const missing = fake({ assignment: null });
    expect(await missing.repo.revokeAssignment(scope, { actorId: "actor", actorRoles: managers, assignmentId: "w9" })).toBe("not_found");
    expect(missing.tx.n8nWorkflow.findFirst.mock.calls[0]![0].where).toEqual({ id: "w9", tenantId: "org-a", instanceKey: "inst1", isActive: true });
    const member = fake({ actorRole: "MEMBER", assignment: { id: "w1", userId: "u" } });
    expect(await member.repo.revokeAssignment(scope, { actorId: "actor", actorRoles: managers, assignmentId: "w1" })).toBe("actor_not_allowed");
    expect(member.writes).toEqual([]);
  });
});

describe("the Phase B.3 migration", () => {
  const root = new URL("../prisma/migrations/", import.meta.url);
  const name = "20261126240000_phaseb3_n8n_access_requests";

  it("comes after B.2 and only adds the request table", () => {
    const names = readdirSync(root).filter((n) => !n.endsWith(".toml")).sort();
    expect(names.indexOf(name)).toBeGreaterThan(names.indexOf("20261126180000_phaseb2_n8n_grants_and_binding"));
    const sql = readFileSync(new URL(`${name}/migration.sql`, root), "utf8").replace(/--.*$/gm, "");
    expect(sql).toContain('CREATE TABLE "N8nWorkflowAccessRequest"');
    expect(sql).toMatch(/CREATE UNIQUE INDEX [^;]*"pending_key"/);
    expect(sql).toMatch(/CHECK \("status" IN \('PENDING', 'APPROVED', 'REJECTED'\)\)/);
    expect(sql).toMatch(/REFERENCES "TenantMembership"\("tenant_id", "user_id"\) ON DELETE CASCADE/);
    expect(sql).not.toMatch(/\b(DROP|DELETE FROM|UPDATE "|INSERT INTO|TRUNCATE)\b/);
    expect(sql).not.toMatch(/ALTER TABLE "(?!N8nWorkflowAccessRequest)/);
  });
});

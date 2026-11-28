// ---------------------------------------------------------------------------
// A3 — the approval store records WHERE an n8n.trigger approval points, read by
// the server from the requester's own row when the approval is made. A stub
// Prisma client stands in: no database.
// ---------------------------------------------------------------------------

import { describe, it, expect } from "vitest";
import { computeParamsHash, n8nApprovalBinding } from "@jarvis/core";
import { PrismaApprovalRepository } from "../src/repositories/approval-repository.js";

const WORKFLOW = {
  id: "wf-1",
  userId: "user-1",
  name: "Daily report",
  webhookPath: "secret-path-abc",
  isActive: true,
  tenantId: "org-1",
  instanceKey: "instance-a",
  libraryVersionId: "v1",
};

function stub(workflows: Array<typeof WORKFLOW> = [{ ...WORKFLOW }]) {
  const rows = new Map<string, Record<string, unknown>>();
  const prisma = {
    n8nWorkflow: {
      findFirst: async ({ where }: { where: { id: string; userId: string; isActive: boolean } }) =>
        workflows.find((w) => w.id === where.id && w.userId === where.userId && w.isActive === where.isActive) ?? null,
    },
    approval: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `a${rows.size + 1}`, createdAt: new Date(), resolvedAt: null, ...data };
        rows.set(row.id, row);
        return row;
      },
      findUnique: async ({ where }: { where: { id: string } }) => rows.get(where.id) ?? null,
      findFirst: async ({ where }: { where: { id: string; userId: string } }) => {
        const row = rows.get(where.id);
        return row && row.userId === where.userId ? row : null;
      },
      updateMany: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = rows.get(where.id);
        if (!row) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    },
  };
  return { repo: new PrismaApprovalRepository(prisma as never), rows };
}

const request = (params: Record<string, unknown>, userId = "user-1") => ({
  userId,
  toolId: "n8n.trigger",
  action: "execute",
  params,
  paramsHash: computeParamsHash(params),
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
});

const PARAMS = { workflowId: "wf-1", payload: { day: "monday" } };

describe("A3 — destination binding in the approval store", () => {
  it("records the destination and hands the parameters back exactly as requested", async () => {
    const { repo, rows } = stub();
    const created = await repo.create(request(PARAMS));
    const read = await repo.findByIdForUser(created.id, "user-1");

    expect(read?.params).toEqual(PARAMS);
    expect(computeParamsHash(read!.params)).toBe(read!.paramsHash);
    expect(read?.binding).toEqual(n8nApprovalBinding(WORKFLOW));
    expect(read?.binding).toMatchObject({ workflowId: "wf-1", tenantId: "org-1", instanceKey: "instance-a", versionId: "v1" });
    // The webhook path is the address of a live endpoint: only its hash is kept.
    expect(JSON.stringify([...rows.values()])).not.toContain("secret-path-abc");
  });

  it("ignores a binding supplied by the caller", async () => {
    const { repo } = stub();
    const forged = { ...n8nApprovalBinding(WORKFLOW), versionId: "forged" };
    const created = await repo.create(request({ ...PARAMS, __jarvisN8nBinding: forged }));

    expect(created.binding?.versionId).toBe("v1");
    expect(created.params).not.toHaveProperty("__jarvisN8nBinding");
    // The caller's copy is dropped from what is stored, so the STORED parameters
    // no longer match the hash and a confirmation that replays them cannot run.
    // A direct caller who repeats the same request is a different matter: its
    // parameters still match the hash. The forged value is never read, and the
    // tool itself refuses the unexpected field.
    expect(computeParamsHash(created.params)).not.toBe(created.paramsHash);
  });

  it("records no binding for a workflow that is not the requester's", async () => {
    const { repo } = stub();
    const created = await repo.create(request(PARAMS, "user-2"));
    expect(created.binding).toBeUndefined();
    expect(created.params).toEqual(PARAMS);
  });

  it("re-binds when a pending action's parameters change", async () => {
    const { repo } = stub([{ ...WORKFLOW }, { ...WORKFLOW, id: "wf-2", name: "Other", webhookPath: "other" }]);
    const created = await repo.create(request(PARAMS));
    const next = { workflowId: "wf-2" };
    const updated = await repo.updateParams(created.id, next, computeParamsHash(next));

    expect(updated?.params).toEqual(next);
    expect(updated?.binding?.workflowId).toBe("wf-2");
  });

  it("leaves other tools' parameters alone", async () => {
    const { repo, rows } = stub();
    const created = await repo.create({ ...request(PARAMS), toolId: "whatsapp.send" });
    expect(created.binding).toBeUndefined();
    expect(rows.get(created.id)?.params).toEqual(PARAMS);
  });
});

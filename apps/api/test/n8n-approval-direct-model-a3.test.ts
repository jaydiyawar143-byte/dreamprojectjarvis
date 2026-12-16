// ---------------------------------------------------------------------------
// A3 round 5 — a run asked for outside a chat card gets nowhere: the executor
// records an approval that belongs to no conversation, and even marked approved
// it runs nothing when asked again. Only a card's Confirm does (see
// n8n-card-sole-trigger-a3). Real ToolExecutor, ApprovalService and n8n tool;
// approvals, runs and transport in memory. No network, no database.
// ---------------------------------------------------------------------------

import { describe, it, expect } from "vitest";
import { computeParamsHash, n8nApprovalBinding, type Approval, type ApprovalConsumptionInput } from "@jarvis/core";
import { ApprovalService, AuditLogger, PermissionService } from "@jarvis/security";
import { InMemoryN8nRepository, MemoryExecutionJournal, MockN8nProvider, N8nTriggerWorkflowTool, ToolExecutor, ToolRegistry, mockKeyDeriver } from "@jarvis/tools";

const ROW = {
  id: "wf-1", userId: "u", name: "Delete old invoices", webhookPath: "p", isActive: true, createdAt: new Date(),
  tenantId: "org-1", instanceKey: "instance-a", libraryVersionId: "v1",
};

function world() {
  const rows: Approval[] = [];
  const approvals = {
    create: async (data: Omit<Approval, "id" | "status" | "createdAt">) => {
      const approval: Approval = { ...data, id: `ap-${rows.length + 1}`, status: "pending", createdAt: new Date().toISOString(), binding: n8nApprovalBinding(ROW) };
      rows.push(approval);
      return approval;
    },
    findById: async (id: string) => rows.find((a) => a.id === id) ?? null,
    findByIdForUser: async (id: string) => rows.find((a) => a.id === id) ?? null,
    listByUser: async () => ({ items: [...rows].reverse(), total: rows.length }),
    findExistingForTool: async () => rows.at(-1) ?? null,
    consumeForExecution: async (input: ApprovalConsumptionInput) => {
      const found = rows.find((a) => a.id === input.approvalId);
      if (!found || found.status !== "approved" || found.paramsHash !== input.paramsHash) return { ok: false as const, reason: "not approved" };
      found.status = "consumed";
      return { ok: true as const };
    },
  };
  const repo = new InMemoryN8nRepository();
  repo.workflows = [{ ...ROW }];
  const provider = new MockN8nProvider();
  const tools = new ToolRegistry();
  tools.register(
    new N8nTriggerWorkflowTool(provider, repo, mockKeyDeriver, undefined, undefined, undefined, {
      approvals: approvals as never,
      journal: new MemoryExecutionJournal(),
    })
  );
  const audit = new AuditLogger({ create: async (entry) => ({ ...entry, id: "a", timestamp: new Date() }) as never, query: async () => [] });
  const executor = new ToolExecutor(tools, new PermissionService(), new ApprovalService(approvals as never), audit);
  const ask = () =>
    executor.execute({ toolId: "n8n.trigger", params: { workflowId: "wf-1" }, userId: "u", role: "owner", conversationId: "conv-1", traceId: "00000000-0000-4000-8000-0000000000f6" });
  return { rows, provider, ask };
}

describe("a run asked for outside a chat card", () => {
  it("belongs to no conversation and sends nothing until approved", async () => {
    const w = world();
    expect((await w.ask()).status).toBe("approval_pending");
    expect(w.rows).toHaveLength(1);
    expect(w.rows[0]!.conversationId).toBeUndefined();
    expect(w.rows[0]!.paramsHash).toBe(computeParamsHash({ workflowId: "wf-1" }));
    expect((await w.ask()).status).toBe("approval_pending");
    expect(w.provider.triggered).toHaveLength(0);
  });

  it("runs nothing when the same request is made again after approval, and leaves the approval unspent", async () => {
    const w = world();
    await w.ask();
    w.rows[0]!.status = "approved";
    const again = await w.ask();
    expect(again.status).not.toBe("completed");
    expect(JSON.stringify(again)).toContain("only from the Confirm button");
    expect(w.provider.triggered).toHaveLength(0);
    expect(w.rows[0]!.status).toBe("approved");
  });
});

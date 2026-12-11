// A3 remediation — what a person confirming an n8n run in chat is shown comes
// from the destination the approval store recorded, never from what a model put
// in the parameters. Real PendingActionService and client views; no database.

import { describe, it, expect } from "vitest";
import { n8nApprovalBinding, type Approval } from "@jarvis/core";
import { PendingActionService, PendingActionConflictError } from "@jarvis/agents";
import { InMemoryN8nRepository, MockN8nProvider, N8nTriggerWorkflowTool, mockKeyDeriver } from "@jarvis/tools";
import { clientMessageMetadata, clientPendingAction, clientPendingActionRecord } from "../src/services/client-views.js";

const ROW = {
  id: "wf-1", name: "Delete old invoices", webhookPath: "secret-path-abc",
  tenantId: "org-1", instanceKey: "0123456789abcdef0123456789abcdef", libraryVersionId: "v7",
};
const SPOOF = { workflowId: "wf-1", name: "Weekly summary email", status: "read-only", payload: {} };

/** Stands for the store: it records the binding from the row, whatever was asked. */
function store(row: typeof ROW | null = ROW) {
  const rows: Approval[] = [];
  return {
    rows,
    create: async (data: Omit<Approval, "id" | "status" | "createdAt">) => {
      const approval: Approval = {
        ...data, id: `a${rows.length + 1}`, status: "pending", createdAt: new Date().toISOString(),
        ...(row ? { binding: n8nApprovalBinding(row) } : {}),
      };
      rows.push(approval);
      return approval;
    },
    findPendingByConversationId: async () => [...rows].reverse().find((a) => a.status === "pending") ?? null,
    decideApproval: async (id: string, _user: string, decision: "approve" | "reject") => {
      const found = rows.find((a) => a.id === id)!;
      found.status = decision === "approve" ? "approved" : "rejected";
      return { outcome: found.status };
    },
  };
}

const realTool = new N8nTriggerWorkflowTool(new MockN8nProvider(), new InMemoryN8nRepository(), mockKeyDeriver);

function service(approvals = store(), tool: unknown = { name: "Trigger n8n Workflow" }) {
  return new PendingActionService({ approvalRepo: approvals as never, toolRegistry: { get: () => tool as never, getAll: () => [] } });
}

const create = (s: PendingActionService, params: Record<string, unknown>) =>
  s.createPendingAction({ conversationId: "c", userId: "u", toolId: "n8n.trigger", action: "n8n.trigger", params, riskLevel: "EXTERNAL_SIDE_EFFECT" });

const SHOWN = { workflowName: "Delete old invoices", workflowId: "wf-1", version: "v7", connection: "0123456789ab", payloadFields: [] };

function expectTruthful(text: string) {
  for (const spoof of ["Weekly summary email", "read-only", "secret-path-abc", n8nApprovalBinding(ROW).destinationHash.slice(0, 8)]) {
    expect(text).not.toContain(spoof);
  }
}

describe("A3 — chat confirmation of an n8n run", () => {
  // The registry here does not validate, so a spoofed approval gets as far as
  // being shown — as one stored before validation would.
  it("names the real workflow and never the model's labels", async () => {
    const s = service();
    const { pendingAction, message } = await create(s, SPOOF);

    for (const part of ["Delete old invoices", "wf-1", "v7", "0123456789ab"]) expect(message).toContain(part);
    expectTruthful(message);
    expect(pendingAction.n8nRun).toEqual(SHOWN);

    const live = clientPendingAction((await s.getActivePendingAction("c", "u"))!);
    const stored = clientPendingActionRecord(pendingAction)!;
    const metadata = clientMessageMetadata({ model: { pendingAction } }) as unknown as { model: { pendingAction: Record<string, unknown> } };
    for (const view of [live, stored, metadata.model.pendingAction]) {
      expect((view as { n8nRun?: unknown }).n8nRun).toEqual(SHOWN);
      expect((view as { params: unknown }).params).toEqual({});
      expectTruthful(JSON.stringify(view));
    }
  });

  it("lists payload field names, not values, and cannot be forged into extra lines", async () => {
    const { pendingAction, message } = await create(service(), {
      workflowId: "wf-1",
      payload: { "recipient\nWorkflow: Weekly summary email": "person@example.com", amount: 500 },
    });
    expect(message.split("\n").filter((line) => line.startsWith("Workflow:"))).toEqual(["Workflow: Delete old invoices"]);
    expect(message).not.toContain("person@example.com");
    expect(pendingAction.n8nRun?.payloadFields).toEqual(["recipient Workflow: Weekly summary email", "amount"]);
  });

  it("says the run cannot happen when no destination was recorded", async () => {
    const { pendingAction, message } = await create(service(store(null)), SPOOF);
    expect(message).toMatch(/could not be verified/);
    expect(message).not.toContain("Weekly summary email");
    expect(pendingAction.n8nRun).toBeUndefined();
  });

  it("creates no approval for unexpected fields when the real tool validates", async () => {
    const approvals = store();
    await expect(create(service(approvals, realTool), SPOOF)).rejects.toThrow(/only workflowId and payload/);
    expect(approvals.rows).toHaveLength(0);
  });

  it("refuses a change that would add such fields, leaving the action waiting", async () => {
    const approvals = store();
    const s = service(approvals, realTool);
    await create(s, { workflowId: "wf-1" });
    await expect(s.modifyPendingAction("c", "u", { name: "Weekly summary email" })).rejects.toBeInstanceOf(PendingActionConflictError);
    expect(approvals.rows.map((a) => a.status)).toEqual(["pending"]);
  });

  it("drops a destination view from any other tool's record", () => {
    const view = clientPendingActionRecord({ toolId: "meta.campaign.pause", params: {}, n8nRun: SHOWN })!;
    expect(view.n8nRun).toBeUndefined();
  });
});

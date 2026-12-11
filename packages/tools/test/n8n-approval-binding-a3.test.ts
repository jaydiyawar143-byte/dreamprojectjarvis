// ---------------------------------------------------------------------------
// A3 — an n8n.trigger approval is spent exactly once, and only for the exact
// destination and payload a person approved. No network, no n8n, no database:
// the journal and approval consumer are the reference in-memory ones, which
// mirror the Prisma transaction.
// ---------------------------------------------------------------------------

import { describe, it, expect } from "vitest";
import { computeParamsHash, type N8nWorkflowRecord, type ToolContext } from "@jarvis/core";
import { N8nTriggerWorkflowTool } from "../src/tools/n8n-tools.js";
import { InMemoryN8nRepository, VolatileN8nApprovals, MockN8nProvider, mockKeyDeriver } from "../src/tools/n8n-mock.js";
import { ToolExecutor } from "../src/executor.js";
import { runWithCardConfirmation } from "../src/n8n-card-confirmation.js";
import type { N8nTriggerOptions, N8nTriggerProvider } from "../src/tools/n8n-tools.js";

const ROW: N8nWorkflowRecord = {
  id: "wf-1",
  userId: "user-1",
  name: "Daily report",
  webhookPath: "daily-report",
  isActive: true,
  createdAt: new Date(),
  tenantId: "org-1",
  instanceKey: "instance-a",
  libraryVersionId: "v1",
};

const PARAMS = { workflowId: "wf-1", payload: { day: "monday" } };

/** As the card's Confirm runs it: the one way the tool sends. */
const onCard = <T>(approvalId: string, work: () => Promise<T>) => runWithCardConfirmation({ approvalId, userId: "user-1" }, work);

function setup(provider: N8nTriggerProvider = new MockN8nProvider()) {
  const repo = new InMemoryN8nRepository();
  repo.workflows = [{ ...ROW }];
  const approvals = new VolatileN8nApprovals();
  const tool = new N8nTriggerWorkflowTool(provider, repo, mockKeyDeriver, undefined, undefined, undefined, {
    approvals,
    journal: approvals.journal,
  });
  const approve = (params: Record<string, unknown> = PARAMS, userId = "user-1") =>
    approvals.approve(userId, params, repo.workflows.find((w) => w.id === params.workflowId) ?? null);
  const run = (approvalId: string | undefined, params: Record<string, unknown> = PARAMS) => {
    const call = () => tool.execute(params, { userId: "user-1", traceId: "t", ...(approvalId ? { approvalId } : {}) } as ToolContext);
    return approvalId ? onCard(approvalId, call) : call();
  };
  const sent = () => (provider as MockN8nProvider).triggered.length;
  const journalRow = (approvalId: string) => approvals.journal.findByIdempotentKey("user-1", "n8n.trigger", `n8n.trigger:${approvalId}`);
  return { tool, repo, approvals, approve, run, sent, journalRow, provider };
}

const change = (repo: InMemoryN8nRepository, over: Partial<N8nWorkflowRecord>) => {
  repo.workflows = [{ ...repo.workflows[0]!, ...over }];
};

const classified = (over: Record<string, unknown>) => Object.assign(new Error(String(over.message ?? "failed")), { classified: over });
const AMBIGUOUS = classified({ code: "TOOL_TIMEOUT", retryable: false, sideEffectPossible: true, message: "n8n request timed out" });
const NOT_SENT = classified({ code: "NETWORK_ERROR", retryable: true, sideEffectPossible: false, message: "n8n could not be reached" });

describe("A3 — one approval, one run", () => {
  it("consumes a valid approval and claims the journal row", async () => {
    const t = setup();
    const id = t.approve();
    const result = await t.run(id);

    expect(result.success).toBe(true);
    expect(t.sent()).toBe(1);
    expect(t.approvals.status(id)).toBe("consumed");
    // Accepted by the webhook is not "the workflow succeeded".
    expect((await t.journalRow(id))?.status).toBe("UNKNOWN");
    expect((await t.journalRow(id))?.approvalId).toBe(id);
  });

  it("refuses the same approval a second time", async () => {
    const t = setup();
    const id = t.approve();
    await t.run(id);
    const again = await t.run(id);

    expect(again.success).toBe(false);
    expect(again.error).toMatch(/already consumed/);
    expect(t.sent()).toBe(1);
    expect((await t.journalRow(id))?.status).toBe("UNKNOWN");
  });

  it("lets only one of two concurrent attempts run", async () => {
    const t = setup();
    const id = t.approve();
    const results = await Promise.all([t.run(id), t.run(id)]);

    expect(results.filter((r) => r.success)).toHaveLength(1);
    expect(t.sent()).toBe(1);
    expect((await t.journalRow(id))?.status).toBe("UNKNOWN");
  });

  it("sends nothing without an approval id", async () => {
    const t = setup();
    expect((await t.run(undefined)).success).toBe(false);
    expect(t.sent()).toBe(0);
    expect(t.repo.executions).toHaveLength(0);
  });

  it("sends nothing when no approval store is wired", async () => {
    const provider = new MockN8nProvider();
    const repo = new InMemoryN8nRepository();
    repo.workflows = [{ ...ROW }];
    const tool = new N8nTriggerWorkflowTool(provider, repo, mockKeyDeriver);
    const result = await tool.execute(PARAMS, { userId: "user-1", approvalId: "anything" } as ToolContext);

    expect(result.success).toBe(false);
    expect(provider.triggered).toHaveLength(0);
  });

  it("sends nothing when the approval cannot be read", async () => {
    const t = setup();
    const id = t.approve();
    t.approvals.findByIdForUser = async () => {
      throw new Error("down");
    };
    expect((await t.run(id)).success).toBe(false);
    expect(t.sent()).toBe(0);
    expect(t.approvals.status(id)).toBe("approved");
  });

  it("refuses an approval that records no destination", async () => {
    const t = setup();
    const id = t.approvals.approve("user-1", PARAMS, null);
    const result = await t.run(id);

    expect(result.success).toBe(false);
    expect(t.sent()).toBe(0);
    expect(t.approvals.status(id)).toBe("consumed");
  });

  it("refuses another account's approval", async () => {
    const t = setup();
    const id = t.approve(PARAMS, "user-2");
    expect((await t.run(id)).success).toBe(false);
    expect(t.sent()).toBe(0);
    expect(t.approvals.status(id)).toBe("approved");
  });
});

describe("A3 — the approval is bound to what was approved", () => {
  it.each([
    ["webhook destination", { webhookPath: "somewhere-else" }],
    ["workflow version", { libraryVersionId: "v2" }],
    ["instance identity", { instanceKey: "instance-b" }],
    ["organization", { tenantId: "org-2" }],
  ])("refuses a changed %s, retires the approval and accepts a fresh one", async (_label, over) => {
    const t = setup();
    const id = t.approve();
    change(t.repo, over);
    const refused = await t.run(id);

    expect(refused.success).toBe(false);
    expect(refused.error).toMatch(/changed after this run was approved/);
    expect(t.sent()).toBe(0);
    expect(t.repo.executions).toHaveLength(0);
    // Retired, so the next request creates a new approval instead of reusing this one.
    expect(t.approvals.status(id)).toBe("consumed");
    expect((await t.journalRow(id))?.status).toBe("FAILED");

    expect((await t.run(t.approve())).success).toBe(true);
    expect(t.sent()).toBe(1);
  });

  it("does not treat a renamed workflow as another destination", async () => {
    const t = setup();
    const id = t.approve();
    change(t.repo, { name: "Daily report (renamed)" });
    expect((await t.run(id)).success).toBe(true);
  });

  it("refuses a changed payload and leaves the approval unspent", async () => {
    const t = setup();
    const id = t.approve();
    const result = await t.run(id, { workflowId: "wf-1", payload: { day: "tuesday" } });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/params hash mismatch/);
    expect(t.sent()).toBe(0);
    expect(t.repo.executions).toHaveLength(0);
    expect(t.approvals.status(id)).toBe("approved");
  });

  it("checks the destination again immediately before dispatch", async () => {
    const inner = new MockN8nProvider();
    let repoRef: InMemoryN8nRepository;
    const provider: N8nTriggerProvider = {
      triggerWorkflow: (path, payload, correlation, options?: N8nTriggerOptions) => {
        // The row moves after the approval was consumed and before the send.
        change(repoRef, { webhookPath: "moved" });
        return inner.triggerWorkflow(path, payload, correlation, options);
      },
    };
    const t = setup(provider);
    repoRef = t.repo;
    const id = t.approve();
    const result = await t.run(id);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/changed after this run was approved/);
    expect(inner.triggered).toHaveLength(0);
    expect(t.repo.executions[0]?.status).toBe("FAILED");
    expect(t.repo.executions[0]?.transmittedAt).toBeNull();
    expect((await t.journalRow(id))?.status).toBe("FAILED");
  });
});

describe("A3 — retry and uncertainty are unchanged", () => {
  it("a definitely-not-sent run is retried with a fresh approval, never with the spent one", async () => {
    const provider = new MockN8nProvider({ throwBeforeSend: NOT_SENT });
    const t = setup(provider);
    const first = t.approve();
    expect((await t.run(first)).success).toBe(false);
    expect(t.repo.executions[0]?.status).toBe("FAILED");
    expect(t.repo.executions[0]?.transmittedAt).toBeNull();
    expect((await t.journalRow(first))?.status).toBe("FAILED");

    const working = new MockN8nProvider();
    const retry = new N8nTriggerWorkflowTool(working, t.repo, mockKeyDeriver, undefined, undefined, undefined, {
      approvals: t.approvals,
      journal: t.approvals.journal,
    });
    const context = (approvalId: string) => ({ userId: "user-1", approvalId }) as ToolContext;
    const retried = (id: string) => onCard(id, () => retry.execute(PARAMS, context(id)));
    expect((await retried(first)).success).toBe(false);
    expect(working.triggered).toHaveLength(0);
    expect((await retried(t.approve())).success).toBe(true);
    expect(working.triggered).toHaveLength(1);
  });

  it("an unknown outcome stays unknown and a fresh approval does not send it again", async () => {
    const provider = new MockN8nProvider({ throwOnTrigger: AMBIGUOUS });
    const t = setup(provider);
    const first = t.approve();
    const result = await t.run(first);

    expect(result.success).toBe(false);
    expect(result.metadata?.outcome).toBe("unknown");
    expect((await t.journalRow(first))?.status).toBe("UNKNOWN");
    expect(t.repo.executions[0]?.status).toBe("TRIGGERED");

    const second = t.approve();
    const replay = await t.run(second);
    expect(t.repo.executions).toHaveLength(1);
    expect(replay.success).toBe(true);
    expect((replay.data as { idempotent: boolean }).idempotent).toBe(true);
    expect((await t.journalRow(second))?.status).toBe("UNKNOWN");
  });

  it("a refusal before consumption leaves the approval unspent", async () => {
    const t = setup();
    const tool = new N8nTriggerWorkflowTool(t.provider, t.repo, mockKeyDeriver, undefined, { canExecute: async () => false }, undefined, {
      approvals: t.approvals,
      journal: t.approvals.journal,
    });
    const id = t.approve();
    expect((await tool.execute(PARAMS, { userId: "user-1", approvalId: id } as ToolContext)).success).toBe(false);
    expect(t.approvals.status(id)).toBe("approved");
  });
});

describe("A3 — through the real ToolExecutor", () => {
  it("runs once per approval and asks again afterwards", async () => {
    const t = setup();
    const approvalIds: string[] = [];
    const manager = {
      findApprovalsForTool: async () =>
        [...approvalIds].reverse().map((id) => ({
          id,
          status: t.approvals.status(id)!,
          toolId: "n8n.trigger",
          userId: "user-1",
          paramsHash: computeParamsHash(PARAMS),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        })),
      findExistingForTool: async () => null,
      requestApproval: async () => {
        const id = t.approve();
        approvalIds.push(id);
        t.approvals.setStatus(id, "pending");
        return { id };
      },
    };
    const executor = new ToolExecutor(
      { get: () => t.tool },
      { hasPermission: () => true } as never,
      manager as never,
      { log: async () => undefined } as never
    );
    const execute = () => executor.execute({ toolId: "n8n.trigger", params: PARAMS, userId: "user-1", role: "member", traceId: "t" } as never);

    expect((await execute()).status).toBe("approval_pending");
    t.approvals.setStatus(approvalIds[0]!, "approved");
    expect((await onCard(approvalIds[0]!, execute)).status).toBe("completed");

    const after = await execute();
    expect(after.status).toBe("approval_pending");
    expect(after.approvalId).not.toBe(approvalIds[0]);
    expect(t.sent()).toBe(1);
  });
});

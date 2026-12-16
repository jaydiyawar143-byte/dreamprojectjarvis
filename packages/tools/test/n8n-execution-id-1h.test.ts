// ---------------------------------------------------------------------------
// n8n remediation, Phase A — execution-id propagation, as production composes it.
//
// WHAT IS PINNED. A run that n8n.trigger starts is stored with the id of the
// executor call that started it (`toolExecutionId`), the caller's user and the
// trace, so a signed callback — or a task's recovery — can find the run. The
// executor is byte-pinned, so that id reaches the tool through a pair of
// adapters (`withToolExecutionId` around the executor, `exposeToolExecutionId`
// around its registry); the container builds exactly that, once.
//
// WHAT IS NOT CLAIMED. A ToolExecutor built WITHOUT the adapters hands its tools
// no execution id. That is not a production path (the container has the only
// construction, and a source test below pins it); the test named
// "KNOWN LIMITATION" records what such a caller would get, so the behaviour is
// written down and not discovered.
//
// The approval gate is not what is under test, so the trigger tool is presented
// as an ordinary own-store tool; its `execute` is the real one.
// ---------------------------------------------------------------------------

import { describe, expect, it, vi } from "vitest";
import type { AuditLogger, IApprovalManager, IPermissionChecker } from "@jarvis/core";
import { ToolRegistry } from "../src/registry.js";
import { ToolExecutor } from "../src/executor.js";
import { exposeToolExecutionId, withToolExecutionId } from "../src/execution-context.js";
import { InMemoryN8nRepository, MockN8nProvider, mockKeyDeriver } from "../src/tools/n8n-mock.js";
import { preApprovedN8nTool } from "./helpers/preapproved-n8n.js";

const allowAll: IPermissionChecker = { hasPermission: () => true };
const noApprovals = {} as IApprovalManager;

function world() {
  const repo = new InMemoryN8nRepository();
  repo.workflows = [
    { id: "wf-1", userId: "user-1", name: "Daily report", webhookPath: "daily-report", isActive: true, createdAt: new Date() },
    { id: "wf-2", userId: "user-2", name: "Theirs", webhookPath: "theirs", isActive: true, createdAt: new Date() },
  ];
  const provider = new MockN8nProvider();
  const tool = preApprovedN8nTool(provider, repo, mockKeyDeriver);
  // Presented as an ordinary tool so the executor reaches `execute`; see the header.
  Object.defineProperty(tool, "requiresApproval", { value: false });
  Object.defineProperty(tool, "risk", { value: "LOW_IMPACT" });
  const registry = new ToolRegistry();
  registry.register(tool);
  const audit: AuditLogger & { rows: Array<Record<string, any>> } = {
    rows: [],
    log: vi.fn(async (entry: never) => void audit.rows.push(entry as never)) as never,
  } as never;
  return { repo, provider, registry, audit };
}

/** The container's composition: the real executor, inside both adapters. */
function productionExecutor(w: ReturnType<typeof world>) {
  return withToolExecutionId(new ToolExecutor(exposeToolExecutionId(w.registry), allowAll, noApprovals, w.audit));
}

const request = (over: Record<string, unknown> = {}) => ({
  toolId: "n8n.trigger",
  params: { workflowId: "wf-1", payload: { n: 1 } },
  userId: "user-1",
  role: "member" as const,
  traceId: "trace-prod-1",
  ...over,
});

describe("production composition: executor + both adapters", () => {
  it("a caller-supplied execution id (a task's run) is what the row stores", async () => {
    const w = world();
    const result = await productionExecutor(w).execute(request({ executionId: "task-run-123" }));

    expect(result.status).toBe("completed");
    expect(result.executionId).toBe("task-run-123");
    expect(w.repo.executions).toHaveLength(1);
    expect(w.repo.executions[0]).toMatchObject({ userId: "user-1", traceId: "trace-prod-1", toolExecutionId: "task-run-123", workflowId: "wf-1" });
  });

  it("with no id supplied, the id the executor audits under is the id the row stores", async () => {
    const w = world();
    const result = await productionExecutor(w).execute(request());

    const stored = w.repo.executions[0]!.toolExecutionId;
    expect(stored).toBeTruthy();
    expect(stored).toBe(result.executionId);
    const executeRow = w.audit.rows.find((r) => r.action === "tool.execute")!;
    expect(executeRow.metadata.executionId).toBe(stored);
  });

  it("the live trigger is addressed by the RUN's id and trace, and the callback can find the tool execution from the run", async () => {
    const w = world();
    await productionExecutor(w).execute(request({ executionId: "task-run-9" }));

    const run = w.repo.executions[0]!;
    // What n8n is given (and echoes back in its callback) is the run's own id…
    expect(w.provider.triggered[0]!.correlation).toEqual({ executionId: run.id, traceId: "trace-prod-1" });
    // …and the run says which executor call started it.
    expect(run.toolExecutionId).toBe("task-run-9");
    expect((await w.repo.findRunByToolExecution("user-1", "task-run-9"))?.status).toBeDefined();
  });

  it("several calls get several ids, each stored with its own run", async () => {
    const w = world();
    const executor = productionExecutor(w);
    const a = await executor.execute(request({ params: { workflowId: "wf-1", payload: { n: 1 } } }));
    const b = await executor.execute(request({ params: { workflowId: "wf-1", payload: { n: 2 } } }));

    expect(a.executionId).not.toBe(b.executionId);
    expect(w.repo.executions.map((e) => e.toolExecutionId).sort()).toEqual([a.executionId, b.executionId].sort());
    expect(new Set(w.repo.executions.map((e) => e.id)).size).toBe(2);
  });

  it("two actions that share ONE supplied id (an orchestrator batch) keep it, and each run keeps its own run id", async () => {
    const w = world();
    const executor = productionExecutor(w);
    await executor.execute(request({ executionId: "batch-1", stepIndex: 0, params: { workflowId: "wf-1", payload: { n: 1 } } }));
    await executor.execute(request({ executionId: "batch-1", stepIndex: 1, params: { workflowId: "wf-1", payload: { n: 2 } } }));

    expect(w.repo.executions.map((e) => e.toolExecutionId)).toEqual(["batch-1", "batch-1"]);
    expect(new Set(w.repo.executions.map((e) => e.id)).size).toBe(2); // two runs, told apart by run id
    // The audit rows share the batch id and are told apart by what each one ran.
    const rows = w.audit.rows.filter((r) => r.action === "tool.execute");
    expect(rows.map((r) => r.metadata.executionId)).toEqual(["batch-1", "batch-1"]);
    expect(rows.map((r) => r.parameters.payload.n)).toEqual([1, 2]);
  });

  it("the row belongs to the AUTHENTICATED caller; another account's workflow is not triggered and writes no row", async () => {
    const w = world();
    const result = await productionExecutor(w).execute(request({ params: { workflowId: "wf-2", payload: {} } }));

    expect(result.result?.success).toBe(false);
    expect(w.repo.executions).toHaveLength(0);
    expect(w.provider.triggered).toHaveLength(0);
  });

  it("a model cannot name the execution id: it is not a parameter of the tool", () => {
    const names = world().registry.get("n8n.trigger")!.parameters.map((p) => p.name);
    expect(names).not.toContain("executionId");
    expect(names).not.toContain("toolExecutionId");
    expect(names).not.toContain("userId");
  });

  it("concurrent calls never swap ids", async () => {
    const w = world();
    const executor = productionExecutor(w);
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((n) => executor.execute(request({ executionId: `run-${n}`, params: { workflowId: "wf-1", payload: { n } } })))
    );
    for (const n of [1, 2, 3, 4, 5]) {
      const row = w.repo.executions.find((e) => e.toolExecutionId === `run-${n}`)!;
      expect(row).toBeDefined();
      expect(results[n - 1]!.executionId).toBe(`run-${n}`);
      expect(w.provider.triggered.find((t) => t.correlation.executionId === row.id)!.payload).toEqual({ n });
    }
  });
});

describe("a caller that bypasses the adapters", () => {
  it("KNOWN LIMITATION: a bare ToolExecutor gives the tool no execution id, so the run stores none and cannot be found by it", async () => {
    const w = world();
    const bare = new ToolExecutor(w.registry, allowAll, noApprovals, w.audit);
    const result = await bare.execute(request({ executionId: "task-run-bare" }));

    // The call itself still works and is fully audited…
    expect(result.status).toBe("completed");
    expect(w.audit.rows.some((r) => r.action === "tool.execute")).toBe(true);
    // …but the run cannot be correlated to the executor call, which is what the adapters are for.
    expect(w.repo.executions[0]!.toolExecutionId).toBeNull();
    expect(await w.repo.findRunByToolExecution("user-1", "task-run-bare")).toBeNull();
  });

  it("it never attributes the run to someone else's call: no id is stored, not a wrong one", async () => {
    const w = world();
    const bare = new ToolExecutor(w.registry, allowAll, noApprovals, w.audit);
    await bare.execute(request({ executionId: "a" }));
    await bare.execute(request({ executionId: "b", params: { workflowId: "wf-1", payload: { n: 2 } } }));
    expect(w.repo.executions.map((e) => e.toolExecutionId)).toEqual([null, null]);
  });

  it("the adapters change nothing when the tool already has an id: the first one wins", async () => {
    const w = world();
    const seen: Array<string | undefined> = [];
    const probe = w.registry.get("n8n.trigger")!;
    const original = probe.execute.bind(probe);
    probe.execute = async (params, context) => {
      seen.push(context.executionId);
      return original(params, context);
    };
    await productionExecutor(w).execute(request({ executionId: "supplied" }));
    expect(seen).toEqual(["supplied"]);
  });
});

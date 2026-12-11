// ---------------------------------------------------------------------------
// n8n remediation, Phase A — execution ids through the ORCHESTRATOR.
//
// The orchestrator names one execution id per action BATCH (one `executeTools`
// call) and gives it to every action in it, with the action's position as its
// step. For n8n that means two workflow triggers in one model turn store the
// SAME `toolExecutionId` on two different runs. This test pins what that does
// and does not mean:
//
//   - each run keeps its own run id, which is what n8n is given and what a
//     signed callback names, so a callback settles exactly one run;
//   - the shared id belongs to no task: a task's run is started by the task
//     engine with an id of its own, one action at a time, so settlement by
//     execution id cannot reach a task from a chat batch;
//   - the user and the trace on every run are the caller's.
//
// Per-action ids were considered and not made: the production path is safe, the
// executor is byte-pinned, and `ToolExecutionRequest.executionId` is also what
// the tool.execute audit row is keyed on. Changing it would change audit
// semantics for every tool to fix a case that cannot misattribute a task.
// ---------------------------------------------------------------------------

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditLogger, IApprovalManager, IPermissionChecker } from "@jarvis/core";
import {
  InMemoryN8nRepository,
  MockN8nProvider,
  ToolExecutor,
  ToolRegistry,
  exposeToolExecutionId,
  mockKeyDeriver,
  withToolExecutionId,
} from "@jarvis/tools";
import { Orchestrator } from "../src/orchestrator.js";
import { AgentRegistry } from "../src/registry.js";
import { AGENT_IDS } from "../src/agent-policy.js";
import { AutomationAgent } from "../src/agents/automation-agent.js";
import { FakePermissionChecker, RecordingAuditLogger, ScriptedAIProvider, sessionFor } from "./helpers/sprint6-harness.js";
import { preApprovedN8nTool } from "./helpers/preapproved-n8n.js";

const allowAll: IPermissionChecker = { hasPermission: () => true };

describe("an orchestrator batch of two workflow triggers", () => {
  let provider: ScriptedAIProvider;
  let repo: InMemoryN8nRepository;
  let n8n: MockN8nProvider;
  let executorAudit: Array<Record<string, any>>;
  let orchestratorAudit: RecordingAuditLogger;
  let orchestrator: Orchestrator;

  beforeEach(() => {
    provider = new ScriptedAIProvider();
    repo = new InMemoryN8nRepository();
    repo.workflows = [
      { id: "wf-1", userId: "user-1", name: "Daily report", webhookPath: "daily-report", isActive: true, createdAt: new Date() },
      { id: "wf-2", userId: "user-1", name: "Weekly digest", webhookPath: "weekly-digest", isActive: true, createdAt: new Date() },
    ];
    n8n = new MockN8nProvider();

    const tool = preApprovedN8nTool(n8n, repo, mockKeyDeriver);
    // The approval gate is not what is under test; `execute` is the real one.
    Object.defineProperty(tool, "requiresApproval", { value: false });
    Object.defineProperty(tool, "risk", { value: "LOW_IMPACT" });
    const tools = new ToolRegistry();
    tools.register(tool);

    executorAudit = [];
    const auditLogger: AuditLogger = { log: vi.fn(async (entry: never) => void executorAudit.push(entry as never)) } as never;
    // Exactly the container's composition.
    const executor = withToolExecutionId(new ToolExecutor(exposeToolExecutionId(tools), allowAll, {} as IApprovalManager, auditLogger));

    const registry = new AgentRegistry({ requirePolicy: true });
    registry.register(new AutomationAgent({ provider }));
    orchestratorAudit = new RecordingAuditLogger();
    orchestrator = new Orchestrator(registry, executor, orchestratorAudit, {
      toolRegistry: tools,
      permissionChecker: new FakePermissionChecker(),
      toolApprovalService: { checkPreExecution: async () => ({ allowed: true, requiresApproval: false }) } as never,
    });
  });

  function scriptBatch() {
    provider.push({
      message: {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "c1", name: "n8n.trigger", arguments: { workflowId: "wf-1", payload: { which: "report" } } },
          { id: "c2", name: "n8n.trigger", arguments: { workflowId: "wf-2", payload: { which: "digest" } } },
        ],
      },
      finishReason: "tool_calls",
      model: "scripted-model",
    });
    provider.pushText("Both workflows were started.");
  }

  const send = (userId = "user-1") =>
    orchestrator.process(
      { message: "Trigger the daily report and the weekly digest workflows on n8n", conversationId: "c-n8n", stream: false, agentId: AGENT_IDS.automation },
      sessionFor(userId)
    );

  it("starts both, each stored with the caller's user, the trace and ONE shared batch id", async () => {
    scriptBatch();
    const res = await send();

    expect(res.success).toBe(true);
    expect(repo.executions).toHaveLength(2);
    for (const run of repo.executions) {
      expect(run).toMatchObject({ userId: "user-1", traceId: "trace-user-1" });
    }
    const ids = repo.executions.map((r) => r.toolExecutionId);
    expect(ids[0]).toBeTruthy();
    expect(ids[0]).toBe(ids[1]); // the documented batch semantics
    // …and that id is the one the tool.execute audit rows carry.
    const auditIds = executorAudit.filter((r) => r.action === "tool.execute").map((r) => r.metadata.executionId);
    expect(auditIds).toEqual([ids[0], ids[0]]);
  });

  it("n8n is told each RUN's own id and the trace — never the shared batch id", async () => {
    scriptBatch();
    await send();

    const runIds = repo.executions.map((r) => r.id);
    expect(new Set(runIds).size).toBe(2);
    expect(n8n.triggered.map((t) => t.correlation.executionId).sort()).toEqual([...runIds].sort());
    expect(n8n.triggered.every((t) => t.correlation.traceId === "trace-user-1")).toBe(true);
    expect(n8n.triggered.map((t) => t.correlation.executionId)).not.toContain(repo.executions[0]!.toolExecutionId);
  });

  it("a callback names one run, and settles only that one", async () => {
    scriptBatch();
    await send();

    const [first, second] = repo.executions;
    const settled = await repo.applyCallback({
      eventId: "evt-1",
      executionId: first!.id,
      status: "success",
      remoteExecutionId: null,
      summary: "done",
    } as never);

    expect(settled).toMatchObject({ applied: true });
    expect(repo.executions.find((r) => r.id === first!.id)!.status).toBe("SUCCEEDED");
    expect(repo.executions.find((r) => r.id === second!.id)!.status).not.toBe("SUCCEEDED");
  });

  it("another account's batch is stored under that account", async () => {
    scriptBatch();
    repo.workflows = repo.workflows.map((w) => ({ ...w, userId: "user-2" }));
    await send("user-2");
    expect(repo.executions.every((r) => r.userId === "user-2")).toBe(true);
  });
});

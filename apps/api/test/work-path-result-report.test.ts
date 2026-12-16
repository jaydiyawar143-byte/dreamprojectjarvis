// ---------------------------------------------------------------------------
// The chat work path reports what a read-only tool RETURNED.
//
// "check my system status" is an imperative, so the chat route hands it to the
// work path (TaskConversationService), not the orchestrator. That path used to
// answer every success with "Done — I ran system.status for ...": the tool ran,
// and the person never saw a number. It now shows a confirmed READ_ONLY result,
// sanitized, and keeps the execution id for audit correlation. A failure never
// shows data, and a pending or uncertain outcome is never called done.
//
// Real ToolExecutor, real registry, real SystemStatusTool and the real task
// services. The doubles are the model's plan, the telemetry port and, for the
// timed-out write, the executor's return.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from "vitest";
import { BaseTool, SystemStatusTool, ToolExecutor, ToolRegistry, type SystemPort } from "@jarvis/tools";
import type {
  AICompletionRequest,
  AICompletionResponse,
  AuditLogger,
  IAIProvider,
  IApprovalManager,
  IToolExecutor,
  RiskLevel,
  TaskStatus,
  ToolExecutionResult,
  ToolResult,
} from "@jarvis/core";
import { maskIdentifiersInText } from "@jarvis/core";
import type { TaskRecord } from "@jarvis/db";
import { TaskService } from "../src/services/tasks/task-service.js";
import { TaskPlannerService } from "../src/services/tasks/task-planner-service.js";
import { TaskExecutionService } from "../src/services/tasks/task-execution-service.js";
import { TaskConversationService } from "../src/services/tasks/task-conversation-service.js";
import { countTaskRows } from "./helpers/count-task-rows.js";

const ALICE = "user-alice";

const READING = {
  cpu: { usagePercent: 12.5, cores: 8 },
  memory: { usedPercent: 41.2 },
  disk: { usedPercent: 63 },
};

function systemPort(data: typeof READING | null = READING): SystemPort {
  return {
    snapshot: () =>
      data
        ? { data: data as never, source: "host", observedAt: "2026-11-23T09:41:45.000Z" }
        : { data: null, source: "host", reason: "telemetry not exposed" },
  };
}

/** A READ_ONLY tool whose data carries things that must never be shown. */
class LeakyReadTool extends BaseTool {
  constructor() {
    super("data.leaky", "Leaky read", "A read that returns secrets.", "system", [], false, ["read"], "READ_ONLY");
  }
  async execute(): Promise<ToolResult> {
    return this.success(
      { note: "token: abc123SECRETVALUE", key: "sk-abcdefghijklmnopqrstuvwxyz0123", value: 7 },
      { internalTrace: "do-not-show-this-metadata" }
    );
  }
}

/** A READ_ONLY tool shaped like a market read: long decimals and a large count. */
class NumericReadTool extends BaseTool {
  constructor() {
    super("data.numeric", "Numeric read", "A read that returns computed numbers.", "system", [], false, ["read"], "READ_ONLY");
  }
  async execute(): Promise<ToolResult> {
    return this.success({ changePct: -0.8234567890123456, volume: 123456789012, account: "act_2478566669291624" });
  }
}

class FailingReadTool extends BaseTool {
  constructor() {
    super("data.broken", "Broken read", "A read that fails.", "system", [], false, ["read"], "READ_ONLY");
  }
  async execute(): Promise<ToolResult> {
    return { success: false, error: "upstream said no", data: { cpu: 99 } };
  }
}

class WriteTool extends BaseTool {
  constructor() {
    super("data.write", "A write", "Writes somewhere.", "system", [], false, ["read"], "LOW_IMPACT");
  }
  async execute(): Promise<ToolResult> {
    return this.success({ wrote: "row-1" });
  }
}

function makeStore() {
  const rows = new Map<string, TaskRecord>();
  let seq = 0;
  return {
    rows,
    async create(userId: string, input: { title: string; description?: string | null; createdBy?: string | null }) {
      const now = new Date();
      const row = {
        id: `task-${++seq}`, userId, title: input.title, description: input.description ?? null, dueAt: null,
        priority: "NORMAL", status: "PENDING", startedAt: null, completedAt: null, error: null, remindedAt: null,
        scheduledAt: null, claimedAt: null, executionId: null, createdBy: input.createdBy ?? null, createdAt: now, updatedAt: now,
      } as unknown as TaskRecord;
      rows.set(row.id, row);
      return row;
    },
    async list(userId: string) { return [...rows.values()].filter((r) => r.userId === userId); },
    async listByStatus(userId: string, status: TaskStatus) { return [...rows.values()].filter((r) => r.userId === userId && r.status === status); },
    async countByStatus(userId: string, options: { createdBy?: string } = {}) { return countTaskRows(rows.values(), userId, options); },
    async findOwned(userId: string, taskId: string) {
      const row = rows.get(taskId);
      return row && row.userId === userId ? row : null;
    },
    async transitionOwned(userId: string, taskId: string, expectedFrom: TaskStatus, to: TaskStatus, options: { error?: string | null; executionId?: string } = {}) {
      const row = rows.get(taskId);
      if (!row || row.userId !== userId) return { ok: false as const, reason: "not_found" as const, current: null };
      if (row.status !== expectedFrom) return { ok: false as const, reason: "state_changed" as const, current: row.status };
      row.status = to;
      if (options.executionId !== undefined) row.executionId = options.executionId;
      if (to === "RUNNING") row.startedAt = new Date();
      if (to === "COMPLETED") { row.completedAt = new Date(); row.error = null; }
      if (to === "FAILED") row.error = options.error ?? null;
      return { ok: true as const, task: row };
    },
  };
}

function planning(toolId: string): IAIProvider {
  const content = JSON.stringify({ executable: true, toolId, params: {}, reason: "One read answers it." });
  return {
    id: "openai", name: "OpenAI", defaultModel: "gpt-4o",
    async complete(_request: AICompletionRequest): Promise<AICompletionResponse> {
      return { message: { role: "assistant", content }, finishReason: "stop", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: "gpt-4o" };
    },
    async listModels() { return ["gpt-4o"]; },
    async isAvailable() { return true; },
  };
}

function harness(toolId: string, options: { system?: SystemPort; executor?: (real: IToolExecutor) => IToolExecutor; toolRisk?: boolean } = {}) {
  const store = makeStore();
  const tasks = new TaskService({ tasks: store });
  const registry = new ToolRegistry();
  for (const tool of [new SystemStatusTool(options.system ?? systemPort()), new LeakyReadTool(), new NumericReadTool(), new FailingReadTool(), new WriteTool()]) {
    registry.register(tool);
  }
  const allowedToolIds = new Set(["system.status", "data.leaky", "data.numeric", "data.broken", "data.write"]);
  const real = new ToolExecutor(
    registry,
    { hasPermission: () => true },
    { requestApproval: vi.fn(), findApprovalsForTool: vi.fn().mockResolvedValue([]) } as unknown as IApprovalManager,
    { log: vi.fn() } as unknown as AuditLogger
  );
  const executor = options.executor ? options.executor(real) : real;
  const planner = new TaskPlannerService({ provider: planning(toolId), registry, allowedToolIds });
  const execution = new TaskExecutionService({ tasks, executor, allowedToolIds });
  const conversation = new TaskConversationService({
    tasks,
    planner,
    execution,
    // As the container wires it: the registry's own declared risk.
    ...(options.toolRisk === false ? {} : { toolRisk: (id: string): RiskLevel | undefined => registry.get(id)?.risk }),
  });
  return { store, conversation };
}

async function run(h: ReturnType<typeof harness>, goal: string) {
  const result = await h.conversation.handle({ userId: ALICE, role: "owner", goal, planOnly: false });
  if (!result) throw new Error("expected the work path to take this turn");
  return result;
}

describe("work path — a confirmed read-only result is shown", () => {
  it("shows what system.status returned, with the execution id for audit correlation", async () => {
    const h = harness("system.status");
    const result = await run(h, "Check my system status");

    expect(result.message).toMatch(/^Done — I ran system\.status/);
    expect(result.message).toContain("12.5");
    expect(result.message).toContain("usedPercent");
    expect(result.result).toEqual({ toolId: "system.status", data: { system: READING } });

    const task = h.store.rows.get(result.taskId)!;
    expect(task.status).toBe("COMPLETED");
    expect(result.execution).toEqual({ toolId: "system.status", status: "completed", executionId: task.executionId });
    expect(typeof task.executionId).toBe("string");
  });

  it("redacts secrets and never shows the tool's metadata", async () => {
    const h = harness("data.leaky");
    const result = await run(h, "Check the leaky source");

    expect(result.message).toContain('"value": 7');
    expect(result.message).not.toContain("abc123SECRETVALUE");
    expect(result.message).not.toContain("sk-abcdefghijklmnopqrstuvwxyz0123");
    expect(result.message).not.toContain("do-not-show-this-metadata");
    expect(JSON.stringify(result.result)).not.toContain("abc123SECRETVALUE");
    expect(JSON.stringify(result.result)).not.toContain("internalTrace");
  });

  // Masking used to run over the serialized JSON, so a float with 12+ decimal
  // digits became invalid JSON and the turn answered 500 after the tool had run.
  it("shows a result with long decimals and a 12-digit number, still masking identifiers", async () => {
    const h = harness("data.numeric");
    const result = await run(h, "Check the numeric source");

    expect(result.message).toMatch(/^Done — I ran data\.numeric/);
    expect(result.result).toEqual({
      toolId: "data.numeric",
      data: { changePct: -0.8234567890123456, volume: "1234••••••9012", account: "act_2478••••••1624" },
    });
    expect(result.message).not.toContain("2478566669291624");
  });

  it("does not take the decimals of a number for an identifier", () => {
    expect(maskIdentifiersInText("change -0.8234567890123456%")).toBe("change -0.8234567890123456%");
    expect(maskIdentifiersInText("phone id 123456789012345.")).toBe("phone id 1234••••••2345.");
  });

  it("shows no data for a tool that is not READ_ONLY, and none when the risk is unknown", async () => {
    const write = await run(harness("data.write"), "Write the row");
    expect(write.message).toMatch(/^Done — I ran data\.write/);
    expect(write.message).not.toContain("row-1");
    expect(write.result).toBeUndefined();

    const unknownRisk = await run(harness("system.status", { toolRisk: false }), "Check my system status");
    expect(unknownRisk.message).not.toContain("12.5");
    expect(unknownRisk.result).toBeUndefined();
  });
});

describe("work path — no success is reported without a confirmed run", () => {
  it("a failed read shows the failure and none of the data it carried", async () => {
    const h = harness("data.broken");
    const result = await run(h, "Check the broken source");

    expect(result.message).not.toMatch(/^Done/);
    expect(result.message).toMatch(/did not complete/);
    expect(result.message).not.toContain("99");
    expect(result.result).toBeUndefined();
    expect(h.store.rows.get(result.taskId)!.status).toBe("FAILED");
  });

  it("telemetry that is not available is a failure, not an empty success", async () => {
    const h = harness("system.status", { system: systemPort(null) });
    const result = await run(h, "Check my system status");

    expect(result.message).not.toMatch(/^Done/);
    expect(result.result).toBeUndefined();
  });

  it("an uncertain outcome (a write that timed out) is never called done or a plain failure", async () => {
    const h = harness("data.write", {
      executor: () => ({
        async execute(request): Promise<ToolExecutionResult> {
          return {
            executionId: request.executionId ?? "exec-x",
            toolId: request.toolId,
            status: "timed_out",
            error: "Execution timed out",
            startedAt: new Date(0),
            durationMs: 30_000,
          };
        },
      }),
    });
    const result = await run(h, "Write the row");

    expect(result.message).not.toMatch(/^Done/);
    expect(result.message).toMatch(/cannot tell whether/i);
    expect(result.message).not.toMatch(/did not complete/);
    expect(result.result).toBeUndefined();
    expect(result.execution).toMatchObject({ toolId: "data.write", status: "timed_out" });
  });

  it("a pending outcome (accepted, not finished) is never called done", async () => {
    const h = harness("data.write", {
      executor: () => ({
        async execute(request): Promise<ToolExecutionResult> {
          // The executor reporting the run is still open (in progress).
          return {
            executionId: request.executionId ?? "exec-y",
            toolId: request.toolId,
            status: "executing",
            startedAt: new Date(0),
            durationMs: 1,
          };
        },
      }),
    });
    const result = await run(h, "Write the row");

    expect(result.message).not.toMatch(/^Done/);
    expect(result.message).toMatch(/not confirmed that it finished/i);
    expect(result.result).toBeUndefined();
  });
});

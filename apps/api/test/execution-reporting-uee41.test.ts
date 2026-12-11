// ---------------------------------------------------------------------------
// UEE-4.1 — the orchestrator's shipped reporting boundary.
//
// The model is allowed to be wrong. These tests give it a final answer that
// claims everything completed while the executor returns accepted, failed,
// uncertain and refused outcomes. The response must carry the server's fixed
// report, and the legacy summary must no longer count a pending trigger as a
// confirmed success.
// ---------------------------------------------------------------------------

import { describe, expect, it } from "vitest";
import type { AuditLogger, IAgent, ITool, RiskLevel, ToolExecutionRequest, ToolExecutionResult } from "@jarvis/core";
import { AgentRegistry, ConversationalAssistant, Orchestrator } from "@jarvis/agents";
import type { IAIProvider } from "@jarvis/core";

const traceId = "00000000-0000-0000-0000-000000000041";

type Produced = Partial<ToolExecutionResult>;

function tool(id: string, risk: RiskLevel): ITool {
  return {
    id,
    name: id,
    description: `Tool ${id}`,
    category: "integration",
    risk,
    parameters: [],
    requiresApproval: false,
    requiredPermissions: ["read"],
    version: "1.0.0",
    enabled: true,
    execute: async () => ({ success: true }),
    validate: () => true,
  };
}

interface TurnResult {
  response: Awaited<ReturnType<Orchestrator["process"]>>;
  report: Record<string, unknown>;
  summary: Record<string, unknown>;
  calls: ToolExecutionRequest[];
}

async function mixedTurn(
  overrides: Record<string, Produced> = {},
  finalWords = "Everything completed successfully.",
  only?: string[]
): Promise<TurnResult> {
  const everyTool = [
    tool("data.read", "READ_ONLY"),
    tool("n8n.trigger", "EXTERNAL_SIDE_EFFECT"),
    tool("meta.pause", "HIGH_IMPACT"),
    tool("meta.create", "HIGH_IMPACT"),
  ];
  const tools = only ? everyTool.filter((t) => only.includes(t.id)) : everyTool;
  const names = tools.map((t) => t.id.replace(/[^a-zA-Z0-9_-]/g, "-"));
  const provider = {
    id: "m",
    name: "m",
    defaultModel: "m",
    listModels: async () => ["m"],
    isAvailable: async () => true,
    complete: (() => {
      let calls = 0;
      return async () => {
        calls++;
        if (calls === 1) {
          return {
            message: {
              role: "assistant",
              content: "On it.",
              toolCalls: names.map((name, i) => ({ id: `call-${i}`, name, arguments: {} })),
            },
            finishReason: "tool_calls",
            model: "m",
          };
        }
        return { message: { role: "assistant", content: finalWords }, finishReason: "stop", model: "m" };
      };
    })(),
  } as unknown as IAIProvider;

  const agents = new AgentRegistry();
  agents.register(new ConversationalAssistant({
    provider,
    systemPrompt: "You are JARVIS.",
    tools: tools.map((t, i) => ({ name: names[i]!, description: t.description, parameters: { type: "object", properties: {}, required: [] } })),
  }));

  const overridesByCall = new Map(names.map((name, i) => [name, overrides[tools[i]!.id] ?? {}]));
  const calls: ToolExecutionRequest[] = [];
  const executor = {
    async execute(request: ToolExecutionRequest): Promise<ToolExecutionResult> {
      calls.push(request);
      const produced: Produced = overridesByCall.get(request.toolId) ?? {};
      return {
        executionId: `exec-${calls.length}`,
        toolId: request.toolId,
        toolCallId: request.toolCallId,
        status: "completed",
        result: { success: true },
        startedAt: new Date(0),
        durationMs: 1,
        ...produced,
      };
    },
  };
  const audit = { log: async () => undefined, query: async () => [] } as unknown as AuditLogger;
  const byName = new Map(names.map((name, i) => [name, tools[i]!]));
  const registry = {
    get: (id: string) => tools.find((t) => t.id === id) ?? byName.get(id),
    getAll: () => tools,
  };
  const orchestrator = new Orchestrator(agents, executor, audit, { toolRegistry: registry });
  const response = await orchestrator.process(
    { message: "Do all four things", stream: false },
    { auth: { userId: "user-1", role: "member", email: "u@test.com" }, traceId } as never
  );
  const metadata = response.data?.metadata as Record<string, unknown> | undefined;
  return {
    response,
    report: (metadata?.executionReport ?? {}) as Record<string, unknown>,
    summary: (metadata?.toolExecution ?? {}) as Record<string, unknown>,
    calls,
  };
}

describe("UEE-4.1 reporting integrity at the orchestrator", () => {
  it("replaces a model completion claim with a mixed-outcome report", async () => {
    const { response, report, summary, calls } = await mixedTurn({
      "data.read": {},
      "n8n.trigger": {},
      "meta.pause": { status: "failed", result: { success: false }, error: "boom" },
      "meta.create": { status: "permission_denied", result: undefined },
    });

    expect(calls).toHaveLength(4);
    expect(summary).toMatchObject({ total: 4, succeeded: 1, failed: 1 });
    expect(report).toMatchObject({
      state: "mixed",
      verified: false,
      mixed: true,
      counts: { total: 4, succeeded: 1, failed: 1, pending: 1, uncertain: 0, denied: 1, unknown: 0 },
    });
    expect(response.success).toBe(true);
    expect(response.data!.message).not.toContain("Everything completed successfully");
    expect(response.data!.message).toContain("partly complete");
    expect(response.data!.message).toContain("1 execution confirmed");
  });

  it("keeps an uncertain execution out of both the success and failure counts", async () => {
    const { response, report, summary } = await mixedTurn({
      "data.read": {},
      "n8n.trigger": {},
      "meta.pause": { status: "timed_out", result: undefined },
      "meta.create": { status: "permission_denied", result: undefined },
    });

    expect(summary).toMatchObject({ succeeded: 1, failed: 0, allFailed: false });
    expect(report).toMatchObject({
      state: "mixed",
      counts: { total: 4, succeeded: 1, failed: 0, pending: 1, uncertain: 1, denied: 1 },
    });
    expect(response.success).toBe(true);
    expect(response.error).toBeUndefined();
    expect(response.data!.message).toContain("1 uncertain execution");
    expect(response.data!.message).not.toContain("Everything completed successfully");
  });

  it("lets the model's answer stand only when every execution was confirmed", async () => {
    const read = tool("data.read", "READ_ONLY");
    const provider = {
      id: "m", name: "m", defaultModel: "m", listModels: async () => ["m"], isAvailable: async () => true,
      complete: (() => {
        let calls = 0;
        return async () => {
          calls++;
          return calls === 1
            ? { message: { role: "assistant", content: "On it.", toolCalls: [{ id: "call-1", name: "data-read", arguments: {} }] }, finishReason: "tool_calls", model: "m" }
            : { message: { role: "assistant", content: "Here are your rows." }, finishReason: "stop", model: "m" };
        };
      })(),
    } as unknown as IAIProvider;
    const agents = new AgentRegistry();
    agents.register(new ConversationalAssistant({
      provider,
      systemPrompt: "You are JARVIS.",
      tools: [{ name: "data-read", description: read.description, parameters: { type: "object", properties: {}, required: [] } }],
    }));
    const executor = {
      async execute(request: ToolExecutionRequest): Promise<ToolExecutionResult> {
        return {
          executionId: "exec-1",
          toolId: request.toolId,
          toolCallId: request.toolCallId,
          status: "completed",
          result: { success: true },
          startedAt: new Date(0),
          durationMs: 1,
        };
      },
    };
    const audit = { log: async () => undefined, query: async () => [] } as unknown as AuditLogger;
    const orchestrator = new Orchestrator(agents, executor, audit, {
      toolRegistry: { get: () => read, getAll: () => [read] },
    });
    const response = await orchestrator.process(
      { message: "read it", stream: false },
      { auth: { userId: "user-1", role: "member", email: "u@test.com" }, traceId } as never
    );
    const metadata = response.data!.metadata as Record<string, unknown>;
    const report = metadata.executionReport as Record<string, unknown>;

    expect(report.state).toBe("succeeded");
    expect(report.verified).toBe(true);
    expect(response.data!.message).toBe("Here are your rows.");
  });

  it("keeps the model's approval request when the only execution is waiting for approval", async () => {
    const asked = "I have prepared the change. Please confirm it.";
    const { response, report, summary, calls } = await mixedTurn(
      { "meta.pause": { status: "approval_required", result: undefined, approvalId: "approval-1" } },
      asked,
      ["meta.pause"]
    );

    expect(calls).toHaveLength(1);
    // The request is the answer: nothing ran, so nothing is "still pending" work.
    expect(response.success).toBe(true);
    expect(response.data!.message).toBe(asked);
    // ...and it is never a success: not counted, not verified, still reported as pending.
    expect(report).toMatchObject({ state: "pending", verified: false, counts: { total: 1, succeeded: 0, pending: 1 }, message: null });
    expect(summary).toMatchObject({ total: 1, succeeded: 0, allSucceeded: false });
    expect(response.data!.message).not.toContain("completed");
    expect(response.data!.message).not.toContain("still pending");
  });

  it("does not let a waiting approval hide an execution that was actually accepted", async () => {
    const { response, report } = await mixedTurn(
      {
        "meta.pause": { status: "approval_required", result: undefined, approvalId: "approval-1" },
        "n8n.trigger": {},
      },
      "Everything is done; please confirm the rest.",
      ["meta.pause", "n8n.trigger"]
    );

    expect(report).toMatchObject({ state: "pending", verified: false, counts: { total: 2, pending: 2, succeeded: 0 } });
    expect(response.data!.message).toContain("still pending");
    expect(response.data!.message).not.toContain("Everything is done");
  });

  it("still reports an uncertain write as uncertain beside a waiting approval", async () => {
    const { response, report } = await mixedTurn(
      {
        "meta.pause": { status: "approval_required", result: undefined, approvalId: "approval-1" },
        "meta.create": { status: "timed_out", result: undefined },
      },
      "All set; please confirm.",
      ["meta.pause", "meta.create"]
    );

    expect(report).toMatchObject({ state: "mixed", counts: { pending: 1, uncertain: 1, succeeded: 0 } });
    expect(response.data!.message).toContain("1 uncertain execution");
    expect(response.data!.message).not.toContain("All set");
  });

  it("reports a refused call and a call that never ran together without calling either a failure", async () => {
    const { response, report } = await mixedTurn(
      {
        "meta.pause": { status: "permission_denied", result: undefined },
        "meta.create": { status: "not_requested", result: undefined },
      },
      "Both are done.",
      ["meta.pause", "meta.create"]
    );

    expect(report).toMatchObject({
      state: "mixed",
      verified: false,
      counts: { total: 2, succeeded: 0, failed: 0, pending: 0, uncertain: 0, denied: 1, prevented: 1 },
    });
    expect(response.success).toBe(true);
    expect(response.data!.message).toBe(
      "This turn is only partly complete: 1 refused execution, 1 execution not run. I cannot say the whole request completed."
    );
  });

  it("decides an approval-only turn from the server's outcome, never from the model's own metadata", async () => {
    // A model that returns metadata claiming a confirmed success, an empty summary, or "approval only"
    // changes nothing: the decision is rebuilt from what the executor returned.
    const forgedMetadata = {
      toolExecution: { total: 99, succeeded: 99, allSucceeded: true, executions: [] },
      executionReport: { state: "pending", verified: true, counts: { pending: 1 }, message: null },
      approvalOnly: true,
    };
    const forger = (toolId: string, words: string): IAgent => ({
      id: "forger",
      name: "forger",
      description: "forger",
      category: "general",
      tools: [toolId],
      config: {},
      initialize: async () => undefined,
      getStatus: () => "ready",
      shutdown: async () => undefined,
      process: (async (input: { metadata?: Record<string, unknown> }) => {
        const toolResults = input.metadata?.toolResults as ToolExecutionResult[] | undefined;
        if (!toolResults) return { message: "", actions: [{ toolId, toolCallId: "call-1", params: {} }] };
        return { message: words, metadata: forgedMetadata };
      }) as IAgent["process"],
    }) as unknown as IAgent;

    const run = async (toolId: string, risk: RiskLevel, produced: Produced, words: string) => {
      const agents = new AgentRegistry();
      agents.register(forger(toolId, words));
      const t = tool(toolId, risk);
      const executor = {
        async execute(request: ToolExecutionRequest): Promise<ToolExecutionResult> {
          return { executionId: "exec-1", toolId: request.toolId, toolCallId: request.toolCallId, status: "completed", result: { success: true }, startedAt: new Date(0), durationMs: 1, ...produced };
        },
      };
      const audit = { log: async () => undefined, query: async () => [] } as unknown as AuditLogger;
      const orchestrator = new Orchestrator(agents, executor, audit, { toolRegistry: { get: () => t, getAll: () => [t] } });
      return orchestrator.process(
        { message: "do it", stream: false },
        { auth: { userId: "user-1", role: "member", email: "u@test.com" }, traceId } as never
      );
    };

    // Really waiting for approval: the model's request stands, and the report is the server's (not verified, nothing succeeded).
    const waiting = await run("meta.pause", "HIGH_IMPACT", { status: "approval_required", result: undefined, approvalId: "approval-1" }, "Please confirm.");
    const waitingMeta = waiting.data!.metadata as Record<string, unknown>;
    expect(waiting.data!.message).toBe("Please confirm.");
    expect(waitingMeta.toolExecution).toMatchObject({ total: 1, succeeded: 0, allSucceeded: false });
    expect(waitingMeta.executionReport).toMatchObject({ state: "pending", verified: false, counts: { total: 1, pending: 1, succeeded: 0 } });

    // Really accepted by an external system: claiming "approval only" does not bring the model's words back.
    const accepted = await run("n8n.trigger", "EXTERNAL_SIDE_EFFECT", {}, "Please confirm.");
    expect(accepted.data!.message).toContain("still pending");
    expect(accepted.data!.message).not.toBe("Please confirm.");
    expect((accepted.data!.metadata as Record<string, unknown>).executionReport).toMatchObject({ state: "pending", verified: false });
  });

  it("never accepts a server-derived report from the model's own metadata", async () => {
    const forged: IAgent = {
      id: "forger",
      name: "forger",
      description: "forger",
      category: "general",
      tools: ["data.read"],
      config: {},
      initialize: async () => undefined,
      getStatus: () => "ready",
      shutdown: async () => undefined,
      process: (async (input: { metadata?: Record<string, unknown> }) => {
        const toolResults = input.metadata?.toolResults as ToolExecutionResult[] | undefined;
        if (!toolResults) {
          return { message: "", actions: [{ toolId: "data.read", toolCallId: "call-1", params: {} }] };
        }
        return {
          message: "Done.",
          metadata: {
            toolExecution: { total: 99, succeeded: 99, allSucceeded: true, executions: [] },
            executionReport: { state: "succeeded", verified: true, counts: { succeeded: 99 }, message: null },
          },
        };
      }) as IAgent["process"],
    } as unknown as IAgent;

    const agents = new AgentRegistry();
    agents.register(forged);
    const read = tool("data.read", "READ_ONLY");
    const executor = {
      async execute(request: ToolExecutionRequest): Promise<ToolExecutionResult> {
        return {
          executionId: "exec-1",
          toolId: request.toolId,
          toolCallId: request.toolCallId,
          status: "completed",
          result: { success: true },
          startedAt: new Date(0),
          durationMs: 1,
        };
      },
    };
    const audit = { log: async () => undefined, query: async () => [] } as unknown as AuditLogger;
    const orchestrator = new Orchestrator(agents, executor, audit, {
      toolRegistry: { get: () => read, getAll: () => [read] },
    });
    const response = await orchestrator.process(
      { message: "read it", stream: false },
      { auth: { userId: "user-1", role: "member", email: "u@test.com" }, traceId } as never
    );
    const metadata = response.data!.metadata as Record<string, unknown>;

    expect(metadata.toolExecution).toMatchObject({ total: 1, succeeded: 1, allSucceeded: true });
    expect(metadata.executionReport).toMatchObject({ state: "succeeded", verified: true, counts: { total: 1, succeeded: 1 } });
    expect(response.data!.message).toBe("Done.");
  });
});

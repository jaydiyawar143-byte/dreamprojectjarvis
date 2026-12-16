// ---------------------------------------------------------------------------
// Bounded rejection recovery.
//
// THE FAILURE (trace 11c1bdc4-…). The write-intent gate refused
// `marketing.campaign.create` and `marketing.content.plan`; the refusal went
// back to the model as an ordinary tool result; the model asked for the same
// two calls again; and the loop ran to the fixed depth of 5 and ended as an
// HTTP 500 with nothing executed.
//
// Every case here scripts a model that DOES ask for the tool again, so the
// orchestrator — not the model's good manners — is what is under test. The
// depth (5) and execution (10) limits are not touched by any of it.
// ---------------------------------------------------------------------------

import { beforeEach, describe, expect, it } from "vitest";
import type { AICompletionResponse } from "@jarvis/core";
import { Orchestrator, REFUSAL_RECOVERY_MESSAGE } from "../src/orchestrator.js";
import { AgentRegistry } from "../src/registry.js";
import { AGENT_IDS } from "../src/agent-policy.js";
import { ConversationalAssistant } from "../src/agents/conversational-assistant.js";
import {
  FakePermissionChecker,
  RecordingAuditLogger,
  RecordingToolExecutor,
  ScriptedAIProvider,
  productionLikeTools,
  sessionFor,
  toolRegistryOf,
} from "./helpers/sprint6-harness.js";

/** A statement of fact: the gate reads it as INFO, so every write tool is refused. */
const NOT_AN_ORDER = "My project budget is ₹50,000.";
/** A direct order with a target: the gate reads it as ACTION. */
const AN_ORDER = "Create a campaign named Spring Sale";

const CREATE = "marketing.campaign.create";
const PLAN = "marketing.content.plan";

/** The real risk table: READ_ONLY and LOW_IMPACT run, everything else needs approval. */
const lowImpactRuns = {
  async checkPreExecution(tool: { risk: string }) {
    return tool.risk === "READ_ONLY" || tool.risk === "LOW_IMPACT"
      ? { allowed: true, requiresApproval: false }
      : { allowed: false, requiresApproval: true, approvalId: "ap-1", reason: "requires approval" };
  },
};

function calls(...specs: Array<[string, Record<string, unknown>, string]>): AICompletionResponse {
  return {
    message: {
      role: "assistant",
      content: "",
      toolCalls: specs.map(([name, args, id]) => ({ id, name, arguments: args })),
    },
    finishReason: "tool_calls",
    model: "scripted-model",
  };
}

describe("bounded rejection recovery", () => {
  let provider: ScriptedAIProvider;
  let audit: RecordingAuditLogger;
  let executor: RecordingToolExecutor;
  let registry: AgentRegistry;
  let tools: ReturnType<typeof toolRegistryOf>;

  beforeEach(() => {
    provider = new ScriptedAIProvider();
    audit = new RecordingAuditLogger();
    tools = toolRegistryOf(productionLikeTools());
    executor = new RecordingToolExecutor(tools);
    registry = new AgentRegistry({ requirePolicy: true });
    registry.register(new ConversationalAssistant({ provider }));
  });

  function orchestrator(overrides: Record<string, unknown> = {}) {
    return new Orchestrator(registry, executor, audit, {
      toolRegistry: tools,
      permissionChecker: new FakePermissionChecker(),
      toolApprovalService: lowImpactRuns,
      ...overrides,
    });
  }

  function send(message: string, orch = orchestrator()) {
    return orch.process({ message, conversationId: "conv-rr", agentId: AGENT_IDS.general }, sessionFor("user-1"));
  }

  const messageOf = (res: Awaited<ReturnType<typeof send>>) => (res.success ? res.data?.message : undefined);

  // 1 ------------------------------------------------------------------------
  it("ends a model that asks for the same refused tool again, within two model calls, without a depth error", async () => {
    for (let i = 0; i < 8; i++) provider.push(calls([CREATE, { name: "Spring Sale" }, `c${i}`]));

    const res = await send(NOT_AN_ORDER);

    expect(res.success).toBe(true);
    expect(res.error?.message ?? "").not.toContain("Turn stopped before final verification");
    expect(messageOf(res)).toBe(REFUSAL_RECOVERY_MESSAGE);
    // The refusal round, plus the one extra turn the model is allowed.
    expect(provider.requests).toHaveLength(2);
    expect(executor.requests).toHaveLength(0);
  });

  // 2 ------------------------------------------------------------------------
  it("ends the observed shape: two different refused tools asked for again", async () => {
    for (let i = 0; i < 8; i++) {
      provider.push(calls([CREATE, { name: "Spring Sale" }, `a${i}`], [PLAN, { campaign: "Spring Sale", items: [] }, `b${i}`]));
    }

    const res = await send(NOT_AN_ORDER);

    expect(res.success).toBe(true);
    expect(messageOf(res)).toBe(REFUSAL_RECOVERY_MESSAGE);
    expect(provider.requests).toHaveLength(2);
    expect(executor.requests).toHaveLength(0);
    expect(audit.byAction("agent.tool_not_requested")).toHaveLength(2); // the first round only
    expect(audit.byAction("agent.refusal_recovery_stopped")).toHaveLength(1);
  });

  // 3 ------------------------------------------------------------------------
  it("returns a conversational answer given after a refusal", async () => {
    provider.push(calls([CREATE, { name: "Spring Sale" }, "c1"]));
    provider.pushText("Understood — I have noted the budget. Tell me if you want a campaign created.");

    const res = await send(NOT_AN_ORDER);

    expect(res.success).toBe(true);
    expect(messageOf(res)).toContain("I have noted the budget");
    expect(messageOf(res)).not.toBe(REFUSAL_RECOVERY_MESSAGE);
    expect(provider.requests).toHaveLength(2);
    expect(audit.byAction("agent.refusal_recovery_stopped")).toHaveLength(0);
  });

  // 4 ------------------------------------------------------------------------
  it("runs the executable tool of a mixed round and records the refused one", async () => {
    // A read-only tool is not gated; the marketing write is refused.
    provider.push(calls(["meta.insights", {}, "r1"], [CREATE, { name: "Spring Sale" }, "w1"]));
    provider.pushText("Here are your insights.");

    const res = await send(NOT_AN_ORDER);

    expect(res.success).toBe(true);
    expect(executor.toolIds()).toEqual(["meta.insights"]);
    expect(audit.byAction("agent.tool_not_requested")).toHaveLength(1);
    // A turn that ran one tool and refused another gets the server's fixed "partly complete" report (UEE-4.1), not the model's prose.
    expect(messageOf(res)).toContain("only partly complete");
  });

  it("does not repeat the refused call beside a new valid one, and still runs the new one", async () => {
    provider.push(calls([CREATE, { name: "Spring Sale" }, "w1"]));
    // Round 2: the same refused call, and a read that was never refused.
    provider.push(calls([CREATE, { name: "Spring Sale" }, "w2"], ["meta.insights", {}, "r2"]));
    provider.pushText("Done.");

    const res = await send(NOT_AN_ORDER);

    expect(res.success).toBe(true);
    expect(executor.toolIds()).toEqual(["meta.insights"]);
    // The gate judged the write once; the repeat was answered from that.
    expect(audit.byAction("agent.tool_not_requested")).toHaveLength(1);
    expect(audit.byAction("agent.tool_refusal_repeated")).toHaveLength(1);
    // Every call id of round 2 was answered, which the provider protocol requires.
    const lastRequest = provider.requests[provider.requests.length - 1]!;
    const answered = lastRequest.messages.filter((m) => m.role === "tool").map((m) => m.toolCallId);
    expect(answered).toEqual(expect.arrayContaining(["w1", "w2", "r2"]));
  });

  // 5 ------------------------------------------------------------------------
  it("does not spend the execution budget on refused calls", async () => {
    // Cap of 2. Before: two refused calls used it up and the next round hit the limit.
    provider.push(calls([CREATE, { name: "A" }, "w1"], [PLAN, { campaign: "A" }, "w2"]));
    provider.push(calls(["meta.insights", {}, "r1"], ["meta.campaigns", {}, "r2"]));
    provider.pushText("Read both.");

    const res = await send(NOT_AN_ORDER, orchestrator({ maxToolExecutions: 2 }));

    expect(res.success).toBe(true);
    expect(res.error?.message ?? "").not.toContain("Tool execution limit exceeded");
    expect(executor.toolIds()).toEqual(["meta.insights", "meta.campaigns"]);
  });

  it("still enforces the execution cap on real executions", async () => {
    provider.push(calls(["meta.insights", {}, "r1"], ["meta.campaigns", {}, "r2"]));
    provider.push(calls(["meta.adsets", {}, "r3"]));

    const res = await send(AN_ORDER, orchestrator({ maxToolExecutions: 2 }));

    expect(res.success).toBe(false);
    expect(res.error?.message).toContain("Tool execution limit exceeded");
    expect(executor.requests).toHaveLength(2);
  });

  // 6 ------------------------------------------------------------------------
  it("cannot be kept looping by an already-refused identical call, whatever the key order or spelling", async () => {
    provider.push(calls([CREATE, { name: "Spring Sale", objective: "Sales" }, "c1"]));
    for (let i = 0; i < 6; i++) {
      // Same arguments, different key order, and the other spelling of the tool name.
      provider.push(calls(["marketing-campaign-create", { objective: "Sales", name: "Spring Sale" }, `d${i}`]));
    }

    const res = await send(NOT_AN_ORDER);

    expect(res.success).toBe(true);
    expect(messageOf(res)).toBe(REFUSAL_RECOVERY_MESSAGE);
    expect(provider.requests).toHaveLength(2);
    expect(executor.requests).toHaveLength(0);
  });

  it("ends the turn after a second all-refused round even when the arguments changed", async () => {
    provider.push(calls([CREATE, { name: "One" }, "c1"]));
    provider.push(calls([CREATE, { name: "Two" }, "c2"]));
    for (let i = 0; i < 4; i++) provider.push(calls([CREATE, { name: `Three-${i}` }, `c${i + 3}`]));

    const res = await send(NOT_AN_ORDER);

    expect(res.success).toBe(true);
    expect(messageOf(res)).toBe(REFUSAL_RECOVERY_MESSAGE);
    expect(provider.requests).toHaveLength(2);
    expect(executor.requests).toHaveLength(0);
  });

  // 7 ------------------------------------------------------------------------
  it("keeps a materially different call eligible for normal checks, and runs it when it is allowed", async () => {
    // A hedged message refuses the write; round 2 asks for a different, unrefused read.
    provider.push(calls([CREATE, { name: "Spring Sale" }, "c1"]));
    provider.push(calls(["meta.insights", { datePreset: "last_7d" }, "c2"]));
    provider.pushText("Insights ready.");

    const res = await send(NOT_AN_ORDER);

    expect(res.success).toBe(true);
    expect(executor.toolIds()).toEqual(["meta.insights"]);
    expect(messageOf(res)).toContain("only partly complete");
  });

  it("does not remember a refusal for the next request", async () => {
    provider.push(calls([CREATE, { name: "Spring Sale" }, "c1"]));
    provider.pushText("Noted.");
    await send(NOT_AN_ORDER);
    expect(executor.requests).toHaveLength(0);

    // A fresh request with an order and the SAME arguments goes through.
    provider.push(calls([CREATE, { name: "Spring Sale" }, "c9"]));
    provider.pushText("Created.");
    const res = await send(AN_ORDER);

    expect(res.success).toBe(true);
    expect(executor.toolIds()).toEqual([CREATE]);
  });

  // 8 ------------------------------------------------------------------------
  it("puts parameter NAMES, never values, in the refusal audit row", async () => {
    provider.push(
      calls([CREATE, { name: "Spring Sale", brief: "SECRET-BRIEF-TEXT", "bad key!": "SECRET-VALUE-2", apiToken: "tok_live_123" }, "c1"])
    );
    provider.pushText("Noted.");

    await send(NOT_AN_ORDER);

    const row = audit.byAction("agent.tool_not_requested")[0]!;
    expect((row.metadata as { parameterKeys: string[] }).parameterKeys).toEqual(["(unrecognised)", "apiToken", "brief", "name"]);
    const everything = JSON.stringify(audit.entries);
    for (const secret of ["SECRET-BRIEF-TEXT", "SECRET-VALUE-2", "tok_live_123", "Spring Sale"]) {
      expect(everything).not.toContain(secret);
    }
  });

  // 9 ------------------------------------------------------------------------
  it("does not loosen the gate: a refused write still executes nothing and creates no pending action", async () => {
    const pendingCalls: unknown[] = [];
    provider.push(calls(["meta.campaign.budget.update", { campaignId: "c_1", amount: 50000 }, "c1"]));
    provider.pushText("Noted.");

    const res = await send(NOT_AN_ORDER, orchestrator({ pendingActionService: { createPendingAction: async (i: unknown) => (pendingCalls.push(i), Promise.reject(new Error("unused"))) } }));

    expect(res.success).toBe(true);
    expect(executor.requests).toHaveLength(0);
    expect(pendingCalls).toHaveLength(0);
  });

  // 10 -----------------------------------------------------------------------
  it("keeps ordinary multi-round orchestration working to the depth of 5, and no further", async () => {
    for (let i = 0; i < 8; i++) provider.pushToolCall("meta.insights", { n: i }, `c${i}`);

    const res = await send(AN_ORDER);

    expect(res.success).toBe(false);
    expect(res.error?.message).toContain("Turn stopped before final verification");
    expect(provider.requests).toHaveLength(5);
    expect(executor.requests).toHaveLength(5);
  });

  it("completes a normal three-step turn", async () => {
    provider.pushToolCall("meta.accounts", {}, "c1");
    provider.pushToolCall("meta.campaigns", {}, "c2");
    provider.pushText("All three steps done.");

    const res = await send(AN_ORDER);

    expect(res.success).toBe(true);
    expect(messageOf(res)).toBe("All three steps done.");
    expect(executor.toolIds()).toEqual(["meta.accounts", "meta.campaigns"]);
  });
});

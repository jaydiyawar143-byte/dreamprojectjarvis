// ---------------------------------------------------------------------------
// Integration Reliability Stage 2 — chat (and voice) cannot get around the
// switch through the pending-action path.
//
// A model that proposes `whatsapp.send` for a user who switched WhatsApp off must
// not leave a Confirm button behind: the orchestrator asks the composed access
// gate BEFORE a pending action exists, exactly as it does for an Organization's
// write. The turn's input mode never decides it — a spoken turn meets the same
// gate (and, separately, can never confirm a write: Stage 18.3A).
//
// Named `shared-connection-*` so CI's existing step for that slice selects it.
//
// REAL: the orchestrator, the pending-action service, the agent.
// DOUBLES: the model (scripted), the executor (a spy — it must NOT be reached),
// the approval store (rows in memory), and the access gate, built from the REAL
// core rules (`integrationStateTargetOf` and the fixed sentences) over a map the
// test flips between turns.
// ---------------------------------------------------------------------------

import { describe, expect, it, vi } from "vitest";
import {
  integrationDisabledReason,
  integrationStateTargetOf,
  integrationStateUnavailableReason,
  type AICompletionRequest,
  type AICompletionResponse,
  type Approval,
  type AuditEntry,
  type IAIProvider,
  type ITool,
  type IToolExecutor,
  type RiskLevel,
  type ToolAccessGate,
  type ToolExecutionRequest,
  type ToolExecutionResult,
} from "@jarvis/core";
import { PendingActionService } from "../src/pending-action-service.js";
import { Orchestrator } from "../src/orchestrator.js";
import { AgentRegistry } from "../src/registry.js";
import { ConversationalAssistant } from "../src/agents/conversational-assistant.js";

const USER = "user-1";
const CONVERSATION = "conv-1";
const WRITE = "whatsapp.send";

type Verdict = "enabled" | "disabled" | "unavailable" | "throws";

/** An access gate with the integration-state rules of Stage 2, over data the test flips. */
function stateAwareGate(initial: Record<string, Verdict> = {}) {
  const verdicts = new Map(Object.entries(initial));
  const asked: Array<{ toolId: string; userId: string }> = [];
  const gate: ToolAccessGate = {
    async check({ toolId, userId }) {
      asked.push({ toolId, userId });
      const integration = integrationStateTargetOf(toolId);
      if (!integration) return { allowed: true };
      const verdict = verdicts.get(`${userId}|${integration}`) ?? "enabled";
      if (verdict === "throws") throw new Error("state store down");
      if (verdict === "disabled") return { allowed: false, reason: integrationDisabledReason(integration) };
      if (verdict === "unavailable") return { allowed: false, reason: integrationStateUnavailableReason(integration) };
      return { allowed: true };
    },
  };
  return { gate, asked, set: (userId: string, integration: string, verdict: Verdict) => verdicts.set(`${userId}|${integration}`, verdict) };
}

function writeTool(): ITool {
  return {
    id: WRITE,
    name: WRITE,
    description: "send a message",
    category: "communication",
    risk: "EXTERNAL_SIDE_EFFECT" as RiskLevel,
    parameters: [],
    requiresApproval: true,
    requiredPermissions: ["read", "write"],
    version: "1",
    enabled: true,
    execute: vi.fn(async () => ({ success: true })),
    validate: () => true,
  };
}

/** The model asks for the write on its first call, then answers. It records what it was shown. */
function scriptedProvider() {
  const requests: AICompletionRequest[] = [];
  let calls = 0;
  const provider = {
    async complete(request: AICompletionRequest): Promise<AICompletionResponse> {
      requests.push(request);
      calls += 1;
      if (calls === 1) {
        return {
          message: { role: "assistant", content: "", toolCalls: [{ id: "tc-1", name: WRITE, arguments: { to: "+15550100", message: "hi" } }] },
          finishReason: "tool_calls",
          model: "mock",
        };
      }
      return { message: { role: "assistant", content: "done" }, finishReason: "stop", model: "mock" };
    },
    async listModels() { return ["mock"]; },
    async isAvailable() { return true; },
  } as unknown as IAIProvider;
  return { provider, requests, reset: () => { calls = 0; } };
}

function harness(initial: Record<string, Verdict> = {}) {
  const rows = new Map<string, Approval>();
  let seq = 0;
  const approvalRepo = {
    create: vi.fn(async (data: Omit<Approval, "id" | "status" | "createdAt">): Promise<Approval> => {
      const row = { ...data, id: `apr-${++seq}`, status: "pending", createdAt: new Date().toISOString() } as Approval;
      rows.set(row.id, row);
      return row;
    }),
    async findById(id: string) { return rows.get(id) ?? null; },
    async updateStatus(id: string, status: Approval["status"]) { const row = rows.get(id); if (row) row.status = status; return row ?? null; },
    async findPendingByConversationId(conversationId: string, userId: string) {
      return [...rows.values()].filter((r) => r.conversationId === conversationId && r.userId === userId && r.status === "pending").at(-1) ?? null;
    },
    async updateParams() { return null; },
    decideApproval: vi.fn(),
  };
  const registry = { get: (id: string) => (id === WRITE ? tool : undefined), getAll: () => [tool] };
  const tool = writeTool();
  const pending = new PendingActionService({ approvalRepo: approvalRepo as never, toolRegistry: registry as never });
  const state = stateAwareGate(initial);
  const model = scriptedProvider();
  const agents = new AgentRegistry();
  agents.register(new ConversationalAssistant({ provider: model.provider, systemPrompt: "Call tools.", temperature: 0, maxTokens: 512 }));
  const audit: AuditEntry[] = [];
  const executor: IToolExecutor = {
    execute: vi.fn(async (request: ToolExecutionRequest): Promise<ToolExecutionResult> => ({
      executionId: "x", toolId: request.toolId, status: "approval_pending", startedAt: new Date(), completedAt: new Date(), durationMs: 1,
    })),
  };
  const orchestrator = new Orchestrator(agents, executor, { log: async (e: AuditEntry) => void audit.push(e) } as never, {
    toolRegistry: registry,
    toolApprovalService: null as never,
    pendingActionService: pending as unknown,
    accessGate: state.gate,
    integrationStateGate: state.gate,
  });
  const run = (inputMode?: "voice" | "text", userId = USER) => {
    model.reset();
    return orchestrator.process(
      { message: "send hi to +15550100 on whatsapp", conversationId: CONVERSATION, stream: false, ...(inputMode ? { inputMode } : {}) },
      { auth: { userId, role: "member", email: "u@test.local" }, conversationId: CONVERSATION, traceId: "t-1", ...(inputMode ? { inputMode } : {}) } as never
    );
  };
  return { run, state, approvalRepo, executor, audit, pending, model, tool };
}

describe("a model that proposes a write for a switched-off integration", () => {
  it("leaves no pending action, runs nothing, and the model is told why", async () => {
    const h = harness({ [`${USER}|whatsapp`]: "disabled" });
    await h.run();

    expect(h.approvalRepo.create).not.toHaveBeenCalled();
    expect(h.executor.execute).not.toHaveBeenCalled();
    expect(h.tool.execute).not.toHaveBeenCalled();
    expect(await h.pending.getActivePendingAction(CONVERSATION, USER)).toBeNull();
    expect(h.audit.some((e) => e.action === "agent.tool_access_denied" && e.result === "rejected")).toBe(true);
    expect(JSON.stringify(h.model.requests.at(-1))).toContain(integrationDisabledReason("whatsapp"));
  });

  it("is refused the same way on a SPOKEN turn", async () => {
    const h = harness({ [`${USER}|whatsapp`]: "disabled" });
    await h.run("voice");
    expect(h.approvalRepo.create).not.toHaveBeenCalled();
    expect(h.executor.execute).not.toHaveBeenCalled();
    expect(await h.pending.getActivePendingAction(CONVERSATION, USER)).toBeNull();
  });

  it("is refused when the state is corrupt or cannot be read — never treated as enabled", async () => {
    for (const verdict of ["unavailable", "throws"] as const) {
      const h = harness({ [`${USER}|whatsapp`]: verdict });
      await h.run();
      expect(h.approvalRepo.create, verdict).not.toHaveBeenCalled();
      expect(h.executor.execute, verdict).not.toHaveBeenCalled();
    }
  });

  it("creates the pending action, as before, when the switch is on", async () => {
    const h = harness();
    await h.run();
    expect(h.approvalRepo.create).toHaveBeenCalledTimes(1);
    expect(await h.pending.getActivePendingAction(CONVERSATION, USER)).not.toBeNull();
  });

  it("takes effect on the next turn: re-enabling brings the pending action back", async () => {
    const h = harness({ [`${USER}|whatsapp`]: "disabled" });
    await h.run();
    expect(h.approvalRepo.create).not.toHaveBeenCalled();

    h.state.set(USER, "whatsapp", "enabled");
    await h.run();
    expect(h.approvalRepo.create).toHaveBeenCalledTimes(1);
  });

  it("does not let one user's switch stop another's request", async () => {
    const h = harness({ "alice|whatsapp": "disabled" });
    await h.run(undefined, "alice");
    expect(h.approvalRepo.create).not.toHaveBeenCalled();
    await h.run(undefined, "bob");
    expect(h.approvalRepo.create).toHaveBeenCalledTimes(1);
  });
});

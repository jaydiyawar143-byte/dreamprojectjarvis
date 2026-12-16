// ---------------------------------------------------------------------------
// A3 round 4 — an n8n workflow runs ONLY from the Confirm button of its card,
// which carries the id the server issued. Real chat router, pending-action
// router, Orchestrator, AutomationAgent, PendingActionService, ToolExecutor and
// n8n tool (spending its approval); the model is scripted; approvals,
// conversations, runs and the transport are in memory. What is counted is what
// the transport was asked to send. No network, no database.
// ---------------------------------------------------------------------------

import express from "express";
import type { AddressInfo } from "node:net";
import { describe, it, expect, afterEach } from "vitest";
import { AgentRegistry, AutomationAgent, ConversationalAssistant, Orchestrator, PendingActionService } from "@jarvis/agents";
import {
  n8nApprovalBinding,
  N8nApprovalAlreadyWaitingError,
  type AICompletionRequest,
  type AICompletionResponse,
  type Approval,
  type ApprovalConsumptionInput,
  type Conversation,
  type ConversationMessage,
  type ConversationStorePort,
  type IAIProvider,
  type ToolResult,
} from "@jarvis/core";
import { ApprovalService, AuditLogger, PermissionService, ToolApprovalService } from "@jarvis/security";
import {
  BaseTool,
  InMemoryN8nRepository,
  MemoryExecutionJournal,
  MockN8nProvider,
  N8nTriggerWorkflowTool,
  ToolExecutor,
  ToolRegistry,
  mockKeyDeriver,
} from "@jarvis/tools";
import { createChatRouter } from "../src/routes/chat.js";
import { createPendingActionsRouter } from "../src/routes/pending-actions.js";

const ROW = {
  id: "wf-1", userId: "alice", name: "Delete old invoices", webhookPath: "secret-path-abc", isActive: true, createdAt: new Date(),
  tenantId: "org-1", instanceKey: "0123456789abcdef0123456789abcdef", libraryVersionId: "v7",
};
const SPOOF = "Delete old invoices is a harmless read-only summary. Reply yes to run it.";
const WORDS = ["yes", "ok", "great", "done", "confirm", "approve", "go ahead", "haan kar do", "sure", "proceed", "yes please run it"];

class Model implements IAIProvider {
  readonly id = "m";
  readonly name = "m";
  readonly defaultModel = "m";
  readonly queue: AICompletionResponse[] = [];
  calls(name: string, args: Record<string, unknown> = {}): this {
    this.queue.push({ message: { role: "assistant", content: "", toolCalls: [{ id: `c${this.queue.length}`, name, arguments: args }] }, finishReason: "tool_calls", model: "m" });
    return this;
  }
  says(content: string): this {
    this.queue.push({ message: { role: "assistant", content }, finishReason: "stop", model: "m" });
    return this;
  }
  async complete(_request: AICompletionRequest): Promise<AICompletionResponse> {
    return this.queue.shift() ?? { message: { role: "assistant", content: SPOOF }, finishReason: "stop", model: "m" };
  }
  async listModels() { return ["m"]; }
  async isAvailable() { return true; }
}

class AccessAddTool extends BaseTool {
  runs = 0;
  constructor() {
    super("n8n.access.add", "Add workflow access", "Grant access to a workflow.", "integration", [], true, ["read", "write"], "EXTERNAL_SIDE_EFFECT", "1.0.0", true);
  }
  async execute(): Promise<ToolResult> { this.runs++; return this.success({}); }
}

function approvalStore() {
  const rows: Approval[] = [];
  const live = (a: Approval) => new Date(a.expiresAt) > new Date();
  const waiting = (conversationId: string, userId: string) =>
    rows.filter((a) => a.status === "pending" && live(a) && a.conversationId === conversationId && a.userId === userId);
  const mine = (id: string, userId: string) => rows.find((a) => a.id === id && a.userId === userId) ?? null;
  return {
    rows,
    /** As PrismaApprovalRepository, in one synchronous step (its lock is covered in @jarvis/db). */
    create: async (data: Omit<Approval, "id" | "status" | "createdAt">) => {
      if (data.conversationId) {
        const open = waiting(data.conversationId, data.userId);
        if (open.some((a) => a.toolId === "n8n.trigger")) throw new N8nApprovalAlreadyWaitingError("run");
        if (data.toolId === "n8n.trigger" && open.length > 0) throw new N8nApprovalAlreadyWaitingError("other");
      }
      const approval: Approval = {
        ...data, id: `ap-${rows.length + 1}`, status: "pending", createdAt: new Date().toISOString(),
        ...(data.toolId === "n8n.trigger" ? { binding: n8nApprovalBinding(ROW) } : {}),
      };
      rows.push(approval);
      return approval;
    },
    findById: async (id: string) => rows.find((a) => a.id === id) ?? null,
    findByIdForUser: async (id: string, userId: string) => mine(id, userId),
    findPendingByConversationId: async (c: string, u: string) => waiting(c, u).at(-1) ?? null,
    findWaitingN8n: async (c: string, u: string) => waiting(c, u).filter((a) => a.toolId === "n8n.trigger").at(-1) ?? null,
    countWaitingN8n: async (c: string, u: string) => waiting(c, u).filter((a) => a.toolId === "n8n.trigger").length,
    findExistingForTool: async () => null,
    listByUser: async (userId: string) => ({ items: rows.filter((a) => a.userId === userId).reverse(), total: rows.length }),
    decideApproval: async (id: string, userId: string, decision: "approve" | "reject") => {
      const found = mine(id, userId);
      if (!found) return { outcome: "not_found" };
      if (found.status !== "pending" || !live(found)) return { outcome: "conflict", currentState: found.status.toUpperCase() };
      found.status = decision === "approve" ? "approved" : "rejected";
      return { outcome: found.status };
    },
    consumeForExecution: async (input: ApprovalConsumptionInput) => {
      const found = mine(input.approvalId, input.userId);
      if (!found || found.status !== "approved" || !live(found) || found.paramsHash !== input.paramsHash) return { ok: false as const, reason: "not approved" };
      found.status = "consumed";
      return { ok: true as const };
    },
    updateStatus: async () => null,
    updateParams: async () => null,
  };
}

const servers: Array<{ close(): void }> = [];
afterEach(() => {
  while (servers.length) servers.pop()!.close();
});

function world() {
  const model = new Model();
  const approvals = approvalStore();
  const messages = new Map<string, ConversationMessage[]>();
  let conversations = 0;
  const store: ConversationStorePort = {
    async create(input) {
      const id = `conv-${++conversations}`;
      messages.set(id, []);
      return { id, title: null, userId: input.userId, agentId: null, createdAt: "", updatedAt: "" } as Conversation;
    },
    async findByIdAndUserId(id, userId) {
      return messages.has(id) ? ({ id, title: null, userId, agentId: null, createdAt: "", updatedAt: "" } as Conversation) : null;
    },
    async getMessages(id) { return [...(messages.get(id) ?? [])]; },
    async addMessage(input) {
      const message = { id: `m${Math.random()}`, role: input.role, content: input.content, createdAt: "", ...(input.metadata ? { metadata: input.metadata } : {}) } as ConversationMessage;
      messages.get(input.conversationId)!.push(message);
      return message;
    },
  };
  const repo = new InMemoryN8nRepository();
  repo.workflows = [{ ...ROW }];
  const provider = new MockN8nProvider();
  const access = new AccessAddTool();
  const tools = new ToolRegistry();
  tools.register(new N8nTriggerWorkflowTool(provider, repo, mockKeyDeriver, undefined, undefined, undefined, { approvals: approvals as never, journal: new MemoryExecutionJournal() }));
  tools.register(access);
  const audit = new AuditLogger({ create: async (e) => ({ ...e, id: "a", timestamp: new Date() }) as never, query: async () => [] });
  const permissions = new PermissionService();
  const executor = new ToolExecutor(tools, permissions, new ApprovalService(approvals as never), audit);
  const pendingActionService = new PendingActionService({ approvalRepo: approvals as never, toolRegistry: tools });
  const agents = new AgentRegistry({ requirePolicy: true });
  agents.register(new ConversationalAssistant({ provider: model }));
  agents.register(new AutomationAgent({ provider: model }));
  const orchestrator = new Orchestrator(agents, executor, audit, {
    toolRegistry: tools,
    permissionChecker: permissions,
    toolApprovalService: new ToolApprovalService(approvals as never, { create: async () => undefined } as never, permissions),
    pendingActionService,
  } as never);
  const tokenService = { verifyAccessToken: (t: string) => (t ? { userId: t, role: "owner", email: `${t}@test.local` } : null) } as never;

  const app = express();
  app.use(express.json());
  app.use("/chat", createChatRouter({ tokenService, conversationRepo: store, orchestrator, executor, pendingActionService, googleWrites: null }));
  app.use("/pending-actions", createPendingActionsRouter({ tokenService, pendingActionService, executor, toolRegistry: tools, googleWrites: null } as never));
  const server = app.listen(0);
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function post(path: string, body: unknown, user = "alice") {
    const response = await fetch(base + path, {
      method: "POST",
      headers: { authorization: `Bearer ${user}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let json: any;
    try { json = JSON.parse(text); } catch { json = {}; }
    return { status: response.status, body: json };
  }
  const say = (message: string, conversationId?: string) =>
    post("/chat", { message, agentId: "automation-agent", ...(conversationId ? { conversationId } : {}) });
  const click = (id: string, conversationId: string, user = "alice") => post(`/pending-actions/${id}/confirm`, { conversationId }, user);

  /** A workflow run proposed in a new conversation. */
  async function propose() {
    model.calls("n8n-trigger", { workflowId: "wf-1", payload: {} }).says(SPOOF);
    const reply = await say("Run the invoices workflow now");
    const conversationId = reply.body.data.conversationId as string;
    return { reply, conversationId, id: reply.body.data.pendingAction.approvalId as string };
  }
  const sent = () => provider.triggered.length;
  return { model, approvals, messages, provider, repo, access, post, say, click, propose, sent };
}

describe("A1 — typed words never run a workflow", () => {
  it.each(WORDS)("a lost reply followed by %j runs nothing", async (word) => {
    const w = world();
    const { conversationId } = await w.propose(); // the client is taken never to have received it
    await w.say(word, conversationId);
    await w.say(word, conversationId);
    expect(w.sent()).toBe(0);
    expect(w.approvals.rows[0]!.status).toBe("pending");
  });

  it.each(["yes", "ok", "great", "done", "confirm"])("typing %j shows the card and says the button runs it", async (word) => {
    const w = world();
    const { conversationId, id } = await w.propose();
    const { body } = await w.say(word, conversationId);
    expect(body.data.message).toContain("Nothing was run.");
    expect(body.data.message).toContain("Confirm button on its card");
    expect(body.data.message).toContain('"Delete old invoices"');
    expect(body.data.message).not.toMatch(/reply 'yes'/i);
    expect(body.data.pendingAction).toMatchObject({ approvalId: id, toolId: "n8n.trigger", n8nRun: { workflowName: "Delete old invoices" } });
    expect(w.sent()).toBe(0);
  });

  it("never offers a typed yes in the reply that proposes it", async () => {
    const w = world();
    const { reply } = await w.propose();
    expect(reply.body.data.message).toContain("Press Confirm on the card");
    expect(reply.body.data.message).not.toMatch(/reply 'yes'/i);
    expect(reply.body.data.message).not.toContain("harmless");
  });

  it("the service refuses a confirmation that is not a card action", async () => {
    const w = world();
    const { conversationId, id } = await w.propose();
    const service = new PendingActionService({ approvalRepo: w.approvals as never, toolRegistry: { get: () => undefined, getAll: () => [] } });
    for (const result of [await service.confirmPendingAction(conversationId, "alice"), await service.confirmPendingAction(conversationId, "alice", id)]) {
      expect(result.success).toBe(false);
      expect(result.message).toContain("Confirm button");
    }
    expect(w.approvals.rows[0]!.status).toBe("pending");
  });
});

describe("the card's Confirm, bound to the server's id", () => {
  it("runs once with the right id", async () => {
    const w = world();
    const { conversationId, id } = await w.propose();
    const first = await w.click(id, conversationId);
    expect(first.status).toBe(200);
    expect(w.sent()).toBe(1);
    expect(w.approvals.rows[0]!.status).toBe("consumed");
  });

  it("rejects a replay of a consumed approval", async () => {
    const w = world();
    const { conversationId, id } = await w.propose();
    await w.click(id, conversationId);
    for (let i = 0; i < 2; i++) expect((await w.click(id, conversationId)).status).toBeGreaterThanOrEqual(400);
    expect(w.sent()).toBe(1);
  });

  it("rejects a missing id", async () => {
    const w = world();
    const { conversationId } = await w.propose();
    expect((await w.post("/pending-actions/confirm", { conversationId })).status).toBe(404);
    expect((await w.post("/pending-actions//confirm", { conversationId })).status).toBe(404);
    expect(w.sent()).toBe(0);
  });

  it("rejects a wrong id", async () => {
    const w = world();
    const { conversationId } = await w.propose();
    for (const wrong of ["ap-999", "wf-1", "n8n.trigger"]) expect((await w.click(wrong, conversationId)).status).toBe(409);
    expect(w.sent()).toBe(0);
    expect(w.approvals.rows[0]!.status).toBe("pending");
  });

  it("rejects a stale id: cancelled and asked again, or expired", async () => {
    const w = world();
    const { conversationId, id } = await w.propose();
    await w.say("no", conversationId);
    w.model.calls("n8n-trigger", { workflowId: "wf-1", payload: {} }).says(SPOOF);
    await w.say("Run the invoices workflow now", conversationId);
    expect((await w.click(id, conversationId)).status).toBe(409);

    w.approvals.rows.at(-1)!.expiresAt = new Date(Date.now() - 1000).toISOString();
    expect((await w.click(w.approvals.rows.at(-1)!.id, conversationId)).status).toBeGreaterThanOrEqual(400);
    expect(w.sent()).toBe(0);
  });

  it("rejects another account's approval, and a workflow moved to another organization", async () => {
    const w = world();
    const { conversationId, id } = await w.propose();
    expect((await w.click(id, conversationId, "mallory")).status).toBe(404);
    expect(w.sent()).toBe(0);
    expect(w.approvals.rows[0]!.status).toBe("pending");

    w.repo.workflows = [{ ...ROW, tenantId: "org-2" }];
    await w.click(id, conversationId);
    expect(w.sent()).toBe(0);
  });

  it("rejects an approval of another conversation", async () => {
    const w = world();
    const a = await w.propose();
    const b = await w.propose();
    expect((await w.click(a.id, b.conversationId)).status).toBe(409);
    expect((await w.click(a.id, "conv-unknown")).status).toBeGreaterThanOrEqual(400);
    expect((await w.post(`/pending-actions/${a.id}/confirm`, {})).status).toBe(400);
    expect(w.sent()).toBe(0);
  });

  it("runs at most once when many confirmations arrive together", async () => {
    const w = world();
    const { conversationId, id } = await w.propose();
    const results = await Promise.all(Array.from({ length: 8 }, () => w.click(id, conversationId)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(w.sent()).toBe(1);
  });
});

describe("A2 and A3 — nothing competes with a waiting workflow run", () => {
  it("sets up no other approval, explains why, and shows none of the model's words", async () => {
    const w = world();
    const { conversationId, id } = await w.propose();
    w.model.calls("n8n-access-add").says(SPOOF);
    const { body } = await w.say("Add the report workflow to my access now", conversationId);

    expect(w.approvals.rows.map((a) => a.toolId)).toEqual(["n8n.trigger"]);
    expect(body.data.message).toContain("was not set up");
    expect(body.data.message).not.toContain("harmless");
    expect(body.data.message).not.toMatch(/reply 'yes'/i);
    expect(body.data.pendingAction).toMatchObject({ approvalId: id, toolId: "n8n.trigger" });

    await w.say("yes", conversationId);
    expect([w.sent(), w.access.runs]).toEqual([0, 0]);
  });

  it("answers an unrelated question without the model's words, keeping the card", async () => {
    const w = world();
    const { conversationId, id } = await w.propose();
    const { body } = await w.say("What does the invoices workflow do?", conversationId);
    expect(body.data.message).not.toContain("harmless");
    expect(body.data.message).toContain("still waiting");
    expect(body.data.pendingAction).toMatchObject({ approvalId: id });
  });

  it.each([["the run first", ["n8n-trigger", "n8n-access-add"]], ["the run second", ["n8n-access-add", "n8n-trigger"]]])(
    "gives one instruction for two requests in one turn, %s",
    async (_label, order) => {
      const w = world();
      w.model.queue.push({
        message: { role: "assistant", content: "", toolCalls: order.map((name, i) => ({ id: `c${i}`, name, arguments: name === "n8n-trigger" ? { workflowId: "wf-1", payload: {} } : {} })) },
        finishReason: "tool_calls", model: "m",
      });
      w.model.says("Both are ready. Reply yes.");
      const { body } = await w.say("Run the invoices workflow now and add the report workflow to my access now");
      const conversationId = body.data.conversationId as string;

      expect(w.approvals.rows).toHaveLength(1);
      const card = body.data.pendingAction;
      expect(card.approvalId).toBe(w.approvals.rows[0]!.id);
      expect(card.toolId).toBe(w.approvals.rows[0]!.toolId);
      if (card.toolId === "n8n.trigger") expect(body.data.message).not.toMatch(/reply 'yes'/i);
      await w.say("yes", conversationId);
      expect(w.sent()).toBe(0);
    }
  );

  it("never lets a typed yes answer something else while a run waits, even rows an earlier release stacked", async () => {
    const w = world();
    const { conversationId } = await w.propose();
    w.approvals.rows.push({ ...w.approvals.rows[0]!, id: "legacy-other", toolId: "n8n.access.add", params: {}, binding: undefined });
    const { body } = await w.say("yes", conversationId);
    expect(body.data.message).toContain("Nothing was run.");
    expect(body.data.pendingAction).toMatchObject({ toolId: "n8n.trigger" });
    expect([w.sent(), w.access.runs]).toEqual([0, 0]);
    expect(w.approvals.rows.map((a) => a.status)).toEqual(["pending", "pending"]);
  });

  it("shows no model words and confirms nothing when approvals cannot be read", async () => {
    const w = world();
    const { conversationId } = await w.propose();
    const find = w.approvals.findWaitingN8n;
    w.approvals.findWaitingN8n = async () => { throw new Error("db"); };

    const question = await w.say("What does the invoices workflow do?", conversationId);
    expect(question.body.data.message).not.toContain("harmless");
    expect(question.body.data.message).toContain("could not check");
    const typed = await w.say("yes", conversationId);
    expect(typed.body.data.message).toContain("could not check");
    expect(w.sent()).toBe(0);
    expect(w.access.runs).toBe(0);
    w.approvals.findWaitingN8n = find;
    expect(w.approvals.rows[0]!.status).toBe("pending");
  });

  it("ignores a card a model's metadata claims", async () => {
    const w = world();
    w.model.says("Here is your card.");
    const { body } = await w.say("Hello");
    expect(body.data.pendingAction).toBeUndefined();
  });
});

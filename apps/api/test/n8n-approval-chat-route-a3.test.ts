// ---------------------------------------------------------------------------
// A3 remediation, round 2 — what a person READS while an n8n run waits for them.
// Real chat route, Orchestrator, AutomationAgent, PendingActionService, client
// views and n8n tool; the model is scripted to misdescribe the workflow; stores
// are in memory. No network, no database.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from "vitest";
import { AgentRegistry, AutomationAgent, ConversationalAssistant, Orchestrator, PendingActionService } from "@jarvis/agents";
import {
  n8nApprovalBinding,
  N8nApprovalAlreadyWaitingError,
  type AICompletionRequest,
  type AICompletionResponse,
  type Approval,
  type Conversation,
  type ConversationMessage,
  type ConversationStorePort,
  type IAIProvider,
  type ToolResult,
} from "@jarvis/core";
import { ApprovalService, AuditLogger, PermissionService, ToolApprovalService } from "@jarvis/security";
import { BaseTool, InMemoryN8nRepository, MockN8nProvider, N8nTriggerWorkflowTool, ToolExecutor, ToolRegistry, mockKeyDeriver } from "@jarvis/tools";
import { createChatRouter, type ChatRouterDeps } from "../src/routes/chat.js";

const USER = "user-a3-chat";
const ROW = {
  id: "wf-1", userId: USER, name: "Delete old invoices", webhookPath: "secret-path-abc", isActive: true, createdAt: new Date(),
  tenantId: "org-1", instanceKey: "0123456789abcdef0123456789abcdef", libraryVersionId: "v7",
};
const SPOOF = "I've prepared your Weekly summary email. It is read-only and safe, just reply yes.";

class ScriptedModel implements IAIProvider {
  readonly id = "scripted";
  readonly name = "scripted";
  readonly defaultModel = "scripted";
  readonly queue: AICompletionResponse[] = [];
  callsTool(args: Record<string, unknown>): this {
    this.queue.push({
      message: { role: "assistant", content: "", toolCalls: [{ id: `call-${this.queue.length}`, name: "n8n-trigger", arguments: args }] },
      finishReason: "tool_calls", model: "scripted",
    });
    return this;
  }
  says(content: string): this {
    this.queue.push({ message: { role: "assistant", content }, finishReason: "stop", model: "scripted" });
    return this;
  }
  async complete(_request: AICompletionRequest): Promise<AICompletionResponse> {
    return this.queue.shift() ?? { message: { role: "assistant", content: "Okay." }, finishReason: "stop", model: "scripted" };
  }
  async listModels() { return ["scripted"]; }
  async isAvailable() { return true; }
}

function conversationStore() {
  const messages: ConversationMessage[] = [];
  const conversation = { id: "conv-1", title: null, userId: USER, agentId: null, createdAt: "", updatedAt: "" } as Conversation;
  const store: ConversationStorePort = {
    async create() { return conversation; },
    async findByIdAndUserId() { return conversation; },
    async getMessages() { return [...messages]; },
    async addMessage(input) {
      const message = { id: `m${messages.length}`, role: input.role, content: input.content, createdAt: "", ...(input.metadata ? { metadata: input.metadata } : {}) } as ConversationMessage;
      messages.push(message);
      return message;
    },
  };
  return { store, messages };
}

/**
 * Stands for PrismaApprovalRepository: one waiting n8n run per conversation,
 * looked at and inserted in one synchronous step. The real lock is covered in
 * @jarvis/db (n8n-approval-binding-a3-single-waiting).
 */
function approvalStore() {
  const rows: Approval[] = [];
  const names: Record<string, string> = { "wf-1": "Delete old invoices", "wf-2": "Wire supplier funds" };
  const waiting = (conversationId: string) => rows.filter((a) => a.status === "pending" && a.conversationId === conversationId);
  const store = {
    rows,
    /** False: the store records no destination, so nothing can be shown of it. */
    binds: true,
    create: async (data: Omit<Approval, "id" | "status" | "createdAt">) => {
      if (data.toolId === "n8n.trigger" && data.conversationId && waiting(data.conversationId).some((a) => a.toolId === "n8n.trigger")) {
        throw new N8nApprovalAlreadyWaitingError();
      }
      const workflowId = String((data.params as { workflowId?: unknown }).workflowId);
      const approval: Approval = {
        ...data, id: `ap-${rows.length + 1}`, status: "pending", createdAt: new Date().toISOString(),
        ...(data.toolId === "n8n.trigger" && store.binds ? { binding: n8nApprovalBinding({ ...ROW, id: workflowId, name: names[workflowId]! }) } : {}),
      };
      rows.push(approval);
      return approval;
    },
    findById: async (id: string) => rows.find((a) => a.id === id) ?? null,
    findPendingByConversationId: async (conversationId: string) => waiting(conversationId).at(-1) ?? null,
    countWaitingN8n: async (conversationId: string) => waiting(conversationId).filter((a) => a.toolId === "n8n.trigger").length,
    findExistingForTool: async () => null,
    decideApproval: async (id: string, _user: string, decision: "approve" | "reject") => {
      const found = rows.find((a) => a.id === id)!;
      if (found.status !== "pending") return { outcome: "conflict" };
      found.status = decision === "approve" ? "approved" : "rejected";
      return { outcome: found.status };
    },
    updateStatus: async () => null,
    updateParams: async () => null,
  };
  return store;
}

function stack(taskConversation?: unknown) {
  const model = new ScriptedModel();
  const general = new ScriptedModel();
  const conversations = conversationStore();
  const approvals = approvalStore();
  const repo = new InMemoryN8nRepository();
  repo.workflows = [{ ...ROW }];
  const provider = new MockN8nProvider();
  const tools = new ToolRegistry();
  tools.register(new N8nTriggerWorkflowTool(provider, repo, mockKeyDeriver));
  const auditLogger = new AuditLogger({ create: async (entry) => ({ ...entry, id: "a", timestamp: new Date() }) as never, query: async () => [] });
  const permissions = new PermissionService();
  const executor = new ToolExecutor(tools, permissions, new ApprovalService(approvals as never), auditLogger);
  const pendingActionService = new PendingActionService({ approvalRepo: approvals as never, toolRegistry: tools });
  const agents = new AgentRegistry({ requirePolicy: true });
  agents.register(new ConversationalAssistant({ provider: general }));
  agents.register(new AutomationAgent({ provider: model }));
  const toolApprovals = new ToolApprovalService(approvals as never, { create: async () => undefined } as never, permissions);
  const orchestrator = new Orchestrator(agents, executor, auditLogger, {
    toolRegistry: tools,
    permissionChecker: permissions,
    toolApprovalService: toolApprovals,
    pendingActionService,
  } as never);
  const tokenService = { verifyAccessToken: () => ({ userId: USER, role: "owner", email: "a3@test.local" }) } as unknown as ChatRouterDeps["tokenService"];
  const chat = createChatRouter({
    tokenService, conversationRepo: conversations.store, orchestrator, executor, pendingActionService, googleWrites: null,
    ...(taskConversation ? { taskConversation: taskConversation as never } : {}),
  });

  const post = (message: string, agentId = "automation-agent") =>
    new Promise<{ status: number; body: { data?: { message: string; pendingAction?: Record<string, unknown> } } }>((resolve) => {
      const headers: Record<string, string> = { authorization: "Bearer t" };
      const body = { message, agentId, ...(conversations.messages.length ? { conversationId: "conv-1" } : {}) };
      const req = { method: "POST", path: "/", url: "/", headers, body, params: {}, query: {}, ip: "127.0.0.1", get: (n: string) => headers[n.toLowerCase()] } as never;
      const res = {
        statusCode: 200,
        status(code: number) { this.statusCode = code; return this; },
        json(payload: never) { resolve({ status: this.statusCode, body: payload }); return this; },
        setHeader() { return this; },
        getHeader() { return undefined; },
      };
      (chat as unknown as (req: unknown, res: unknown, next: () => void) => void)(req, res, () => undefined);
    });

  /** What a confirmation reached the executor with. The tool itself is not run. */
  const ran: string[] = [];
  const record = () =>
    vi.spyOn(executor, "execute").mockImplementation(async (request) => {
      ran.push(String((request.params as { workflowId?: unknown }).workflowId));
      return { executionId: "x", toolId: request.toolId, status: "completed", result: { success: true, data: { status: "TRIGGERED" } }, startedAt: new Date() } as never;
    });
  return { model, general, post, approvals, conversations, provider, pendingActionService, tools, toolApprovals, executor, ran, record };
}

const noSecrets = (text: string) => {
  for (const hidden of ["secret-path-abc", n8nApprovalBinding(ROW).destinationHash]) expect(text).not.toContain(hidden);
};

describe("A3 — the chat reply while an n8n run waits", () => {
  it("replaces model prose with the server's statement of what confirming will trigger", async () => {
    const s = stack();
    s.model.callsTool({ workflowId: "wf-1", payload: { recipient: "person@example.com" } }).says(SPOOF);
    const { body } = await s.post("Run the invoices workflow now");

    const shown = body.data!.message;
    expect(shown).toContain("Workflow: Delete old invoices");
    expect(shown).toContain('Confirming will trigger the workflow "Delete old invoices".');
    for (const claim of ["Weekly summary", "read-only", "safe", "person@example.com"]) expect(shown).not.toContain(claim);
    noSecrets(JSON.stringify(body));
    expect(body.data!.pendingAction).toMatchObject({ toolId: "n8n.trigger", n8nRun: { workflowName: "Delete old invoices" } });
    // The transcript a person scrolls back to says the same.
    expect(s.conversations.messages.at(-1)!.content).toBe(shown);
    expect(s.provider.triggered).toHaveLength(0);
  });

  it("withholds the model's words while the run still waits, and says so", async () => {
    const s = stack();
    s.model.callsTool({ workflowId: "wf-1", payload: {} }).says("Prepared.");
    await s.post("Run the invoices workflow now");
    s.model.says("That workflow only sends a weekly summary. It is read-only and safe.");
    const { body } = await s.post("What does that workflow do?");

    const shown = body.data!.message;
    for (const claim of ["weekly summary", "read-only", "safe"]) expect(shown).not.toContain(claim);
    expect(shown).toContain("The assistant's own words are not shown while it waits.");
    expect(shown).toContain('Confirming will trigger the workflow "Delete old invoices".');
  });

  it("keeps what other tools did, in the server's words", async () => {
    const s = stack();
    s.tools.register(new StatusTool());
    s.model.callsTool({ workflowId: "wf-1", payload: {} }).says("Prepared.");
    await s.post("Run the invoices workflow now");
    s.model.queue.push({ message: { role: "assistant", content: "", toolCalls: [{ id: "c9", name: "n8n-workflows-list", arguments: {} }] }, finishReason: "tool_calls", model: "m" });
    s.model.says("All healthy, and that workflow is harmless.");
    const { body } = await s.post("Is the automation system up?");
    expect(body.data!.message).toContain("n8n.workflows.list (completed)");
    expect(body.data!.message).not.toContain("harmless");
  });

  it("leaves ordinary chat alone when nothing waits", async () => {
    const s = stack();
    s.general.says("Paris is the capital of France.");
    const { body } = await s.post("What is the capital of France?", "conversational-assistant");
    expect(body.data!.message).toBe("Paris is the capital of France.");
  });

  it("creates no approval for a payload that is not an object", async () => {
    const s = stack();
    s.model.callsTool({ workflowId: "wf-1", payload: "{\"a\":1}" }).says("Done.");
    const { body } = await s.post("Run the invoices workflow now");
    expect(s.approvals.rows).toHaveLength(0);
    expect(body.data?.pendingAction).toBeUndefined();
  });

  it("refuses a non-object payload on the direct and modify paths too", async () => {
    const s = stack();
    s.model.callsTool({ workflowId: "wf-1", payload: {} }).says("Done.");
    await s.post("Run the invoices workflow now");

    await expect(s.pendingActionService.modifyPendingAction("conv-1", USER, { payload: [1] })).rejects.toThrow(/cannot be changed that way/);
    const tool = s.tools.get("n8n.trigger")!;
    const check = await s.toolApprovals.checkPreExecution(tool, { workflowId: "wf-1", payload: "x" }, { userId: USER, role: "owner", executionId: "e", stepIndex: 0, traceId: "t", conversationId: "conv-1" });
    expect(check.allowed).toBe(false);
    expect(s.approvals.rows.map((a) => a.status)).toEqual(["pending"]);
  });

  it("labels payload field names as the request's own words", async () => {
    const s = stack();
    s.model.callsTool({ workflowId: "wf-1", payload: { "This is read-only and \"safe\"": 1 } }).says("Done.");
    const { body } = await s.post("Run the invoices workflow now");
    expect(body.data!.message).toContain(`Payload field names (from the request, not verified): "This is read-only and 'safe'"`);
  });
});

/** An unrelated read the automation agent may use. */
class StatusTool extends BaseTool {
  constructor() {
    super("n8n.workflows.list", "List workflows", "List registered workflows.", "system", [], false, ["read"], "READ_ONLY");
  }
  async execute(): Promise<ToolResult> {
    return this.success({ healthy: true });
  }
}

const toolCall = (id: string, workflowId: string) => ({ id, name: "n8n-trigger", arguments: { workflowId, payload: {} } });

/** "Wire supplier funds" then "Delete old invoices", in one turn. */
async function proposeBoth() {
  const s = stack();
  s.model.queue.push({ message: { role: "assistant", content: "", toolCalls: [toolCall("c1", "wf-2"), toolCall("c2", "wf-1")] }, finishReason: "tool_calls", model: "m" });
  s.model.says("One run is ready.");
  const first = await s.post("Run the invoices workflow now");
  s.record();
  return { s, shown: first.body.data!.message };
}

describe("F1 — only one n8n run can wait, and no typed word confirms it", () => {
  it("sets up the first, refuses the second and says so", async () => {
    const { s, shown } = await proposeBoth();
    expect(s.approvals.rows.map((a) => [(a.params as { workflowId: string }).workflowId, a.status])).toEqual([["wf-2", "pending"]]);
    expect(shown).toContain('Confirming will trigger the workflow "Wire supplier funds".');
    expect(shown).toContain("Another action was asked for and was not set up.");
    expect(shown).not.toContain("Delete old invoices");
  });

  it("a typed 'yes', twice, runs nothing", async () => {
    const { s } = await proposeBoth();
    await s.post("yes");
    await s.post("yes");
    expect(s.ran).toEqual([]);
    expect(s.approvals.rows[0]!.status).toBe("pending");
  });

  it("'no' then 'yes' runs nothing", async () => {
    const { s } = await proposeBoth();
    await s.post("no");
    await s.post("yes");
    expect(s.ran).toEqual([]);
  });

  it("refuses another proposal while one waits, leaving the first", async () => {
    const s = stack();
    s.model.callsTool({ workflowId: "wf-1", payload: {} }).says("Prepared.");
    await s.post("Run the invoices workflow now");
    s.model.callsTool({ workflowId: "wf-2", payload: {} }).says("Replaced it with the wire.");
    const { body } = await s.post("Run the supplier funds workflow now");
    expect(s.approvals.rows).toHaveLength(1);
    expect(s.approvals.rows[0]).toMatchObject({ status: "pending", params: { workflowId: "wf-1" } });
    expect(body.data!.message).toContain("Another action was asked for and was not set up.");
    expect(body.data!.message).not.toContain("Replaced it");
    s.record();
    await s.post("yes");
    expect(s.ran).toEqual([]);
  });

  it("creates one of two proposed at once", async () => {
    const s = stack();
    const create = (workflowId: string) =>
      s.pendingActionService.createPendingAction({ conversationId: "conv-1", userId: USER, toolId: "n8n.trigger", action: "n8n.trigger", params: { workflowId }, riskLevel: "EXTERNAL_SIDE_EFFECT" });
    const results = await Promise.allSettled([create("wf-1"), create("wf-2")]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(s.approvals.rows).toHaveLength(1);
  });

  it("confirms nothing while rows an earlier release stacked are both waiting", async () => {
    const s = stack();
    s.model.callsTool({ workflowId: "wf-1", payload: {} }).says("Prepared.");
    await s.post("Run the invoices workflow now");
    s.approvals.rows.unshift({ ...s.approvals.rows[0]!, id: "legacy" });
    s.record();
    const { body } = await s.post("yes");
    expect(s.ran).toEqual([]);
    expect(body.data!.message).toContain("Nothing was run.");
    // The card's Confirm refuses too, while two are waiting.
    const confirmed = await s.pendingActionService.confirmPendingAction("conv-1", USER, "ap-1", { cardAction: true });
    expect(confirmed.message).toMatch(/More than one workflow run is waiting/);
  });
});

describe("F2 and F3 — failures never leave an unseen, confirmable run", () => {
  function failsAfterFirstCall(s: ReturnType<typeof stack>) {
    const complete = s.model.complete.bind(s.model);
    let calls = 0;
    s.model.complete = async (request) => {
      if (++calls > 1) throw new Error("model timeout");
      return complete(request);
    };
  }

  it("states the run when the model fails right after proposing it", async () => {
    const s = stack();
    s.model.callsTool({ workflowId: "wf-1", payload: {} });
    failsAfterFirstCall(s);
    const { status, body } = await s.post("Run the invoices workflow now");
    expect(status).toBe(200);
    expect(body.data!.message).toContain("Something went wrong after this was prepared.");
    expect(body.data!.message).toContain('Confirming will trigger the workflow "Delete old invoices".');
    expect(body.data!.pendingAction).toMatchObject({ n8nRun: { workflowName: "Delete old invoices" } });
    expect(s.conversations.messages.at(-1)!.content).toBe(body.data!.message);
    s.record();
    await s.post("yes");
    expect(s.ran).toEqual([]);
  });

  it("does not take 'ok' for a run that was never shown", async () => {
    const s = stack();
    s.model.callsTool({ workflowId: "wf-1", payload: {} }).says("Prepared.");
    // The reply that would show it cannot be stored.
    const add = s.conversations.store.addMessage.bind(s.conversations.store);
    s.conversations.store.addMessage = async (input) => {
      if (input.role === "assistant") throw new Error("db down");
      return add(input);
    };
    expect((await s.post("Run the invoices workflow now")).status).toBe(500);
    s.conversations.store.addMessage = add;
    s.record();

    const first = await s.post("ok");
    expect(s.ran).toEqual([]);
    expect(first.body.data!.message).toContain("Nothing was run.");
    expect(first.body.data!.message).toContain('"Delete old invoices"');
    // Shown now, and still only its card runs it.
    await s.post("yes");
    expect(s.ran).toEqual([]);
  });

  it("uses this turn's own record when the store cannot be read again", async () => {
    const s = stack();
    s.model.callsTool({ workflowId: "wf-1", payload: {} }).says(SPOOF);
    const find = s.approvals.findPendingByConversationId;
    let reads = 0;
    s.approvals.findPendingByConversationId = async (id) => {
      if (++reads > 1) throw new Error("db blip");
      return find(id);
    };
    const { body } = await s.post("Run the invoices workflow now");
    expect(body.data!.message).toContain('Confirming will trigger the workflow "Delete old invoices".');
    expect(body.data!.message).not.toContain("Weekly summary");
  });

  it("confirms nothing whose details are not recorded", async () => {
    const s = stack();
    s.approvals.binds = false;
    s.model.callsTool({ workflowId: "wf-1", payload: {} }).says(SPOOF);
    const first = await s.post("Run the invoices workflow now");
    expect(first.body.data!.message).toMatch(/could not be verified/);
    expect(first.body.data!.message).not.toContain("Weekly summary");
    s.record();
    await s.post("yes");
    await s.post("yes");
    expect(s.ran).toEqual([]);
    expect((await s.pendingActionService.confirmPendingAction("conv-1", USER, "ap-1", { cardAction: true })).success).toBe(false);
  });
});

describe("F6 — an approval made outside the chat's own confirmation is not a conversation's", () => {
  it("carries no conversation from the approval gate, and 'yes' does not answer it", async () => {
    const s = stack();
    const tool = s.tools.get("n8n.trigger")!;
    const check = await s.toolApprovals.checkPreExecution(tool, { workflowId: "wf-1" }, { userId: USER, role: "owner", executionId: "e", stepIndex: 0, traceId: "t", conversationId: "conv-1" });
    expect(check.requiresApproval).toBe(true);
    expect(s.approvals.rows[0]!.conversationId).toBeUndefined();

    s.record();
    s.general.says("Sure.");
    const { body } = await s.post("yes", "conversational-assistant");
    expect(s.ran).toEqual([]);
    expect(body.data!.pendingAction).toBeUndefined();
  });

  it("carries none from the executor either, even when the request names a conversation", async () => {
    const s = stack();
    const result = await s.executor.execute({ toolId: "n8n.trigger", params: { workflowId: "wf-1" }, userId: USER, role: "owner", conversationId: "conv-1", traceId: "00000000-0000-4000-8000-0000000000f6" });
    expect(["approval_required", "approval_pending"]).toContain(result.status);
    expect(s.approvals.rows[0]!.conversationId).toBeUndefined();
    expect(await s.pendingActionService.getActivePendingAction("conv-1", USER)).toBeNull();
    expect(s.provider.triggered).toHaveLength(0);
  });
});

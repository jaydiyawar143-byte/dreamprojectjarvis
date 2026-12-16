// ---------------------------------------------------------------------------
// The chat failure that started this: a token whose role is `MEMBER`.
//
// `Orchestrator.selectAgent` asks `PermissionService` whether the caller may use
// each candidate agent. `ROLE_PERMISSIONS` is keyed by lowercase role literals,
// while a verified token can carry the database enum's casing. With no entry,
// every candidate was skipped — including the general assistant, which requires
// only "read" — and the turn died as `AGENT_ERROR: No available agents`.
//
// These tests use the real `PermissionService`, the real `Orchestrator`, the
// real agent, the real chat router and the real `ToolExecutor`; only the model
// provider, the conversation store and the approval manager are fakes. The role
// is cast because the runtime value is genuinely outside the union the type
// declares — that gap is the bug.
// ---------------------------------------------------------------------------

import { describe, it, expect } from "vitest";
import type {
  AICompletionResponse,
  AuditLogger,
  Conversation,
  ConversationMessage,
  IAIProvider,
  IApprovalManager,
  ITool,
  IToolExecutor,
  Role,
  SessionContext,
} from "@jarvis/core";

import { PermissionService } from "@jarvis/security";
import { AgentRegistry, ConversationalAssistant, Orchestrator } from "@jarvis/agents";
import { ToolExecutor } from "@jarvis/tools";

import { createChatRouter } from "../src/routes/chat.js";

const USER_ID = "user-role-case";
const TRACE_ID = "00000000-0000-0000-0000-00000000c0de";

/** The runtime role a verified token can carry, which the type does not admit. */
const tokenRole = (role: string) => role as unknown as Role;

function scriptedProvider(): IAIProvider {
  return {
    id: "scripted",
    name: "Scripted",
    defaultModel: "scripted-model",
    async complete(): Promise<AICompletionResponse> {
      return {
        message: { role: "assistant", content: "answered" },
        finishReason: "stop",
        model: "scripted-model",
      };
    },
    async listModels() {
      return [];
    },
    async isAvailable() {
      return true;
    },
  };
}

function buildOrchestrator(): Orchestrator {
  const registry = new AgentRegistry({ requirePolicy: true });
  registry.register(new ConversationalAssistant({ provider: scriptedProvider() }));

  const auditLogger = { log: async () => {}, query: async () => [] } as unknown as AuditLogger;
  const executor = {
    execute: async () => {
      throw new Error("no tool may run in this test");
    },
  } as unknown as IToolExecutor;

  return new Orchestrator(registry, executor, auditLogger, {
    permissionChecker: new PermissionService(),
  });
}

function session(role: string): SessionContext {
  return {
    auth: { userId: USER_ID, role: tokenRole(role), email: "role-case@example.com" },
    conversationId: "conv-role-case",
    traceId: TRACE_ID,
  };
}

describe("chat agent selection — role casing", () => {
  it("selects the General Agent for an uppercase MEMBER role", async () => {
    const response = await buildOrchestrator().process(
      { message: "hello", stream: false },
      session("MEMBER")
    );

    expect(response.success).toBe(true);
    expect(response.data?.agentId).toBe("conversational-assistant");
  });

  it("still refuses an unknown role rather than treating it as a member", async () => {
    const response = await buildOrchestrator().process(
      { message: "hello", stream: false },
      session("SUPERUSER")
    );

    expect(response.success).toBe(false);
    expect(response.error?.code).toBe("AGENT_ERROR");
  });
});

describe("POST /api/v1/chat — role casing", () => {
  it("answers a token carrying MEMBER instead of failing with No available agents", async () => {
    const conversations = new Map<string, Conversation>();
    const messages: ConversationMessage[] = [];
    const conversationRepo = {
      create: async (input: { userId: string }): Promise<Conversation> => {
        const conversation: Conversation = {
          id: `conv-${conversations.size + 1}`,
          title: null,
          userId: input.userId,
          agentId: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        conversations.set(conversation.id, conversation);
        return conversation;
      },
      findByIdAndUserId: async () => null,
      getMessages: async () => [],
      addMessage: async (input: { role: string; content: string }) => {
        const message = {
          id: `m${messages.length}`,
          role: input.role,
          content: input.content,
          createdAt: new Date().toISOString(),
        } as ConversationMessage;
        messages.push(message);
        return message;
      },
    };

    const router = createChatRouter({
      tokenService: {
        verifyAccessToken: () => ({ userId: USER_ID, role: "MEMBER", email: "role-case@example.com" }),
      },
      orchestrator: buildOrchestrator(),
      conversationRepo,
      auditLogger: { log: async () => {} },
    } as never);

    const response = await postChat(router, "hello");

    expect(response.status).toBe(200);
    expect((response.body as { success?: boolean }).success).toBe(true);
    expect((response.body as { data?: { agentId?: string } }).data?.agentId).toBe(
      "conversational-assistant"
    );
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  });
});

describe("ToolExecutor — role casing and audit", () => {
  it("executes for an uppercase MEMBER and writes its tool.execute audit row", async () => {
    const tool: ITool = {
      id: "task.list",
      name: "task.list",
      description: "List the caller's tasks",
      category: "system",
      risk: "READ_ONLY",
      parameters: [],
      requiresApproval: false,
      requiredPermissions: ["read"],
      version: "1.0.0",
      enabled: true,
      validate: () => true,
      execute: async () => ({ success: true, data: { tasks: [] } }),
    };

    const auditRows: Array<Record<string, unknown>> = [];
    const auditLogger = {
      log: async (entry: Record<string, unknown>) => {
        auditRows.push(entry);
      },
    } as unknown as AuditLogger;

    const approvalManager = {
      requestApproval: async () => {
        throw new Error("a read tool needs no approval");
      },
      findExistingForTool: async () => null,
    } as unknown as IApprovalManager;

    const executor = new ToolExecutor(
      { get: (id) => (id === tool.id ? tool : undefined) },
      new PermissionService(),
      approvalManager,
      auditLogger
    );

    const result = await executor.execute({
      toolId: tool.id,
      params: {},
      userId: USER_ID,
      role: tokenRole("MEMBER"),
      agentId: "conversational-assistant",
      traceId: TRACE_ID,
    });

    expect(result.status).toBe("completed");
    expect(result.result?.success).toBe(true);

    expect(auditRows).toHaveLength(1);
    const row = auditRows[0]!;
    expect(row.action).toBe("tool.execute");
    expect(row.result).toBe("success");
    expect(row.toolId).toBe("task.list");
    expect(row.agentId).toBe("conversational-assistant");
    expect(row.userId).toBe(USER_ID);
    expect(row.traceId).toBe(TRACE_ID);
    expect((row.metadata as Record<string, unknown>).executionId).toBe(result.executionId);
  });
});

/** POST /api/v1/chat through the real router; resolves when it answers. */
function postChat(
  router: ReturnType<typeof createChatRouter>,
  message: string
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve) => {
    const headers: Record<string, string> = { authorization: "Bearer test-token" };
    const req = {
      method: "POST",
      path: "/",
      url: "/",
      headers,
      body: { message },
      params: {},
      query: {},
      ip: "127.0.0.1",
      get: (name: string) => headers[name.toLowerCase()],
    } as never;
    const res = {
      statusCode: 200,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(body: unknown) {
        resolve({ status: this.statusCode, body });
        return this;
      },
      setHeader() {
        return this;
      },
    };
    const layer = (
      router as unknown as {
        stack: Array<{
          route?: {
            path: string;
            methods: Record<string, boolean>;
            stack: Array<{ handle: (...args: unknown[]) => void }>;
          };
        }>;
      }
    ).stack.find((l) => l.route?.path === "/" && l.route.methods.post);
    const handlers = layer!.route!.stack.map((s) => s.handle);
    let index = 0;
    const next = () => {
      if (index < handlers.length) handlers[index++]!(req, res, next);
    };
    next();
  });
}

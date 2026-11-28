// ---------------------------------------------------------------------------
// UEE-4.2B — the two confirmation paths report a workflow trigger from the run
// JARVIS recorded: pending while it waits, uncertain once it timed out, and a
// success only when a signed callback confirmed it. The real chat and
// pending-actions routers, a faked executor, the in-memory run store.
// ---------------------------------------------------------------------------

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Conversation, ConversationMessage, ConversationStorePort, IOrchestrator, PendingAction, ToolExecutionResult } from "@jarvis/core";
import { InMemoryN8nRepository } from "@jarvis/tools";
import { createChatRouter, type ChatRouterDeps } from "../src/routes/chat.js";
import { createPendingActionsRouter } from "../src/routes/pending-actions.js";

const http = globalThis.fetch.bind(globalThis);
const USER = "user-1";
const tokenService = {
  verifyAccessToken: (token: string) => {
    const userId = token.replace(/^tok-/, "");
    return userId ? { userId, role: "owner", email: `${userId}@test.local` } : null;
  },
};

function conversationStore(): ConversationStorePort {
  const conversations = new Map<string, Conversation>();
  const messages = new Map<string, ConversationMessage[]>();
  let seq = 0;
  return {
    async create(input) {
      const id = `conv-${++seq}`;
      const at = new Date().toISOString();
      conversations.set(id, { id, title: input.title ?? null, userId: input.userId, agentId: input.agentId ?? null, createdAt: at, updatedAt: at });
      return conversations.get(id)!;
    },
    async findByIdAndUserId(id, userId) {
      const found = conversations.get(id);
      return found && found.userId === userId ? found : null;
    },
    async getMessages(id) {
      return [...(messages.get(id) ?? [])];
    },
    async addMessage(input) {
      const message = { id: `msg-${++seq}`, role: input.role, content: input.content, metadata: input.metadata, createdAt: new Date().toISOString() } as ConversationMessage;
      messages.set(input.conversationId, [...(messages.get(input.conversationId) ?? []), message]);
      return message;
    },
  };
}

let server: Server;
let base = "";
let store: ConversationStorePort;
let runs: InMemoryN8nRepository | undefined;
let current: PendingAction | null = null;
let conversationId = "";
const triggerResult = (runId = "run-1"): ToolExecutionResult =>
  ({
    executionId: "exec-1",
    toolId: "n8n.trigger",
    status: "completed",
    startedAt: new Date(),
    result: { success: true, data: { action: "n8n_trigger", status: "TRIGGERED", executionId: runId }, metadata: { workflowRunId: runId, toolId: "n8n.trigger" } },
  }) as ToolExecutionResult;
const executor = { execute: vi.fn(async () => triggerResult()) };
const pendingService = {
  getActivePendingAction: vi.fn(async () => current),
  getWaitingWorkflowRun: vi.fn(async () => (current?.toolId === "n8n.trigger" ? current : null)),
  buildPendingActionMessage: vi.fn(() => "A workflow run is waiting."),
  confirmPendingAction: vi.fn(async () => ({ success: true, message: "Confirmed.", pendingAction: { ...current!, state: "CONFIRMED" } })),
  rejectPendingAction: vi.fn(),
  modifyPendingAction: vi.fn(),
  createPendingAction: vi.fn(),
};

beforeAll(() => {
  const app = express();
  app.use(express.json());
  const chatDeps = (): ChatRouterDeps => ({
    tokenService: tokenService as never,
    conversationRepo: store,
    orchestrator: { process: vi.fn() } as unknown as IOrchestrator,
    executor: executor as never,
    pendingActionService: pendingService as never,
    googleWrites: null,
    ...(runs ? { workflowRuns: runs } : {}),
    auditLogger: { log: async () => undefined },
  });
  app.use("/chat", (req, res, next) => createChatRouter(chatDeps())(req, res, next));
  app.use("/pending-actions", (req, res, next) =>
    createPendingActionsRouter({
      tokenService,
      pendingActionService: pendingService,
      executor,
      toolRegistry: { get: (id: string) => ({ id }) },
      googleWrites: null,
      ...(runs ? { workflowRuns: runs } : {}),
      auditLogger: { log: async () => undefined },
    } as never)(req, res, next)
  );
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

beforeEach(async () => {
  store = conversationStore();
  conversationId = (await store.create({ userId: USER, title: "t" })).id;
  runs = new InMemoryN8nRepository();
  executor.execute.mockClear();
});

function seed(status: string, userId = USER) {
  runs!.executions.push({
    id: "run-1",
    userId,
    workflowId: "wf-1",
    idempotencyKey: "internal-key",
    remoteExecutionId: "remote-secret-id",
    status,
    payloadHash: "h".repeat(64),
    callbackEventId: null,
    resultSummary: "internal summary",
    errorCode: null,
    traceId: "trace",
    triggeredAt: new Date(),
    completedAt: null,
    transmittedAt: new Date(),
    timedOutAt: null,
    toolExecutionId: "tool-exec-internal",
  } as never);
}

async function post(path: string, body: unknown) {
  const res = await http(`${base}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer tok-${USER}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any>, raw: "" };
}

async function confirmBoth() {
  const action = (): PendingAction => ({
    id: "pa-1",
    conversationId,
    userId: USER,
    toolId: "n8n.trigger",
    action: "n8n.trigger",
    params: { workflowId: "wf-1" },
    riskLevel: "EXTERNAL_SIDE_EFFECT",
    state: "WAITING_CONFIRMATION",
    approvalId: "apr-1",
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    createdAt: new Date().toISOString(),
    n8nRun: { workflowName: "Daily report", workflowId: "wf-1", version: "v1", connection: "0123456789ab", payloadFields: [] },
  });
  // A3 — a typed "yes" confirms no workflow run: it executes nothing.
  current = action();
  const executed = executor.execute.mock.calls.length;
  const chat = await post("/chat", { message: "yes", conversationId });
  expect(chat.body.data.message).toContain("Nothing was run.");
  expect(executor.execute.mock.calls.length).toBe(executed);
  current = action();
  const button = await post("/pending-actions/pa-1/confirm", { conversationId });
  return { chat, button };
}

const SUCCESS_CLAIM = /executed successfully|completed successfully/i;
const INTERNALS = ["run-1", "internal-key", "remote-secret-id", "internal summary", "tool-exec-internal", "workflowRunId"];

describe("a confirmed workflow trigger is reported from the run JARVIS recorded", () => {
  it.each([
    ["TRIGGERED", "pending", /not been confirmed/],
    ["TIMED_OUT", "uncertain", /cannot tell/],
    ["FAILED", "failed", /did not report success|failed/],
  ])("run %s → %s, never a success", async (runStatus, state, wording) => {
    seed(runStatus);
    const { button } = await confirmBoth();

    expect(button.body.data.executionReport.message).not.toMatch(SUCCESS_CLAIM);
    expect(button.body.data.executionReport.message).toMatch(wording);
    expect(button.body.data).toMatchObject({ executionState: state, executionVerified: false });
    expect(button.body.data.executionReport).toMatchObject({ state, allSucceeded: false });
  });

  it("SUCCEEDED from a signed callback is the only confirmed success", async () => {
    seed("SUCCEEDED");
    const { button } = await confirmBoth();
    expect(button.body.data).toMatchObject({ executionState: "succeeded", executionVerified: true });
  });

  it("a late callback changes what the next confirmation of the same kind reports", async () => {
    seed("TIMED_OUT");
    expect((await confirmBoth()).button.body.data.executionState).toBe("uncertain");
    runs!.executions[0]!.status = "SUCCEEDED";
    expect((await confirmBoth()).button.body.data.executionState).toBe("succeeded");
  });

  it("without a reader, or without a record, or with another account's run: pending — never success", async () => {
    // No record.
    expect((await confirmBoth()).button.body.data.executionState).toBe("pending");
    // Another account's run with the same id.
    seed("SUCCEEDED", "user-2");
    const other = await confirmBoth();
    expect(other.button.body.data.executionState).toBe("pending");
    // No reader (n8n not configured).
    runs = undefined;
    const bare = await confirmBoth();
    expect(bare.button.body.data.executionState).toBe("pending");
  });

  it("a reader that fails is no confirmation, and does not fail the confirmation", async () => {
    seed("SUCCEEDED");
    runs!.findRun = async () => {
      throw new Error("db down");
    };
    const { chat, button } = await confirmBoth();
    expect(chat.status).toBe(200);
    expect(button.status).toBe(200);
    expect(button.body.data.executionState).toBe("pending");
  });
});

describe("nothing internal reaches the customer-facing response", () => {
  it("exposes no run id, key, remote id, summary or executor id on either path", async () => {
    seed("TIMED_OUT");
    const { chat, button } = await confirmBoth();
    for (const body of [chat.body, button.body]) {
      const text = JSON.stringify(body);
      for (const internal of INTERNALS) expect(text).not.toContain(internal);
    }
    expect(button.body.data.executionResult.result?.metadata).toBeUndefined();
  });
});

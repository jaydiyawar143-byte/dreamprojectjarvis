// ---------------------------------------------------------------------------
// P0 — the chat route's deadline, its cancellation, and its failure line.
//
// The route used to await the orchestrator with no bound: a dependency that
// never answered produced a request that never finished, a browser that gave up
// produced a turn that kept running, and a failure produced a message with no
// trace an operator could follow. These tests pin the three replacements at the
// HTTP boundary — 504 CHAT_TIMEOUT, a client close that stops the turn, and one
// structured line carrying the same trace id as the response — plus the
// ordinary turn still answering 200.
// ---------------------------------------------------------------------------

import { describe, it, expect } from "vitest";
import type {
  IOrchestrator,
  JarvisRequest,
  JarvisResponse,
  SessionContext,
} from "@jarvis/core";
import type { TokenService } from "@jarvis/security";
import { createChatRouter } from "../src/routes/chat.js";
import { createOperationalLog, type OperationalLog } from "../src/services/observability/index.js";

function createMockTokenService(): TokenService {
  const tokens = new Map<string, { userId: string; role: string; email: string }>();
  return {
    generateAccessToken(payload: { userId: string; role: string; email: string }): string {
      const token = `mock-token-${payload.userId}-${Date.now()}-${Math.random()}`;
      tokens.set(token, payload);
      return token;
    },
    generateRefreshToken(): string {
      return "mock-refresh-token";
    },
    verifyAccessToken(token: string) {
      return tokens.get(token) ?? null;
    },
    hashToken(token: string): string {
      return `hash-${token}`;
    },
    getRefreshTokenExpiry(): Date {
      return new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    },
  } as TokenService;
}

/** The smallest conversation store the route's normal flow touches. */
function createStore() {
  const messages: Array<Record<string, unknown>> = [];
  return {
    messages,
    async create(input: { userId: string; title?: string | null; agentId?: string | null }) {
      return {
        id: `conv-${Math.random().toString(36).slice(2, 10)}`,
        title: input.title ?? null,
        userId: input.userId,
        agentId: input.agentId ?? null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
    },
    async findById() {
      return null;
    },
    async findByIdAndUserId() {
      return null;
    },
    async addMessage(input: Record<string, unknown>) {
      messages.push(input);
      return {
        id: `msg-${Math.random().toString(36).slice(2, 10)}`,
        role: input.role,
        content: input.content,
        metadata: input.metadata,
        createdAt: new Date().toISOString(),
      };
    },
    async getMessages() {
      return [];
    },
    async listByUserId() {
      return [];
    },
    async delete() {
      return false;
    },
  };
}

interface MockResponse {
  _status: number;
  _body: unknown;
  writableEnded: boolean;
  status(code: number): MockResponse;
  json(data: unknown): MockResponse;
  setHeader(name: string, value: string): MockResponse;
  once(event: string, listener: () => void): MockResponse;
  off(event: string, listener: () => void): MockResponse;
  emit(event: string): void;
}

function createMockResponse(): MockResponse {
  const listeners = new Map<string, Array<() => void>>();
  const res: MockResponse = {
    _status: 200,
    _body: null as unknown,
    writableEnded: false,
    status(code: number) {
      res._status = code;
      return res;
    },
    json(data: unknown) {
      res._body = data;
      res.writableEnded = true;
      return res;
    },
    setHeader() {
      return res;
    },
    once(event: string, listener: () => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
      return res;
    },
    off(event: string, listener: () => void) {
      listeners.set(
        event,
        (listeners.get(event) ?? []).filter((candidate) => candidate !== listener)
      );
      return res;
    },
    emit(event: string) {
      for (const listener of [...(listeners.get(event) ?? [])]) listener();
    },
  };
  return res;
}

/** Start a request and return the mock response without waiting for it. */
function startRequest(
  router: ReturnType<typeof createChatRouter>,
  options: { token: string; message: string }
): MockResponse {
  const res = createMockResponse();
  const req = {
    method: "POST",
    path: "/",
    url: "/",
    headers: { authorization: `Bearer ${options.token}` },
    body: { message: options.message },
    params: {},
    query: {},
    ip: "127.0.0.1",
    get(header: string) {
      return header.toLowerCase() === "authorization"
        ? `Bearer ${options.token}`
        : undefined;
    },
  } as any;

  const layer = ((router as any).stack ?? []).find(
    (candidate: any) => candidate.route && candidate.route.path === "/" && candidate.route.methods.post
  );
  if (!layer) throw new Error("The chat route was not mounted");

  const handlers = layer.route.stack.map((entry: any) => entry.handle);
  let index = 0;
  const next = () => {
    if (index < handlers.length) handlers[index++](req, res, next);
  };
  next();
  return res;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error("The route did not answer within the test's own bound");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function captureLog(): { log: OperationalLog; records: () => Array<Record<string, unknown>> } {
  const lines: string[] = [];
  const log = createOperationalLog({
    service: "jarvis-api-test",
    write: (line) => lines.push(line),
    now: () => new Date("2026-11-18T00:00:00.000Z"),
  });
  return { log, records: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>) };
}

function buildRouter(
  orchestrator: IOrchestrator,
  overrides: {
    log?: OperationalLog;
    chatTimeoutMs?: number;
    conversationRepo?: ReturnType<typeof createStore>;
  } = {}
) {
  const tokenService = createMockTokenService();
  const router = createChatRouter({
    tokenService,
    orchestrator,
    conversationRepo: (overrides.conversationRepo ?? createStore()) as never,
    executor: {
      async execute(): Promise<never> {
        throw new Error("The executor was not expected to run");
      },
    },
    googleWrites: null,
    ...(overrides.log ? { log: overrides.log } : {}),
    ...(overrides.chatTimeoutMs !== undefined ? { chatTimeoutMs: overrides.chatTimeoutMs } : {}),
  });
  const token = tokenService.generateAccessToken({
    userId: "user-p0",
    role: "member",
    email: "p0@example.com",
  });
  return { router, token };
}

describe("P0 — the chat route's bounded turn", () => {
  it("answers 504 CHAT_TIMEOUT when the turn outlives the route's deadline, and stops it", async () => {
    const { log, records } = captureLog();
    const seen: { signal?: AbortSignal } = {};

    const orchestrator: IOrchestrator = {
      async process(
        _request: JarvisRequest,
        _context: SessionContext,
        options?: { signal?: AbortSignal }
      ): Promise<JarvisResponse> {
        seen.signal = options?.signal;
        return new Promise<JarvisResponse>(() => {});
      },
    };

    const { router, token } = buildRouter(orchestrator, { log, chatTimeoutMs: 1_000 });
    const res = startRequest(router, { token, message: "Please think about this forever" });

    await waitFor(() => res._body !== null);

    const body = res._body as any;
    expect(res._status).toBe(504);
    expect(body.success).toBe(false);
    expect(body.error.code).toBe("CHAT_TIMEOUT");
    // A sentence a person can act on, carrying nothing about the internals.
    expect(body.error.message).toContain("took too long");
    expect(JSON.stringify(body.error)).not.toContain("orchestrator");

    // The bound ENDED the turn: the orchestrator was handed a signal and it
    // fired, rather than merely no longer being awaited.
    expect(seen.signal?.aborted).toBe(true);

    // One line, the same trace id the response carries, no prose.
    const timedOut = records().filter((record) => record.event === "chat_turn_timed_out");
    expect(timedOut).toHaveLength(1);
    expect(timedOut[0]).toMatchObject({
      traceId: body.traceId,
      operation: "chat.turn",
      component: "chat",
      timeoutMs: 1_000,
      status: 504,
      errorClass: "CHAT_TIMEOUT",
    });
    expect(JSON.stringify(timedOut[0])).not.toContain("Please think");
  });

  it("stops the turn and answers nothing when the client leaves", async () => {
    const { log, records } = captureLog();
    const seen: { signal?: AbortSignal } = {};

    const orchestrator: IOrchestrator = {
      async process(
        _request: JarvisRequest,
        _context: SessionContext,
        options?: { signal?: AbortSignal }
      ): Promise<JarvisResponse> {
        seen.signal = options?.signal;
        return new Promise<JarvisResponse>(() => {});
      },
    };

    const { router, token } = buildRouter(orchestrator, { log, chatTimeoutMs: 60_000 });
    const res = startRequest(router, { token, message: "Hello" });

    await waitFor(() => seen.signal !== undefined);
    res.emit("close");

    await waitFor(() => seen.signal?.aborted === true);

    // Give the route a beat to (incorrectly) write something, then prove it did not.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(res._body).toBeNull();

    // Cancellation is not a failure: no error line, only the debug one.
    const events = records().map((record) => record.event);
    expect(events).toContain("chat_turn_cancelled");
    expect(events).not.toContain("chat_turn_failed");
  });

  it("answers an ordinary chat normally", async () => {
    const { log, records } = captureLog();

    const orchestrator: IOrchestrator = {
      async process(
        _request: JarvisRequest,
        context: SessionContext
      ): Promise<JarvisResponse> {
        return {
          success: true,
          data: {
            message: "Hello — how can I help?",
            conversationId: context.conversationId ?? "",
            agentId: context.agentId,
          },
          traceId: context.traceId,
          timestamp: new Date().toISOString(),
        };
      },
    };

    const { router, token } = buildRouter(orchestrator, { log, chatTimeoutMs: 5_000 });
    const res = startRequest(router, { token, message: "Hello" });

    await waitFor(() => res._body !== null);

    expect(res._status).toBe(200);
    expect((res._body as any).data.message).toBe("Hello — how can I help?");
    // A successful turn writes no failure line.
    expect(records().filter((record) => record.event === "chat_turn_failed")).toHaveLength(0);
  });

  it("persists one clear message for an incomplete turn, but no ordinary failure message", async () => {
    const { log } = captureLog();
    const conversationRepo = createStore();
    const message =
      "I stopped before final verification because this turn reached its five-round limit. I have not verified that every requested action completed.";
    const orchestrator: IOrchestrator = {
      async process(
        _request: JarvisRequest,
        context: SessionContext
      ): Promise<JarvisResponse> {
        return {
          success: false,
          data: {
            message,
            conversationId: context.conversationId ?? "",
            agentId: context.agentId,
            metadata: { incompleteTurn: true, reason: "DEPTH_LIMIT" },
          },
          error: { code: "INTERNAL_ERROR", message: "Turn stopped before final verification" },
          traceId: context.traceId,
          timestamp: new Date().toISOString(),
        };
      },
    };

    const { router, token } = buildRouter(orchestrator, { log, conversationRepo });
    const res = startRequest(router, { token, message: "Hello" });
    await waitFor(() => res._body !== null);

    const body = res._body as any;
    expect(res._status).toBe(500);
    expect(body.data.message).toBe(message);
    const assistant = conversationRepo.messages.filter((m) => m.role === "assistant");
    expect(assistant).toHaveLength(1);
    expect(assistant[0]).toMatchObject({
      role: "assistant",
      content: message,
      metadata: { traceId: body.traceId },
    });
    expect((assistant[0]!.metadata as any).model).toMatchObject({
      incompleteTurn: true,
      reason: "DEPTH_LIMIT",
    });
  });

  it("classifies an unexpected error, keeps the message generic, and leaks nothing into the log", async () => {
    const { log, records } = captureLog();

    const orchestrator: IOrchestrator = {
      async process(): Promise<JarvisResponse> {
        throw new Error("upstream rejected key sk-live-SECRET123 for prompt='my private question'");
      },
    };

    const { router, token } = buildRouter(orchestrator, { log, chatTimeoutMs: 5_000 });
    const res = startRequest(router, { token, message: "Hello" });

    await waitFor(() => res._body !== null);

    const body = res._body as any;
    expect(res._status).toBe(500);
    expect(body.error.code).toBe("INTERNAL_ERROR");
    expect(body.error.message).toBe("Internal server error");

    const failed = records().find((record) => record.event === "chat_turn_failed");
    expect(failed).toMatchObject({
      traceId: body.traceId,
      operation: "chat.turn",
      errorClass: "unexpected",
    });
    // The diagnostic and the response neither carry the thrown message nor the
    // credential inside it.
    const serialised = JSON.stringify({ body, failed });
    expect(serialised).not.toContain("sk-live-SECRET123");
    expect(serialised).not.toContain("my private question");
    expect(serialised).not.toContain("upstream rejected");
  });
});

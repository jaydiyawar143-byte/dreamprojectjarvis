// ---------------------------------------------------------------------------
// The requests the adapter sends to Claude Opus 5.5 / Claude Sonnet 5.5, and
// what it makes of the replies. One real ClaudeAdapter, with the real SDK,
// against a local upstream it reaches through ANTHROPIC_BASE_URL — the body
// and headers asserted are the ones that would go to the API.
//
//   - the default model is claude-opus-5-5; listModels names the 5.5 models
//   - temperature is never sent (2026-10-21 and these models reject it)
//   - tool_choice is only ever `auto` or `none` (a forced choice is a 400):
//     a tool named by the caller is offered alone, with `auto`
//   - server-side refusal fallback is requested on every call
//   - stop_reason "refusal" becomes finishReason "content_filter"
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { AIToolDefinition } from "@jarvis/core";

import { ClaudeAdapter, CLAUDE_MODELS, DEFAULT_CLAUDE_MODEL } from "../src/claude-adapter.js";
import { convertResponse, convertToolChoice, forcedToolName } from "../src/message-converter.js";

const FAKE_KEY = "sk-ant-test-5-5-not-a-real-key";

const TOOLS: AIToolDefinition[] = [
  { name: "lookup", description: "Look something up", parameters: { type: "object", properties: {} } },
  { name: "notify", description: "Send a notification", parameters: { type: "object", properties: {} } },
];

function message(overrides: Record<string, unknown> = {}) {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content: [{ type: "text", text: "Hello" }],
    stop_reason: "end_turn",
    stop_details: null,
    usage: { input_tokens: 10, output_tokens: 5 },
    ...overrides,
  };
}

describe("Claude 5.5 — the request the adapter sends", () => {
  let server: Server;
  let reply: Record<string, unknown> = message();
  const seen: Array<{ path: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }> = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        seen.push({
          path: req.url ?? "",
          headers: req.headers,
          body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"),
        });
        res.writeHead(200, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify(reply));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    seen.length = 0;
    reply = message();
  });

  function adapter(config: { defaultModel?: string } = {}): ClaudeAdapter {
    vi.stubEnv("ANTHROPIC_BASE_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    vi.stubEnv("CLAUDE_DEFAULT_MODEL", "");
    return new ClaudeAdapter({ apiKey: FAKE_KEY, maxRetries: 0, timeoutMs: 2000, ...config });
  }

  it("defaults to claude-opus-5-5 and lists only the 5.5 models", async () => {
    const claude = adapter();
    expect(DEFAULT_CLAUDE_MODEL).toBe("claude-opus-5-5");
    expect(claude.defaultModel).toBe("claude-opus-5-5");
    expect(await claude.listModels()).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
    expect(CLAUDE_MODELS).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);

    await claude.complete({ messages: [{ role: "user", content: "Hi" }] });
    expect(seen[0].body.model).toBe("claude-opus-5-5");
  });

  it("sends the model a request names, e.g. claude-sonnet-5-5", async () => {
    await adapter().complete({ model: "claude-sonnet-5-5", messages: [{ role: "user", content: "Hi" }] });
    expect(seen[0].body.model).toBe("claude-sonnet-5-5");
  });

  it("never sends temperature, even when the caller set one", async () => {
    await adapter().complete({ temperature: 0.2, messages: [{ role: "user", content: "Hi" }] });
    expect(seen[0].body).not.toHaveProperty("temperature");
    expect(seen[0].body).not.toHaveProperty("top_p");
    expect(seen[0].body).not.toHaveProperty("top_k");
  });

  it("asks for server-side refusal fallback on the beta Messages endpoint", async () => {
    await adapter().complete({ messages: [{ role: "user", content: "Hi" }] });
    expect(seen[0].path).toContain("/v1/messages");
    expect(seen[0].body.fallbacks).toBe("default");
    expect(String(seen[0].headers["anthropic-beta"])).toContain("server-side-fallback-2026-07-01");
    expect(seen[0].body).not.toHaveProperty("betas");
  });

  it("sends the API key as a bearer token, never in the body", async () => {
    await adapter().complete({ messages: [{ role: "user", content: "Hi" }] });
    expect(seen[0].headers.authorization).toBe(`Bearer ${FAKE_KEY}`);
    expect(JSON.stringify(seen[0].body)).not.toContain(FAKE_KEY);
  });

  it("sends tool_choice auto with every tool when the caller says auto", async () => {
    await adapter().complete({ messages: [{ role: "user", content: "Hi" }], tools: TOOLS, toolChoice: "auto" });
    expect(seen[0].body.tool_choice).toEqual({ type: "auto" });
    expect((seen[0].body.tools as Array<{ name: string }>).map((t) => t.name)).toEqual(["lookup", "notify"]);
  });

  it("sends tool_choice none when the caller says none", async () => {
    await adapter().complete({ messages: [{ role: "user", content: "Hi" }], tools: TOOLS, toolChoice: "none" });
    expect(seen[0].body.tool_choice).toEqual({ type: "none" });
  });

  it("never forces a tool: a named tool is offered alone, with auto", async () => {
    await adapter().complete({
      messages: [{ role: "user", content: "Hi" }],
      tools: TOOLS,
      toolChoice: { type: "function", function: { name: "notify" } },
    });
    expect(seen[0].body.tool_choice).toEqual({ type: "auto" });
    expect((seen[0].body.tools as Array<{ name: string }>).map((t) => t.name)).toEqual(["notify"]);
  });

  it("offers every tool when the named tool is not among them", async () => {
    await adapter().complete({
      messages: [{ role: "user", content: "Hi" }],
      tools: TOOLS,
      toolChoice: { type: "function", function: { name: "missing" } },
    });
    expect(seen[0].body.tool_choice).toEqual({ type: "auto" });
    expect((seen[0].body.tools as unknown[]).length).toBe(2);
  });

  it("reports a refusal as content_filter, not as an answer", async () => {
    reply = message({
      content: [],
      stop_reason: "refusal",
      stop_details: { type: "refusal", category: "cyber", explanation: "declined" },
    });
    const response = await adapter().complete({ messages: [{ role: "user", content: "Hi" }] });
    expect(response.finishReason).toBe("content_filter");
    expect(response.message.content).toBeNull();
  });

  it("reads text and tool calls past thinking and fallback blocks", async () => {
    reply = message({
      model: "claude-opus-5",
      content: [
        { type: "thinking", thinking: "", signature: "sig" },
        { type: "fallback", from: { model: "claude-opus-5-5" }, to: { model: "claude-opus-5" } },
        { type: "text", text: "Done" },
        { type: "tool_use", id: "tu_1", name: "lookup", input: { q: "x" } },
      ],
      stop_reason: "tool_use",
    });
    const response = await adapter().complete({ messages: [{ role: "user", content: "Hi" }], tools: TOOLS });
    expect(response.message.content).toBe("Done");
    expect(response.message.toolCalls).toEqual([{ id: "tu_1", name: "lookup", arguments: { q: "x" } }]);
    expect(response.finishReason).toBe("tool_calls");
    expect(response.model).toBe("claude-opus-5");
  });
});

describe("Claude 5.5 — converter rules", () => {
  it("maps tool_choice to auto or none only", () => {
    expect(convertToolChoice("auto")).toEqual({ type: "auto" });
    expect(convertToolChoice("none")).toEqual({ type: "none" });
    expect(convertToolChoice({ type: "function", function: { name: "x" } })).toEqual({ type: "auto" });
  });

  it("names the forced tool only for a function choice", () => {
    expect(forcedToolName({ type: "function", function: { name: "x" } })).toBe("x");
    expect(forcedToolName("auto")).toBeUndefined();
    expect(forcedToolName("none")).toBeUndefined();
    expect(forcedToolName(undefined)).toBeUndefined();
  });

  it("maps a context-window stop to length", () => {
    const response = convertResponse({
      id: "m",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-5-5",
      content: [{ type: "text", text: "partial" }],
      stop_reason: "model_context_window_exceeded",
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    expect(response.finishReason).toBe("length");
  });
});

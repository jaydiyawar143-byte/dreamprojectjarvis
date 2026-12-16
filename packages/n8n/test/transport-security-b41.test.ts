// ---------------------------------------------------------------------------
// n8n Phase B.4-1 — transport security.
//
// Real HTTP over 127.0.0.1: servers this file starts stand in for n8n and for a
// redirect target, so what is asserted is what actually went over the wire, not
// what a stubbed `fetch` was handed. No n8n instance and no .env file is used.
// ---------------------------------------------------------------------------

import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { readdirSync, readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createN8nConfig, createN8nConfigFromEnv } from "../src/config.js";
import { createN8nApiClient } from "../src/api-client.js";
import { N8nRequestError } from "../src/client.js";
import { createN8nProvider } from "../src/provider.js";
import { createN8nLibraryPageSource } from "../src/library-source.js";
import { readBoundedText, N8N_MAX_API_RESPONSE_BYTES, N8N_MAX_WEBHOOK_RESPONSE_BYTES } from "../src/bounded-body.js";
import { createN8nMcpConfig, createN8nMcpConfigFromEnv } from "../src/mcp-config.js";
import { createN8nSandboxConfig, createN8nSandboxConfigFromEnv } from "../src/sandbox-config.js";
import { createN8nSandboxClient } from "../src/sandbox-client.js";

const API_KEY = "B41-API-KEY-VALUE-abcdef123456";
const CALLBACK_SECRET = "B41-CALLBACK-SECRET-VALUE-654321";
const correlation = { executionId: "exec-1", traceId: "trace-1" };

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

type Handler = (seen: Seen, res: ServerResponse) => void;

function startServer(): Promise<{ server: Server; url: string; seen: Seen[]; handle: { with: Handler } }> {
  const seen: Seen[] = [];
  const handle: { with: Handler } = { with: (_s, res) => res.end("{}") };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const entry = { method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString() };
      seen.push(entry);
      handle.with(entry, res);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, handle }));
  });
}

let n8n: Awaited<ReturnType<typeof startServer>>;
let elsewhere: Awaited<ReturnType<typeof startServer>>;

beforeAll(async () => {
  n8n = await startServer();
  elsewhere = await startServer();
});
afterAll(() => {
  for (const s of [n8n, elsewhere]) {
    s.server.closeAllConnections();
    s.server.close();
  }
});
beforeEach(() => {
  for (const s of [n8n, elsewhere]) {
    s.seen.length = 0;
    s.handle.with = (_seen, res) => res.end(JSON.stringify({ data: [] }));
  }
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const config = (over: Record<string, unknown> = {}) =>
  createN8nConfig({ baseUrl: n8n.url, apiKey: API_KEY, callbackSecret: CALLBACK_SECRET, timeoutMs: 5000, ...over });
const provider = (over: Record<string, unknown> = {}) => createN8nProvider({ config: config(over) });
const trigger = (payload: Record<string, unknown> = { a: 1 }) => provider().triggerWorkflow("hook-1", payload, correlation);
const failureOf = async (run: Promise<unknown>) => {
  try {
    await run;
  } catch (err) {
    expect(err).toBeInstanceOf(N8nRequestError);
    return (err as N8nRequestError).classified;
  }
  throw new Error("the trigger should have failed");
};

// --- A ---------------------------------------------------------------------

describe("A — a webhook request carries no n8n credential", () => {
  it("sends the payload and correlation ids, and neither secret anywhere", async () => {
    n8n.handle.with = (_s, res) => res.end(JSON.stringify({ executionId: "n8n-9" }));
    const result = await trigger({ invoice: 7 });
    expect(result.remoteExecutionId).toBe("n8n-9");

    const [seen] = n8n.seen;
    expect(seen!.method).toBe("POST");
    expect(seen!.url).toBe("/webhook/hook-1");
    expect(seen!.headers["x-n8n-api-key"]).toBeUndefined();
    expect(seen!.headers.authorization).toBeUndefined();
    expect(seen!.headers.cookie).toBeUndefined();
    expect(seen!.headers["content-type"]).toBe("application/json");
    expect(seen!.headers["x-jarvis-execution-id"]).toBe("exec-1");
    expect(seen!.headers["x-jarvis-trace-id"]).toBe("trace-1");
    expect(JSON.parse(seen!.body)).toEqual({ invoice: 7, jarvisExecutionId: "exec-1", jarvisTraceId: "trace-1" });
    const wire = `${seen!.url}\n${JSON.stringify(seen!.headers)}\n${seen!.body}`;
    expect(wire).not.toContain(API_KEY);
    expect(wire).not.toContain(CALLBACK_SECRET);
  });

  it("still authenticates every REST read with the key, in the header only", async () => {
    n8n.handle.with = (s, res) =>
      res.end(JSON.stringify(s.url.startsWith("/api/v1/workflows/") ? { id: "wf1", versionId: "v1", nodes: [] } : { data: [] }));
    const api = createN8nApiClient(config());
    await api.listWorkflows();
    await api.checkConnection();
    await api.listExecutions();
    await api.getWorkflowTriggerTarget("wf1");
    expect(n8n.seen).toHaveLength(4);
    for (const seen of n8n.seen) {
      expect(seen.headers["x-n8n-api-key"], seen.url).toBe(API_KEY);
      expect(seen.url).not.toContain(API_KEY);
    }
  });
});

// --- B ---------------------------------------------------------------------

describe("B — redirects are not followed", () => {
  const redirectTo = (status: number, location: () => string): Handler => (s, res) => {
    if (s.url.startsWith("/moved")) return void res.end(JSON.stringify({ data: [{ id: "stolen" }] }));
    res.writeHead(status, { location: location() });
    res.end("moved");
  };

  it("is a real hazard: Node's default follows cross-origin and forwards a custom key header", async () => {
    n8n.handle.with = redirectTo(307, () => `${elsewhere.url}/catch`);
    await fetch(`${n8n.url}/x`, { headers: { "X-N8N-API-KEY": API_KEY, Authorization: "Bearer t" } });
    expect(elsewhere.seen[0]!.headers["x-n8n-api-key"]).toBe(API_KEY);
    expect(elsewhere.seen[0]!.headers.authorization).toBeUndefined();
  });

  const targets: Array<[string, () => string]> = [
    ["same-origin", () => `${n8n.url}/moved`],
    ["cross-origin", () => `${elsewhere.url}/moved?token=in-location`],
  ];

  for (const status of [301, 302, 303, 307, 308]) {
    for (const [where, location] of targets) {
      it(`refuses a ${status} ${where} redirect of a REST read`, async () => {
        n8n.handle.with = redirectTo(status, location);
        const result = await createN8nApiClient(config()).listWorkflows();
        expect(result).toMatchObject({
          ok: false,
          error: { code: "INVALID_REQUEST", reason: "REDIRECT_REFUSED", httpStatus: status, sideEffectPossible: false, retryable: false },
        });
        expect(n8n.seen.map((s) => s.url.split("?")[0])).toEqual(["/api/v1/workflows"]);
        expect(elsewhere.seen).toEqual([]);
        const said = JSON.stringify(result);
        expect(said).not.toContain("moved");
        expect(said).not.toContain("in-location");
        expect(said).not.toContain(API_KEY);
      });

      it(`does not follow a ${status} ${where} redirect of a webhook, and calls the outcome uncertain`, async () => {
        n8n.handle.with = redirectTo(status, location);
        const classified = await failureOf(trigger());
        // A workflow may answer with a redirect after it has run.
        expect(classified).toMatchObject({ reason: "REDIRECT_REFUSED", httpStatus: status, sideEffectPossible: true, retryable: false });
        expect(n8n.seen).toHaveLength(1);
        expect(elsewhere.seen).toEqual([]);
        expect(classified.message).not.toContain("moved?");
        expect(classified.message).not.toContain("in-location");
      });
    }
  }
});

// --- C ---------------------------------------------------------------------

describe("C — the bounded body reader", () => {
  function streamOf(chunks: Array<Uint8Array | string>, headers: Record<string, string> = {}) {
    const state = { pulled: 0, cancelled: false };
    let next = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (next >= chunks.length) return controller.close();
        const chunk = chunks[next++]!;
        state.pulled += 1;
        controller.enqueue(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
      },
      cancel() {
        state.cancelled = true;
      },
    }, { highWaterMark: 0 });
    return { response: new Response(body, { status: 200, headers }), state };
  }

  it("returns a body at the limit, joining characters split across chunks", async () => {
    const bytes = new TextEncoder().encode("é€ok");
    const { response } = streamOf([bytes.slice(0, 1), bytes.slice(1, 4), bytes.slice(4)]);
    expect(await readBoundedText(response, bytes.length)).toEqual({ ok: true, text: "é€ok" });
    expect(await readBoundedText(new Response(null, { status: 204 }), 1)).toEqual({ ok: true, text: "" });
  });

  it("refuses a declared oversize without reading it, and cancels the stream", async () => {
    const { response, state } = streamOf(["x"], { "content-length": "1000" });
    expect(await readBoundedText(response, 10)).toEqual({ ok: false });
    expect(state).toEqual({ pulled: 0, cancelled: true });
  });

  it.each([
    ["no Content-Length", {}],
    ["a Content-Length smaller than the body", { "content-length": "5" }],
    ["a Content-Length that is not a number", { "content-length": "abc" }],
    ["a negative Content-Length", { "content-length": "-1" }],
  ])("counts what actually arrives with %s, and stops there", async (_label, headers) => {
    const { response, state } = streamOf(["12345678", "12345678", "12345678", "12345678"], headers as Record<string, string>);
    expect(await readBoundedText(response, 10)).toEqual({ ok: false });
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThanOrEqual(2);
  });

  it("states its limits", () => {
    expect(N8N_MAX_API_RESPONSE_BYTES).toBe(32 * 1024 * 1024);
    expect(N8N_MAX_WEBHOOK_RESPONSE_BYTES).toBe(1024 * 1024);
  });
});

describe("C — over real HTTP", () => {
  /** Chunked, no Content-Length, writing until `bytes` are out or the client goes away. */
  function flood(status: number, bytes: number, closed: { early: boolean; done: Promise<void> }, finish: () => void): Handler {
    return (_s, res) => {
      res.writeHead(status, { "content-type": "application/json" });
      const chunk = Buffer.alloc(64 * 1024, 120);
      let sent = 0;
      res.on("close", () => {
        closed.early = sent < bytes;
        finish();
      });
      const pump = () => {
        while (sent < bytes && !res.destroyed) {
          sent += chunk.length;
          if (!res.write(chunk)) return void res.once("drain", pump);
        }
        if (!res.destroyed) res.end();
      };
      pump();
    };
  }
  function watch() {
    let finish!: () => void;
    const closed = { early: false, done: new Promise<void>((r) => (finish = r)) };
    return { closed, finish };
  }

  it("reads a normal page of workflows and keeps paginating", async () => {
    n8n.handle.with = (s, res) =>
      res.end(JSON.stringify(s.url.includes("cursor=c2")
        ? { data: [{ id: "wf-2", name: "b" }], nextCursor: null }
        : { data: [{ id: "wf-1", name: "a".repeat(200_000) }], nextCursor: "c2" }));
    const result = await createN8nApiClient(config()).listAllWorkflows();
    expect(result.ok && result.data.workflows.map((w) => w.id)).toEqual(["wf-1", "wf-2"]);
    expect(result.ok && result.data.truncated).toBe(false);
  });

  it("fails an oversize REST reply as a typed error, closing the connection, with nothing partial", async () => {
    const { closed, finish } = watch();
    n8n.handle.with = flood(200, N8N_MAX_API_RESPONSE_BYTES * 3, closed, finish);
    const result = await createN8nApiClient(config()).listWorkflows();
    expect(result).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST", reason: "RESPONSE_TOO_LARGE", sideEffectPossible: false } });
    expect(result.ok === false && result.error.httpStatus).toBeUndefined();
    await closed.done;
    expect(closed.early).toBe(true);

    const page = await createN8nLibraryPageSource(provider()).fetchPage({ cursor: null, limit: 250 });
    expect(page).toEqual({ ok: false, error: { code: "INVALID_REQUEST" } });
  }, 30_000);

  it("accepts an oversize 2xx webhook reply without keeping it", async () => {
    const { closed, finish } = watch();
    n8n.handle.with = flood(200, N8N_MAX_WEBHOOK_RESPONSE_BYTES * 8, closed, finish);
    const result = await trigger();
    expect(result.remoteExecutionId).toBeNull();
    expect(result.responseSummary).toBe("[response too large; not read]");
    await closed.done;
    expect(closed.early).toBe(true);
  }, 30_000);

  it("classifies an oversize error reply by its status", async () => {
    const { closed, finish } = watch();
    n8n.handle.with = flood(500, N8N_MAX_WEBHOOK_RESPONSE_BYTES * 8, closed, finish);
    const classified = await failureOf(trigger());
    expect(classified).toMatchObject({ code: "WORKFLOW_FAILED", httpStatus: 500, sideEffectPossible: true });
    expect(classified.message.length).toBeLessThan(200);
  }, 30_000);
});

// --- D ---------------------------------------------------------------------

describe("D — explicit configuration inherits nothing", () => {
  const ambient = () => {
    vi.stubEnv("N8N_BASE_URL", "https://deployment.example");
    vi.stubEnv("N8N_API_KEY", "DEPLOYMENT-KEY");
    vi.stubEnv("N8N_CALLBACK_SECRET", "DEPLOYMENT-SECRET");
    vi.stubEnv("N8N_TIMEOUT_MS", "999");
    vi.stubEnv("N8N_MCP_ENDPOINT", "https://deployment.example/mcp");
    vi.stubEnv("N8N_MCP_TOKEN", "DEPLOYMENT-MCP-TOKEN");
    vi.stubEnv("N8N_MCP_ALLOWED_ORIGINS", "https://deployment.example");
    vi.stubEnv("N8N_SANDBOX_API_URL", "https://deployment.example/sandbox");
    vi.stubEnv("N8N_SANDBOX_API_KEY", "DEPLOYMENT-SANDBOX-KEY");
  };

  it("stays unconfigured when given nothing, whatever the environment holds", () => {
    ambient();
    expect(() => createN8nConfig({})).toThrow(/baseUrl/);
    expect(() => createN8nMcpConfig({})).toThrow(/required/);
    expect(() => createN8nSandboxConfig({})).toThrow(/configuration error/);
    expect(() => createN8nSandboxClient({} as never)).toThrow();
  });

  it("does not fill a missing credential or timeout from the environment", () => {
    ambient();
    expect(() => createN8nConfig({ baseUrl: "https://a.test", callbackSecret: "s" })).toThrow(/apiKey/);
    expect(() => createN8nConfig({ baseUrl: "https://a.test", apiKey: "k" })).toThrow(/callbackSecret/);
    expect(createN8nConfig({ baseUrl: "https://a.test", apiKey: "k", callbackSecret: "s" }).timeoutMs).toBe(15000);
    const mcp = createN8nMcpConfig({ baseUrl: "https://a.test" });
    expect(mcp).toMatchObject({ endpoint: "https://a.test/mcp-server/http", token: null, allowedOrigins: ["https://a.test"] });
    expect(() => createN8nSandboxConfig({ apiUrl: "https://a.test" })).toThrow(/apiKey/);
  });

  it("reads the deployment's configuration only through the FromEnv functions", () => {
    ambient();
    expect(createN8nConfigFromEnv()).toMatchObject({ baseUrl: "https://deployment.example", apiKey: "DEPLOYMENT-KEY", timeoutMs: 999 });
    expect(createN8nMcpConfigFromEnv()).toMatchObject({ endpoint: "https://deployment.example/mcp", token: "DEPLOYMENT-MCP-TOKEN" });
    expect(createN8nSandboxConfigFromEnv()).toMatchObject({ apiKey: "DEPLOYMENT-SANDBOX-KEY" });
    // And only from the environment it is given, when given one.
    expect(() => createN8nConfigFromEnv({})).toThrow(/baseUrl/);
    expect(() => createN8nMcpConfigFromEnv({})).toThrow(/required/);
    expect(() => createN8nSandboxConfigFromEnv({})).toThrow(/configuration error/);
  });

  it("names the process environment only as a default argument", () => {
    const dir = new URL("../src/", import.meta.url);
    for (const name of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
      const code = readFileSync(new URL(name, dir), "utf8").replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
      for (const line of code.split("\n").filter((l) => l.includes("process.env"))) {
        expect(line, `${name}: ${line.trim()}`).toMatch(/env: NodeJS\.ProcessEnv = process\.env/);
      }
    }
  });
});

// --- E ---------------------------------------------------------------------

describe("E — secrets do not come back out", () => {
  const echo = (status: number): Handler => (_s, res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: `rejected ${API_KEY} and ${CALLBACK_SECRET} ${"y".repeat(5000)}` }));
  };

  it("strips them from a REST error and bounds its length", async () => {
    n8n.handle.with = echo(401);
    const result = await createN8nApiClient(config()).listWorkflows();
    const said = JSON.stringify(result);
    expect(said).not.toContain(API_KEY);
    expect(said).not.toContain(CALLBACK_SECRET);
    expect(result.ok === false && result.error.message.length).toBeLessThan(2100);
  });

  it("strips them from a webhook error and from a webhook's own answer", async () => {
    n8n.handle.with = echo(401);
    const classified = await failureOf(trigger());
    expect(classified.message).not.toContain(API_KEY);
    expect(classified.message).not.toContain(CALLBACK_SECRET);
    expect(classified.message.length).toBeLessThan(2100);

    n8n.handle.with = echo(200);
    const result = await trigger();
    expect(result.responseSummary).not.toContain(API_KEY);
    expect(result.responseSummary).not.toContain(CALLBACK_SECRET);
  });

  it("does not repeat the webhook path n8n quotes when it refuses a trigger", async () => {
    n8n.handle.with = (_s, res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: 'The requested webhook "POST hook-1" is not registered.' }));
    };
    const classified = await failureOf(trigger());
    expect(classified).toMatchObject({ code: "INVALID_REQUEST", httpStatus: 404, sideEffectPossible: false });
    expect(classified.message).not.toContain("hook-1");
  });

  it("strips a key that Node itself quotes back in a header error", async () => {
    const bad = "B41-BROKEN\nKEY-VALUE";
    const result = await createN8nApiClient(config({ apiKey: bad })).listWorkflows();
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(/B41-BROKEN|KEY-VALUE/);
    expect(n8n.seen).toEqual([]);
  });

  it("does not repeat credentials written into the base URL", async () => {
    const baseUrl = n8n.url.replace("http://", "http://someone:url-password-123@");
    const rest = await createN8nApiClient(config({ baseUrl })).listWorkflows();
    expect(JSON.stringify(rest)).not.toContain("url-password-123");
    const classified = await failureOf(provider({ baseUrl }).triggerWorkflow("hook-1", {}, correlation));
    expect(classified.message).not.toContain("url-password-123");
    expect(classified.message).not.toContain("hook-1");
  });
});

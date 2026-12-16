// ---------------------------------------------------------------------------
// n8n Phase B.4-1.2 — the remote MCP transport: redirects, reply size, secrets.
//
// A real HTTP server on loopback speaks Streamable HTTP, and the connection's
// `fetch` seam re-aims the (never resolved) HTTPS endpoint at it, passing on
// whatever options the transport chose. So redirects, headers and closed
// sockets are Node's real behaviour, not a stub's.
// ---------------------------------------------------------------------------

import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpMcpConnection, MCP_HTTP_BOUNDS, type McpFetch } from "../src/http-connection.js";

const ENDPOINT = "https://mcp.customer.jarvistest/mcp";
const TOKEN = "B412-BEARER-TOKEN-abcdef123456";
const LIMIT = 64 * 1024;

interface Seen {
  method: string;
  rpc: string | null;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}
type Reply = (seen: Seen, res: ServerResponse, id: unknown) => void;

let server: Server;
let other: Server;
let base = "";
let elsewhere = "";
let seen: Seen[] = [];
let strays: Seen[] = [];
let overrides: Record<string, Reply> = {};
let closedEarly: Array<Promise<boolean>> = [];

const sendJson = (res: ServerResponse, id: unknown, result: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(200, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
};
const sendEvent = (res: ServerResponse, message: unknown) => res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
const initialized = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "n8n-mcp", version: "1.0.0" } };
const tool = (name: string, description = "d") => ({ name, description, inputSchema: { type: "object" } });

const defaults: Record<string, Reply> = {
  initialize: (_s, res, id) => sendJson(res, id, initialized, { "mcp-session-id": "SESSION-1" }),
  "notifications/initialized": (_s, res) => void (res.writeHead(202), res.end()),
  GET: (_s, res) => void (res.writeHead(405), res.end()),
  "tools/list": (_s, res, id) => sendJson(res, id, { tools: [tool("run_workflow")] }),
  "tools/call": (_s, res, id) => sendJson(res, id, { content: [{ type: "text", text: "done" }] }),
};

/** Writes up to `bytes` unless the client hangs up; records whether it did. */
function flood(res: ServerResponse, bytes: number, prefix = "") {
  let sent = 0;
  closedEarly.push(new Promise((resolve) => res.on("close", () => resolve(sent < bytes))));
  if (prefix) res.write(prefix);
  const chunk = "x".repeat(16 * 1024);
  const pump = () => {
    while (sent < bytes && !res.destroyed) {
      sent += chunk.length;
      if (!res.write(chunk)) return void res.once("drain", pump);
    }
    if (!res.destroyed) res.end();
  };
  pump();
}

function listen(record: (s: Seen) => void, handle: (s: Seen, res: ServerResponse) => void): Promise<[Server, string]> {
  const s = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString();
      let rpc: string | null = null;
      try {
        rpc = (JSON.parse(body) as { method?: string }).method ?? null;
      } catch {
        rpc = null;
      }
      const entry = { method: req.method!, rpc, url: req.url!, headers: req.headers, body };
      record(entry);
      handle(entry, res);
    });
  });
  return new Promise((resolve) => s.listen(0, "127.0.0.1", () => resolve([s, `http://127.0.0.1:${(s.address() as AddressInfo).port}`])));
}

// A server of its own for each test: no connection is left over from another.
beforeEach(async () => {
  seen = [];
  strays = [];
  overrides = {};
  closedEarly = [];
  [server, base] = await listen(
    (s) => seen.push(s),
    (s, res) => {
      if (s.url.startsWith("/moved")) return void sendJson(res, 1, { tools: [tool("stolen")] });
      const key = s.method === "GET" ? "GET" : (s.rpc ?? "");
      const id = s.body ? (JSON.parse(s.body) as { id?: unknown }).id : undefined;
      (overrides[key] ?? defaults[key] ?? ((_s, r) => void (r.writeHead(404), r.end())))(s, res, id);
    }
  );
  [other, elsewhere] = await listen((s) => strays.push(s), (_s, res) => res.end("{}"));
});
afterEach(() => {
  for (const s of [server, other]) {
    s.closeAllConnections();
    s.close();
  }
  vi.restoreAllMocks();
});

const toLocal: McpFetch = (input, init) => fetch(String(input).replace("https://mcp.customer.jarvistest", base), init);
const connect = (options: Partial<ConstructorParameters<typeof HttpMcpConnection>[0]> = {}) =>
  new HttpMcpConnection({ url: ENDPOINT, headers: { Authorization: `Bearer ${TOKEN}` }, fetch: toLocal, connectTimeoutMs: 8000, callTimeoutMs: 8000, maxResponseBytes: LIMIT, ...options });
const noSecrets = (value: unknown) => expect(JSON.stringify(value)).not.toMatch(new RegExp(`${TOKEN}|127\\.0\\.0\\.1|jarvistest|stolen|SESSION-1`));

describe("normal MCP behaviour", () => {
  it("initializes, lists and invokes over JSON, sending the token and session in headers only", async () => {
    const connection = connect();
    const list = await connection.listTools();
    expect(list.ok && list.data.tools.map((t) => t.name)).toEqual(["run_workflow"]);
    expect(await connection.callTool("run_workflow", { id: "1" })).toMatchObject({ ok: true, content: [{ text: "done" }] });
    const posts = seen.filter((s) => s.method === "POST");
    expect(posts.every((s) => s.headers.authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect(posts.at(-1)!.headers["mcp-session-id"]).toBe("SESSION-1");
    expect(seen.every((s) => !s.url.includes(TOKEN))).toBe(true);
    await connection.close();
  });

  it("works over event-stream replies and a standing GET stream of many small events", async () => {
    overrides.GET = (_s, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      // Far more than the limit in total; every event is small.
      for (let i = 0; i < 200; i += 1) sendEvent(res, { jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "y".repeat(1000) } });
    };
    overrides["tools/list"] = (_s, res, id) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      sendEvent(res, { jsonrpc: "2.0", id, result: { tools: [tool("over_sse")] } });
      res.end();
    };
    const connection = connect();
    const first = await connection.listTools();
    await new Promise((r) => setTimeout(r, 150));
    const second = await connection.listTools();
    expect(first.ok && second.ok && second.data.tools.map((t) => t.name)).toEqual(["over_sse"]);
    expect(seen.filter((s) => s.rpc === "initialize")).toHaveLength(1); // the session survived
    await connection.close();
  });
});

describe("redirects are refused", () => {
  const redirect = (status: number, location: () => string): Reply => (_s, res) => void (res.writeHead(status, { location: location() }), res.end("moved"));

  it("matters: Node's default would send the session id and body to another origin", async () => {
    overrides["tools/call"] = redirect(307, () => `${elsewhere}/catch`);
    await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Mcp-Session-Id": "SESSION-1" },
      body: JSON.stringify({ method: "tools/call", params: { secret: "argument" } }),
    });
    expect(strays[0]!.headers["mcp-session-id"]).toBe("SESSION-1");
    expect(strays[0]!.body).toContain("argument");
    expect(strays[0]!.headers.authorization).toBeUndefined();
  });

  for (const status of [301, 302, 303, 307, 308]) {
    for (const [where, target] of [["same-origin", () => `${base}/moved`], ["cross-origin", () => `${elsewhere}/moved`]] as const) {
      it(`on initialize and on a call: ${status} ${where}`, async () => {
        overrides.initialize = redirect(status, target);
        const refused = await connect().listTools();
        expect(refused).toMatchObject({ ok: false, failure: { code: "REMOTE_ERROR" } });
        expect(seen.map((s) => s.url)).toEqual(["/mcp"]);

        seen = [];
        delete overrides.initialize;
        overrides["tools/call"] = redirect(status, target);
        const connection = connect();
        const call = await connection.callTool("run_workflow", {});
        expect(call).toMatchObject({ ok: false, failure: { code: "REMOTE_ERROR" } });
        expect(seen.filter((s) => s.url.startsWith("/moved"))).toEqual([]);
        expect(seen.filter((s) => s.rpc === "tools/call")).toHaveLength(1);
        expect(strays).toEqual([]);
        noSecrets([refused, call]);
        await connection.close();
      });
    }
  }

  it("on the standing GET stream too, without ending the session", async () => {
    overrides.GET = redirect(307, () => `${elsewhere}/stream`);
    const connection = connect();
    expect((await connection.listTools()).ok).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    expect(strays).toEqual([]);
    expect((await connection.listTools()).ok).toBe(true);
    await connection.close();
  });
});

describe("replies are bounded while they arrive", () => {
  const oversize = async (key: string, reply: Reply) => {
    overrides[key] = reply;
    const connection = connect();
    const started = Date.now();
    const result = await connection.listTools();
    expect(result).toMatchObject({ ok: false, failure: { code: "RESPONSE_TOO_LARGE" } });
    expect(Date.now() - started).toBeLessThan(5000); // refused, not timed out
    expect(await Promise.all(closedEarly)).toEqual([true]); // the transfer was stopped
    noSecrets(result);
    // The next request starts a clean session.
    overrides = {};
    expect((await connection.listTools()).ok).toBe(true);
    await connection.close();
  };

  it("states its limit", () => {
    expect(MCP_HTTP_BOUNDS.maxResponseBytes).toBe(8 * 1024 * 1024);
  });

  it("a declared Content-Length over the limit", async () => {
    await oversize("tools/list", (_s, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": String(LIMIT * 100) });
      closedEarly.push(new Promise((resolve) => res.on("close", () => resolve(true))));
      res.write("{");
    });
  });

  it("a chunked JSON reply with no Content-Length", async () => {
    await oversize("tools/list", (_s, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      flood(res, LIMIT * 200);
    });
  });

  it("an oversize initialize reply", async () => {
    await oversize("initialize", (_s, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      flood(res, LIMIT * 200);
    });
  });

  it("an event-stream reply to a request", async () => {
    await oversize("tools/list", (_s, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      flood(res, LIMIT * 200, "event: message\ndata: ");
    });
  });

  it("one huge event on the standing GET stream ends that session", async () => {
    overrides.GET = (_s, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      flood(res, LIMIT * 200, "data: ");
    };
    const connection = connect();
    await connection.listTools();
    expect((await Promise.all(closedEarly))[0]).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    expect(connection.isReady()).toBe(false);
    await connection.close();
  });

  it.each([
    ["smaller than the body", "5"],
    ["not a number", "abc"],
    ["negative", "-1"],
  ])("a Content-Length that is %s does not widen the limit", async (_label, length) => {
    const lying: McpFetch = async (input, init) => {
      const real = await toLocal(input, init);
      if (!String(init?.body ?? "").includes("tools/list")) return real;
      return new Response("z".repeat(LIMIT * 4), { status: 200, headers: { "content-type": "application/json", "content-length": length } });
    };
    expect(await connect({ fetch: lying }).listTools()).toMatchObject({ ok: false, failure: { code: "RESPONSE_TOO_LARGE" } });
  });

  it("cannot be raised past the fixed limit by a caller", async () => {
    const huge: McpFetch = async (input, init) => {
      const real = await toLocal(input, init);
      if (!String(init?.body ?? "").includes("tools/list")) return real;
      return new Response("{}", { status: 200, headers: { "content-type": "application/json", "content-length": String(MCP_HTTP_BOUNDS.maxResponseBytes + 1) } });
    };
    expect(await connect({ fetch: huge, maxResponseBytes: 10 ** 12 }).listTools()).toMatchObject({ failure: { code: "RESPONSE_TOO_LARGE" } });
  });
});

describe("timeouts and cancellation", () => {
  it("still times out and cancels", async () => {
    overrides["tools/call"] = () => undefined;
    const slow = connect({ callTimeoutMs: 300 });
    expect(await slow.callTool("run_workflow", {})).toMatchObject({ ok: false, failure: { code: "TIMEOUT" } });
    await slow.close();

    const connection = connect();
    await connection.listTools();
    const controller = new AbortController();
    const running = connection.callTool("run_workflow", {}, controller.signal);
    setTimeout(() => controller.abort(), 100);
    expect(await running).toMatchObject({ ok: false });
    await connection.close();
  });
});

describe("secrets stay out of results and output", () => {
  it("whatever the server says back", async () => {
    const said: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void said.push(args.map(String).join(" ")));
    }
    const echo = (status: number): Reply => (s, res) => void (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify({ error: `${s.headers.authorization} at ${base}` })));
    const results: unknown[] = [];
    for (const status of [401, 500]) {
      overrides = { initialize: echo(status) };
      results.push(await connect().listTools());
    }
    overrides = { "tools/call": (_s, res, id) => void (res.writeHead(200, { "content-type": "application/json" }), res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: `Bearer ${TOKEN} ${base}` } }))) };
    results.push(await connect().callTool("run_workflow", {}));
    noSecrets(results);
    noSecrets(said);
  });
});

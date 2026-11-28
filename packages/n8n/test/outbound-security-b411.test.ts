// ---------------------------------------------------------------------------
// n8n Phase B.4-1.1 — where a customer-configured n8n connection may go.
//
// Real TLS over loopback. A test resolver answers for n8n.customer.jarvistest,
// which nothing else resolves, and the test seam lets exactly the loopback
// addresses a test names stand in for public ones: so "the socket went where the
// validated answer said" is observed on the server, not inferred. The default
// policy, with no seam, is exercised separately and refuses all loopback.
// No public host and no metadata address is ever contacted.
// ---------------------------------------------------------------------------

import { createServer, type Server } from "node:https";
import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { TLSSocket } from "node:tls";
import { readdirSync, readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createCustomerN8nConfig, createN8nConfig, type N8nConfig } from "../src/config.js";
import {
  checkN8nUrl,
  createGuardedOutbound,
  isProhibitedN8nAddress,
  N8N_ALLOWED_PORTS,
  N8nDestinationError,
  type GuardedOutboundSeam,
} from "../src/outbound.js";
import { createN8nApiClient } from "../src/api-client.js";
import { createN8nHttpClient, N8nRequestError } from "../src/client.js";
import { createN8nProvider } from "../src/provider.js";
import { N8N_MAX_API_RESPONSE_BYTES } from "../src/bounded-body.js";
import { TEST_CERT, TEST_KEY } from "./fixtures/test-tls.js";

const HOST = "n8n.customer.jarvistest";
const API_KEY = "B411-API-KEY-abcdef";
const CALLBACK = "B411-CALLBACK-ghijkl";
const A = "127.0.0.2";
const B = "127.0.0.3";
const correlation = { executionId: "exec-1", traceId: "trace-1" };

interface Seen {
  at: string;
  method: string;
  url: string;
  servername: unknown;
  headers: IncomingHttpHeaders;
  body: string;
}
let seen: Seen[] = [];
let respond: (s: Seen, res: ServerResponse) => void;
let servers: Server[] = [];
let port = 0;
let connections = 0;

function listen(address: string, onPort: number): Promise<Server> {
  const server = createServer({ key: TEST_KEY, cert: TEST_CERT }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const socket = req.socket as TLSSocket & { servername?: unknown };
      const entry = { at: socket.localAddress!, method: req.method!, url: req.url!, servername: socket.servername, headers: req.headers, body: Buffer.concat(chunks).toString() };
      seen.push(entry);
      respond(entry, res);
    });
  });
  server.on("connection", () => (connections += 1));
  return new Promise((resolve) => server.listen(onPort, address, () => resolve(server)));
}

beforeAll(async () => {
  const first = await listen(A, 0);
  port = (first.address() as AddressInfo).port;
  servers = [first, await listen(B, port)];
});
afterAll(() => {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
});
beforeEach(() => {
  seen = [];
  connections = 0;
  respond = (_s, res) => res.end(JSON.stringify({ data: [] }));
});
afterEach(() => vi.unstubAllEnvs());

/** The seam: named loopback addresses count as public; everything else follows the real rules. */
function seam(answers: string[] | string[][] | Error, over: Partial<GuardedOutboundSeam> = {}) {
  const asked: string[] = [];
  const queue = Array.isArray(answers) && Array.isArray(answers[0]) ? [...(answers as string[][])] : null;
  const options: GuardedOutboundSeam = {
    resolve: async (hostname) => {
      asked.push(hostname);
      if (answers instanceof Error) throw answers;
      return queue ? queue.shift()! : (answers as string[]);
    },
    isProhibited: (address) => address !== A && address !== B && isProhibitedN8nAddress(address),
    allowedPorts: [port],
    ca: TEST_CERT,
    ...over,
  };
  return { asked, outbound: createGuardedOutbound(options) };
}
const configFor = (outbound: N8nConfig["outbound"], host = HOST, timeoutMs = 5000): N8nConfig => ({
  ...createN8nConfig({ baseUrl: `https://${host}:${port}`, apiKey: API_KEY, callbackSecret: CALLBACK, timeoutMs }),
  outbound,
});
const failure = async (run: Promise<unknown>) => {
  try {
    await run;
  } catch (err) {
    expect(err).toBeInstanceOf(N8nRequestError);
    return (err as N8nRequestError).classified;
  }
  throw new Error("expected a failure");
};
const send = (config: N8nConfig, beforeSend?: () => Promise<void>) =>
  createN8nHttpClient(config).trigger({ webhookPath: "hook-1", payload: { a: 1 }, ...(beforeSend ? { beforeSend } : {}) });

// --- URL policy -------------------------------------------------------------

describe("URL policy for a customer-configured connection", () => {
  const refusal = (url: string) => {
    const checked = checkN8nUrl(url);
    return checked.ok ? null : checked.refusal;
  };

  it("allows public HTTPS names and canonical public literals on the documented ports", () => {
    expect(N8N_ALLOWED_PORTS).toEqual([443, 5678, 8443]);
    for (const url of [
      "https://n8n.acme-corp.com", "https://n8n.acme-corp.com:5678/n8n", "https://acme.app.n8n.cloud:8443",
      "https://93.184.216.34", "https://[2606:2800:220:1:248:1893:25c8:1946]",
    ]) {
      expect(refusal(url), url).toBeNull();
    }
  });

  it.each([
    ["http", "http://n8n.acme-corp.com", "not-https"],
    ["ftp", "ftp://n8n.acme-corp.com", "not-https"],
    ["no scheme", "n8n.acme-corp.com", "not-https"],
    ["username", "https://user@n8n.acme-corp.com", "credentials"],
    ["password", "https://user:pw@n8n.acme-corp.com", "credentials"],
    ["port 80", "https://n8n.acme-corp.com:80", "port"],
    ["port 22", "https://n8n.acme-corp.com:22", "port"],
    ["port 6379", "https://n8n.acme-corp.com:6379", "port"],
    ["localhost", "https://localhost", "host-name"],
    ["trailing-dot localhost", "https://localhost.", "host-name"],
    ["localhost subdomain", "https://a.localhost", "host-name"],
    ["localdomain", "https://localhost.localdomain", "host-name"],
    ["ip6-localhost", "https://ip6-localhost", "host-name"],
    ["single label", "https://n8n", "host-name"],
    [".local", "https://n8n.local", "host-name"],
    [".internal", "https://n8n.corp.internal", "host-name"],
    ["GCP metadata name", "https://metadata.google.internal", "host-name"],
    ["GCP metadata alias", "https://metadata.goog", "host-name"],
    ["AWS metadata name", "https://instance-data.ec2.internal", "host-name"],
    ["bare metadata", "https://metadata", "host-name"],
    ["loopback", "https://127.0.0.1", "address"],
    ["other loopback", "https://127.9.9.9", "address"],
    ["10/8", "https://10.0.0.5", "address"],
    ["172.16/12", "https://172.31.255.1", "address"],
    ["192.168/16", "https://192.168.1.1", "address"],
    ["CGNAT", "https://100.64.0.1", "address"],
    ["link-local v4", "https://169.254.1.1", "address"],
    ["AWS metadata", "https://169.254.169.254", "address"],
    ["ECS metadata", "https://169.254.170.2", "address"],
    ["Alibaba metadata", "https://100.100.100.200", "address"],
    ["Azure WireServer", "https://168.63.129.16", "address"],
    ["unspecified", "https://0.0.0.0", "address"],
    ["broadcast", "https://255.255.255.255", "address"],
    ["multicast", "https://224.0.0.1", "address"],
    ["documentation", "https://203.0.113.9", "address"],
    ["v6 loopback", "https://[::1]", "address"],
    ["v6 unspecified", "https://[::]", "address"],
    ["v6 unique-local", "https://[fd12:3456::1]", "address"],
    ["v6 AWS metadata", "https://[fd00:ec2::254]", "address"],
    ["v6 link-local", "https://[fe80::1]", "address"],
    ["v6 multicast", "https://[ff02::1]", "address"],
    ["v4-mapped loopback", "https://[::ffff:7f00:1]", "address"],
    ["v4-mapped public", "https://[::ffff:5db8:d822]", "address"],
    ["NAT64", "https://[64:ff9b::5db8:d822]", "address"],
    ["v6 outside global unicast", "https://[4000::1]", "address"],
    ["decimal", "https://2130706433", "ambiguous-address"],
    ["hexadecimal", "https://0x7f000001", "ambiguous-address"],
    ["octal", "https://0177.0.0.1", "ambiguous-address"],
    ["shortened", "https://127.1", "ambiguous-address"],
    ["trailing-dot literal", "https://127.0.0.1.", "ambiguous-address"],
    ["percent-encoded", "https://%6c%6f%63%61%6c%68%6f%73%74", "ambiguous-address"],
    ["fullwidth", "https://①②⑦.0.0.1", "ambiguous-address"],
    ["uncompressed v6", "https://[0:0:0:0:0:0:0:1]", "ambiguous-address"],
    ["backslash", "https:\\\\127.0.0.1", "invalid-url"],
    ["space", "https://n8n.acme-corp.com /x", "invalid-url"],
    ["tab", "https://n8n.acme\t-corp.com", "invalid-url"],
    ["extra slashes", "https:///127.0.0.1", "invalid-url"],
    ["empty", "https://", "invalid-url"],
    ["bad port", "https://n8n.acme-corp.com:99999", "invalid-url"],
  ])("refuses %s", (_label, url, expected) => {
    expect(refusal(url)).toBe(expected);
  });

  it("is applied when a customer config is built, without echoing the address", () => {
    const build = (baseUrl: string) => createCustomerN8nConfig({ baseUrl, apiKey: "k", callbackSecret: "s" });
    expect(build("https://n8n.acme-corp.com").outbound).toBeDefined();
    for (const bad of ["http://n8n.acme-corp.com", "https://10.1.2.3", "https://u:hunter2@n8n.acme-corp.com", "https://n8n.acme-corp.com?token=abc"]) {
      expect(() => build(bad)).toThrow(/n8n configuration error: baseUrl/);
      try {
        build(bad);
      } catch (err) {
        expect((err as Error).message).not.toMatch(/10\.1\.2\.3|hunter2|token=abc|acme/);
      }
    }
    // The operator path is unchanged: a private http instance is still accepted.
    expect(createN8nConfig({ baseUrl: "http://10.0.0.5:5678", apiKey: "k", callbackSecret: "s" }).outbound).toBeUndefined();
  });
});

// --- DNS --------------------------------------------------------------------

describe("resolution", () => {
  const prepare = (answers: string[] | Error) => {
    const { outbound } = seam(answers, { isProhibited: isProhibitedN8nAddress });
    return outbound.prepare(`https://${HOST}:${port}/x`, new AbortController().signal);
  };
  const kind = (p: Promise<unknown>) =>
    p.then(
      () => "allowed",
      (e) => (e instanceof N8nDestinationError ? e.kind : String(e))
    );

  it("accepts public A and AAAA answers", async () => {
    expect(await kind(prepare(["93.184.216.34"]))).toBe("allowed");
    expect(await kind(prepare(["2606:2800:220:1::1"]))).toBe("allowed");
    expect(await kind(prepare(["93.184.216.34", "2606:2800:220:1::1"]))).toBe("allowed");
  });

  it("refuses when ANY answer is prohibited, wherever it comes in the list", async () => {
    for (const answers of [
      ["10.0.0.1"], ["93.184.216.34", "10.0.0.1"], ["93.184.216.34", "1.1.1.1", "::1"],
      ["2606:2800:220:1::1", "fd00:ec2::254"], ["93.184.216.34", "169.254.169.254"], ["not-an-address"], ["fe80::1%eth0"],
    ]) {
      expect(await kind(prepare(answers)), answers.join()).toBe("prohibited");
    }
  });

  it("treats a failed or empty lookup as a DNS failure", async () => {
    expect(await kind(prepare(Object.assign(new Error("getaddrinfo ENOTFOUND secret-host"), { code: "ENOTFOUND" })))).toBe("dns");
    expect(await kind(prepare([]))).toBe("dns");
  });

  it("stops waiting for a resolver when the request is cancelled", async () => {
    const outbound = createGuardedOutbound({ resolve: () => new Promise<string[]>(() => undefined) });
    const controller = new AbortController();
    const waiting = outbound.prepare(`https://${HOST}/x`, controller.signal);
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
  });
});

// --- pinning ----------------------------------------------------------------

describe("the socket goes to the address that was validated", () => {
  it("connects to the resolver's answer for a name nothing else resolves", async () => {
    const first = seam([A]);
    expect((await createN8nApiClient(configFor(first.outbound)).listWorkflows()).ok).toBe(true);
    const second = seam([B]);
    await createN8nApiClient(configFor(second.outbound)).listWorkflows();
    expect(seen.map((s) => s.at)).toEqual([A, B]);
    expect(first.asked).toEqual([HOST]);
  });

  it("connects to an IPv6 answer the same way", async () => {
    const server = await listen("::1", port);
    servers.push(server);
    const { outbound } = seam(["::1"], { isProhibited: (address) => address !== "::1" });
    expect((await createN8nApiClient(configFor(outbound)).listWorkflows()).ok).toBe(true);
    expect(seen.map((s) => [s.at, s.servername])).toEqual([["::1", HOST]]);
  });

  it("looks the name up once per request, and again for the next one", async () => {
    const { outbound, asked } = seam([[A], [B], [A]]);
    const api = createN8nApiClient(configFor(outbound));
    await api.listWorkflows();
    await api.listWorkflows();
    await api.listWorkflows();
    expect(seen.map((s) => s.at)).toEqual([A, B, A]);
    expect(asked).toHaveLength(3);
    expect(connections).toBe(3); // no connection is reused across lookups
  });

  it("cannot be rebound: an answer that changes after validation is never asked for", async () => {
    // The second answer would be a metadata address, if anything asked for it.
    const { outbound, asked } = seam([[A], ["169.254.169.254"]]);
    await send(configFor(outbound));
    expect(asked).toHaveLength(1);
    expect(seen.map((s) => s.at)).toEqual([A]);
    // The next request does ask, and is refused before any connection.
    connections = 0;
    expect(await failure(send(configFor(outbound)))).toMatchObject({ reason: "DESTINATION_PROHIBITED" });
    expect(connections).toBe(0);
  });

  it("never connects to a prohibited destination, with the default policy", async () => {
    for (const answers of [[A], ["93.184.216.34", A], ["127.0.0.1"]]) {
      const { outbound } = seam(answers, { isProhibited: isProhibitedN8nAddress });
      let marked = false;
      const classified = await failure(send(configFor(outbound), async () => void (marked = true)));
      expect(classified).toMatchObject({ code: "NETWORK_ERROR", reason: "DESTINATION_PROHIBITED", sideEffectPossible: false });
      expect(marked).toBe(false); // refused before the run is marked as sent
      const rest = await createN8nApiClient(configFor(outbound)).listWorkflows();
      expect(rest).toMatchObject({ ok: false, error: { reason: "DESTINATION_PROHIBITED", sideEffectPossible: false } });
    }
    expect(connections).toBe(0);
  });
});

// --- TLS --------------------------------------------------------------------

describe("TLS is verified against the host name, not the pinned address", () => {
  it("sends the host name as SNI and Host", async () => {
    await send(configFor(seam([A]).outbound));
    expect(seen[0]).toMatchObject({ at: A, servername: HOST });
    expect(seen[0]!.headers.host).toBe(`${HOST}:${port}`);
  });

  it("refuses a certificate for another name", async () => {
    const classified = await failure(send(configFor(seam([A]).outbound, "other.customer.jarvistest")));
    expect(classified.reason).toBe("CONNECTION_FAILED");
    expect(seen).toEqual([]);
  });

  it("refuses an untrusted certificate, even if the environment asks Node to ignore that", async () => {
    vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
    const classified = await failure(send(configFor(seam([A], { ca: undefined }).outbound)));
    expect(classified.reason).toBe("CONNECTION_FAILED");
    expect(seen).toEqual([]);
  });

  it("never turns verification off in source", () => {
    const code = readFileSync(new URL("../src/outbound.ts", import.meta.url), "utf8");
    expect(code).toContain("rejectUnauthorized: true");
    expect(code).not.toMatch(/rejectUnauthorized:\s*false|checkServerIdentity|NODE_TLS/);
  });
});

// --- HTTP behaviour over the pinned transport -------------------------------

describe("REST and webhooks over the pinned transport", () => {
  const provider = (answers = [A]) => createN8nProvider({ config: configFor(seam(answers).outbound) });

  it("authenticates REST with the key and sends no key to a webhook", async () => {
    await provider().listWorkflows();
    respond = (_s, res) => res.end(JSON.stringify({ executionId: "n8n-7" }));
    const result = await provider().triggerWorkflow("hook-1", { a: 1 }, correlation);
    expect(result.remoteExecutionId).toBe("n8n-7");
    const [rest, hook] = seen;
    expect(rest!.headers["x-n8n-api-key"]).toBe(API_KEY);
    expect(hook).toMatchObject({ method: "POST", url: "/webhook/hook-1" });
    expect(hook!.headers["x-n8n-api-key"]).toBeUndefined();
    expect(hook!.headers.authorization).toBeUndefined();
    expect(hook!.headers["x-jarvis-execution-id"]).toBe("exec-1");
    expect(JSON.parse(hook!.body)).toEqual({ a: 1, jarvisExecutionId: "exec-1", jarvisTraceId: "trace-1" });
    expect(`${JSON.stringify(hook!.headers)}${hook!.body}`).not.toMatch(new RegExp(`${API_KEY}|${CALLBACK}`));
  });

  it("follows no redirect, to the same host or another address", async () => {
    for (const status of [301, 302, 307, 308]) {
      for (const location of [`https://${HOST}:${port}/moved`, `https://${B}:${port}/moved`, "https://169.254.169.254/latest"]) {
        seen = [];
        respond = (_s, res) => {
          res.writeHead(status, { location });
          res.end();
        };
        expect(await createN8nApiClient(configFor(seam([A]).outbound)).listWorkflows()).toMatchObject({
          ok: false,
          error: { reason: "REDIRECT_REFUSED", sideEffectPossible: false },
        });
        expect(await failure(provider().triggerWorkflow("hook-1", {}, correlation))).toMatchObject({
          reason: "REDIRECT_REFUSED",
          sideEffectPossible: true,
        });
        expect(seen.map((s) => s.at)).toEqual([A, A]);
      }
    }
  });

  it("keeps replies bounded and closes the connection", async () => {
    let closedEarly = false;
    let done!: () => void;
    const closed = new Promise<void>((r) => (done = r));
    respond = (_s, res) => {
      const chunk = Buffer.alloc(256 * 1024, 120);
      let sent = 0;
      res.on("close", () => {
        closedEarly = sent < N8N_MAX_API_RESPONSE_BYTES * 3;
        done();
      });
      const pump = () => {
        while (sent < N8N_MAX_API_RESPONSE_BYTES * 3 && !res.destroyed) {
          sent += chunk.length;
          if (!res.write(chunk)) return void res.once("drain", pump);
        }
        if (!res.destroyed) res.end();
      };
      pump();
    };
    const result = await createN8nApiClient(configFor(seam([A]).outbound, HOST, 20_000)).listWorkflows();
    expect(result).toMatchObject({ ok: false, error: { reason: "RESPONSE_TOO_LARGE" } });
    await closed;
    expect(closedEarly).toBe(true);
  }, 30_000);

  it("refuses an encoded reply rather than decompressing it", async () => {
    respond = (_s, res) => {
      res.writeHead(200, { "content-encoding": "gzip" });
      res.end("not-read");
    };
    const result = await createN8nApiClient(configFor(seam([A]).outbound)).listWorkflows();
    expect(result.ok).toBe(false);
    expect(seen[0]!.headers["accept-encoding"]).toBe("identity");
  });

  it("times out, and honours the caller's cancellation, with the same classification", async () => {
    respond = () => undefined;
    const timedOut = await failure(send(configFor(seam([A]).outbound, HOST, 300)));
    expect(timedOut).toMatchObject({ code: "TOOL_TIMEOUT", sideEffectPossible: true });

    const controller = new AbortController();
    const run = createN8nHttpClient(configFor(seam([A]).outbound)).trigger({ webhookPath: "hook-1", payload: {}, signal: controller.signal });
    setTimeout(() => controller.abort(), 200);
    expect(await failure(run)).toMatchObject({ code: "TOOL_TIMEOUT", sideEffectPossible: true });
  });
});

describe("a timeout while the body is still arriving", () => {
  it("ends the read, for REST and for a webhook", async () => {
    respond = (_s, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"data":[');
    };
    const rest = await createN8nApiClient(configFor(seam([A]).outbound, HOST, 400)).listWorkflows();
    expect(rest).toMatchObject({ ok: false, error: { code: "TOOL_TIMEOUT", sideEffectPossible: false } });
    expect(await failure(send(configFor(seam([A]).outbound, HOST, 400)))).toMatchObject({ code: "TOOL_TIMEOUT", sideEffectPossible: true });
  });
});

describe("what a failure says", () => {
  it("names no address, host or resolver detail", async () => {
    const closedPort = 1;
    const cases = [
      seam([A], { allowedPorts: [port, closedPort] }),
      seam(new Error("getaddrinfo ENOTFOUND internal-dns.corp")),
      seam(["10.9.8.7"]),
    ];
    const targets = [closedPort, port, port];
    const reasons: Array<string | undefined> = [];
    for (const [index, { outbound }] of cases.entries()) {
      const config = { ...configFor(outbound), baseUrl: `https://${HOST}:${targets[index]}` };
      const classified = await failure(send(config));
      reasons.push(classified.reason);
      const rest = await createN8nApiClient(config).listWorkflows();
      for (const text of [classified.message, JSON.stringify(rest)]) {
        expect(text).not.toMatch(/127\.0\.0|10\.9\.8\.7|ENOTFOUND|ECONNREFUSED|internal-dns|jarvistest|hook-1/);
      }
    }
    expect(reasons).toEqual(["CONNECTION_FAILED", "DNS_FAILED", "DESTINATION_PROHIBITED"]);
  });
});

describe("only the customer builder attaches the transport, with no override", () => {
  it("is built with no argument, in config.ts alone, and is not exported", () => {
    const dir = new URL("../src/", import.meta.url);
    for (const name of readdirSync(dir).filter((f) => f.endsWith(".ts") && f !== "outbound.ts")) {
      const code = readFileSync(new URL(name, dir), "utf8").replace(/\/\/.*$/gm, "");
      if (name === "config.ts") expect(code.match(/createGuardedOutbound\([^)]*\)/g)).toEqual(["createGuardedOutbound()"]);
      else expect(code, name).not.toContain("createGuardedOutbound");
    }
  });
});

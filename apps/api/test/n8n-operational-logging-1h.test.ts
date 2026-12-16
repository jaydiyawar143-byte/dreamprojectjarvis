// ---------------------------------------------------------------------------
// n8n remediation, Phase A — operational logging.
//
// The callback route, the sweeper's fallback and a start-up line wrote bare
// `console.log(JSON.stringify({...}))`: no timestamp, no service or component,
// and none of the audit system's redaction. They go through the operational log
// now. Two properties matter more than the format:
//
//   - a log line never decides an outcome: a logger that throws must not stop a
//     callback from settling its task, nor a sweep from running;
//   - what is written is ids and reason kinds, never the body, the signature or
//     a secret.
// ---------------------------------------------------------------------------

import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createN8nConfig, signCallback } from "@jarvis/n8n";
import { InMemoryN8nRepository } from "@jarvis/tools";
import { createN8nRouter, type N8nRunSettledInfo } from "../src/routes/n8n.js";
import { startN8nExecutionSweep } from "../src/services/n8n-execution-sweeper.js";

const http = globalThis.fetch.bind(globalThis);
const SECRET = "log-test-callback-secret";
const NOW = new Date("2026-11-20T12:00:00Z");
const config = createN8nConfig({ baseUrl: "https://n8n.internal.test", apiKey: "log-test-api-key", callbackSecret: SECRET, callbackMaxAgeMs: 300_000 });
const tokenService = { verifyAccessToken: () => ({ userId: "user-1", role: "owner", email: "u@test.local" }) };

let server: Server;
let base = "";
let repo: InMemoryN8nRepository;
let settled: N8nRunSettledInfo[];
let log: ((event: string, fields: Record<string, unknown>) => void) | undefined;

function seedRun(id: string) {
  repo.executions.push({
    id,
    userId: "user-1",
    workflowId: "wf-1",
    idempotencyKey: `key-${id}`,
    remoteExecutionId: null,
    status: "TRIGGERED",
    payloadHash: "h".repeat(64),
    callbackEventId: null,
    resultSummary: null,
    errorCode: null,
    traceId: `trace-${id}`,
    triggeredAt: new Date(NOW.getTime() - 60_000),
    completedAt: null,
    transmittedAt: new Date(NOW.getTime() - 60_000),
    timedOutAt: null,
    toolExecutionId: `tool-exec-${id}`,
  } as never);
}

beforeEach(() => {
  repo = new InMemoryN8nRepository();
  settled = [];
  log = undefined;
});

beforeAll(() => {
  const app = express();
  app.use("/api/v1/n8n", (req, res, next) =>
    createN8nRouter({ tokenService } as never, {
      repo,
      config,
      auditLogger: { log: async () => {} },
      now: () => NOW,
      ...(log ? { log } : {}),
      onRunSettled: async (info) => void settled.push(info),
    })(req, res, next)
  );
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());
afterEach(() => vi.restoreAllMocks());

let evt = 0;
async function callback(body: Record<string, unknown>, opts: { signature?: string; rawBody?: string } = {}) {
  const payload = { eventId: `evt-${++evt}`, status: "success", timestamp: new Date(NOW.getTime() - 30_000).toISOString(), ...body };
  const raw = opts.rawBody ?? JSON.stringify(payload);
  const res = await http(`${base}/api/v1/n8n/callback`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-jarvis-signature": opts.signature ?? signCallback(raw, SECRET) },
    body: raw,
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

/** Every line the operational log wrote to standard output, parsed. */
function captured(spy: { mock: { calls: unknown[][] } }): Array<Record<string, any>> {
  return spy.mock.calls
    .map((call) => String(call[0]))
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, any>);
}

describe("the callback route writes through the operational log", () => {
  it("a settled callback is a structured line: timestamp, service, component, event, ids", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    seedRun("r1");

    const res = await callback({ executionId: "r1", summary: "the workflow said something private" });
    expect(res.status).toBe(200);

    const line = captured(spy).find((l) => l.event === "n8n_callback_applied")!;
    expect(line).toMatchObject({ level: "info", service: "jarvis-api", component: "n8n-callback", executionId: "r1", status: "success" });
    expect(typeof line.timestamp).toBe("string");
    expect(Number.isNaN(Date.parse(line.timestamp))).toBe(false);
    expect(typeof line.instance).toBe("string");
  });

  it("never writes the body, the signature, the secret or what the workflow said", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    seedRun("r2");
    await callback({ executionId: "r2", summary: "PRIVATE-WORKFLOW-OUTPUT" });
    await callback({ executionId: "r2" }, { signature: "sha256=FORGED-SIGNATURE-VALUE" });
    await callback({}, { rawBody: "{not json PRIVATE-RAW-BODY", signature: signCallback("{not json PRIVATE-RAW-BODY", SECRET) });

    const everything = spy.mock.calls.map((c) => String(c[0])).join("\n");
    for (const forbidden of ["PRIVATE-WORKFLOW-OUTPUT", "FORGED-SIGNATURE-VALUE", "PRIVATE-RAW-BODY", SECRET]) {
      expect(everything).not.toContain(forbidden);
    }
    expect(captured(spy).map((l) => l.event)).toEqual(expect.arrayContaining(["n8n_callback_signature_rejected", "n8n_callback_unparseable"]));
  });

  it("keeps the event names it always had", async () => {
    const source = readFileSync(new URL("../src/routes/n8n.ts", import.meta.url), "utf8");
    for (const event of [
      "n8n_callback_signature_rejected",
      "n8n_callback_unparseable",
      "n8n_callback_invalid",
      "n8n_callback_stale",
      "n8n_callback_unknown_execution",
      "n8n_callback_duplicate",
      "n8n_callback_not_eligible",
      "n8n_callback_applied",
    ]) {
      expect(source, event).toContain(`logEvent("${event}"`);
    }
    expect(source).not.toMatch(/console\.(log|warn|error)/);
  });

  it("a logger that throws does not stop the task from being settled, or the callback from answering 200", async () => {
    log = () => {
      throw new Error("stream closed");
    };
    seedRun("r3");

    const res = await callback({ executionId: "r3" });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ applied: true });
    expect(repo.executions.find((e) => e.id === "r3")!.status).toBe("SUCCEEDED");
    expect(settled).toEqual([{ userId: "user-1", toolExecutionId: "tool-exec-r3", status: "SUCCEEDED" }]);
  });

  it("a closed standard output does not stop it either (the default path)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {
      throw new Error("EPIPE");
    });
    seedRun("r4");

    const res = await callback({ executionId: "r4" });

    expect(res.status).toBe(200);
    expect(settled).toHaveLength(1);
    expect(repo.executions.find((e) => e.id === "r4")!.status).toBe("SUCCEEDED");
  });

  it("a rejected signature is still refused when the logger is broken", async () => {
    log = () => {
      throw new Error("stream closed");
    };
    seedRun("r5");
    const res = await callback({ executionId: "r5" }, { signature: "sha256=wrong" });
    expect(res.status).toBe(401);
    expect(repo.executions.find((e) => e.id === "r5")!.status).toBe("TRIGGERED");
  });
});

describe("the sweeper's fallback writes through the operational log, and cannot be stopped by it", () => {
  const lifecycle = {
    trackExecution: () => ({ complete: () => {} }),
    canAcceptNewWork: () => true,
    onStateChange: () => () => {},
  } as never;

  it("the default sink is the operational log: timestamped, attributed, redacted", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    startN8nExecutionSweep({ sweep: { sweep: async () => ({ timedOut: 0, notSent: 0 }) } as never, lifecycle, intervalMs: 0 });

    const line = captured(spy).find((l) => l.event === "n8n_execution_sweep_disabled")!;
    expect(line).toMatchObject({ level: "info", service: "jarvis-api", component: "n8n-execution-sweep" });
    expect(typeof line.timestamp).toBe("string");
  });

  it("a logger that throws neither ends the timer nor skips the sweep", async () => {
    const sweep = vi.fn(async () => ({ timedOut: 2, notSent: 1 }));
    const scheduler = startN8nExecutionSweep({
      sweep: { sweep } as never,
      lifecycle,
      intervalMs: 3_600_000,
      log: () => {
        throw new Error("stream closed");
      },
    });

    await expect(scheduler.sweep()).resolves.toBeUndefined();
    await scheduler.stop();
    expect(sweep).toHaveBeenCalled();
  });

  it("a sweep that fails is still reported, and a broken logger does not turn that into a crash", async () => {
    const lines: string[] = [];
    const failing = startN8nExecutionSweep({
      sweep: { sweep: async () => Promise.reject(new Error("db down: postgres://u:p@h/db")) } as never,
      lifecycle,
      intervalMs: 3_600_000,
      log: (level, event, meta) => lines.push(JSON.stringify({ level, event, meta })),
    });
    await failing.sweep();
    await failing.stop();
    expect(lines.join("\n")).toContain("n8n_execution_sweep_error");
    expect(lines.join("\n")).not.toContain("postgres://"); // the error's text is never logged

    const broken = startN8nExecutionSweep({
      sweep: { sweep: async () => Promise.reject(new Error("db down")) } as never,
      lifecycle,
      intervalMs: 3_600_000,
      log: () => {
        throw new Error("stream closed");
      },
    });
    await expect(broken.sweep()).resolves.toBeUndefined();
    await broken.stop();
  });

  it("has no bare console call left", () => {
    const source = readFileSync(new URL("../src/services/n8n-execution-sweeper.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/console\.(log|warn|error)/);
  });
});

describe("start-up", () => {
  it("says n8n routes are off through the operational log, with the state and field NAMES but no value", () => {
    const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
    expect(source).toContain('operationalLog.child("n8n").info("n8n_routes_disabled"');
    expect(source).not.toMatch(/console\.log\(JSON\.stringify\(\{\s*level: "info",\s*event: "n8n_routes_disabled"/);
    // Mounted only for a configuration the validator accepts.
    expect(source).toContain('if (inspectN8nConfig().state === "VALID") {');
  });
});

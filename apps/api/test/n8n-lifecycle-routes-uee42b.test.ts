// ---------------------------------------------------------------------------
// UEE-4.2B — the n8n callback route and the run readers, over real HTTP.
//
// The route runs against the in-memory repository (same conditional-write rules
// as the Prisma one; PostgreSQL proves the database's own races in
// packages/db). Signatures are computed with a synthetic secret. No n8n, no
// network beyond loopback.
// ---------------------------------------------------------------------------

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createN8nConfig, signCallback } from "@jarvis/n8n";
import { InMemoryN8nRepository } from "@jarvis/tools";
import { createN8nRouter, type N8nRunSettledInfo } from "../src/routes/n8n.js";
import { N8nExecutionSweep } from "../src/services/n8n-execution-sweeper.js";

const http = globalThis.fetch.bind(globalThis);
const SECRET = "test-callback-secret";
const MIN = 60_000;
const NOW = new Date("2026-11-20T12:00:00Z");

const config = createN8nConfig({ baseUrl: "https://n8n.internal.test", apiKey: "test-api-key", callbackSecret: SECRET, callbackMaxAgeMs: 300_000 });
const tokenService = {
  verifyAccessToken: (token: string) => {
    const userId = token.replace(/^tok-/, "");
    return userId ? { userId, role: "owner", email: `${userId}@test.local` } : null;
  },
};

let server: Server;
let base = "";
let repo: InMemoryN8nRepository;
let audits: Array<Record<string, any>>;
let settled: N8nRunSettledInfo[];
let hook: (info: N8nRunSettledInfo) => Promise<void>;
let clock = NOW;

function seedRun(id: string, userId = "user-1", over: Record<string, unknown> = {}) {
  repo.executions.push({
    id,
    userId,
    workflowId: "wf-1",
    idempotencyKey: `key-${id}`,
    remoteExecutionId: null,
    status: "TRIGGERED",
    payloadHash: "h".repeat(64),
    callbackEventId: null,
    resultSummary: null,
    errorCode: null,
    traceId: `trace-${id}`,
    triggeredAt: new Date(NOW.getTime() - 60 * MIN),
    completedAt: null,
    transmittedAt: new Date(NOW.getTime() - 60 * MIN),
    timedOutAt: null,
    toolExecutionId: `tool-exec-${id}`,
    ...over,
  } as never);
}

beforeEach(() => {
  repo = new InMemoryN8nRepository();
  repo.now = () => clock;
  clock = NOW;
  audits = [];
  settled = [];
  hook = async (info) => void settled.push(info);
});

beforeAll(() => {
  const app = express();
  app.use("/api/v1/n8n", (req, res, next) =>
    createN8nRouter({ tokenService } as never, {
      repo,
      config,
      auditLogger: { log: async (entry: never) => void audits.push(entry) },
      now: () => NOW,
      onRunSettled: (info) => hook(info),
    })(req, res, next)
  );
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

let evt = 0;
async function callback(body: Record<string, unknown>, opts: { secret?: string; sign?: boolean } = {}) {
  const payload = { eventId: `evt-${++evt}`, status: "success", timestamp: new Date(NOW.getTime() - 30_000).toISOString(), ...body };
  const raw = JSON.stringify(payload);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.sign !== false) headers["x-jarvis-signature"] = signCallback(raw, opts.secret ?? SECRET);
  const res = await http(`${base}/api/v1/n8n/callback`, { method: "POST", headers, body: raw });
  return { status: res.status, body: (await res.json()) as Record<string, any>, payload };
}

/** Time the run out through the real sweep, 45 minutes after it was triggered. */
async function timeOut(runId: string) {
  repo.executions.find((e) => e.id === runId)!.triggeredAt = new Date(NOW.getTime() - 45 * MIN);
  const sweep = new N8nExecutionSweep({ repo, now: () => NOW, auditLogger: { log: async (entry: never) => void audits.push(entry) } });
  return sweep.sweep();
}
const run = (id: string) => repo.executions.find((e) => e.id === id)!;

describe("a valid signed late callback reconciles a TIMED_OUT run", () => {
  it("TIMED_OUT → SUCCEEDED, with the timeout kept in the audit history and on the row", async () => {
    seedRun("r1");
    expect(await timeOut("r1")).toMatchObject({ timedOut: 1, notSent: 0 });
    expect(run("r1").status).toBe("TIMED_OUT");
    const timedOutAt = run("r1").timedOutAt;
    expect(timedOutAt).not.toBeNull();

    const res = await callback({ executionId: "r1", status: "success", summary: "finished late" });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ applied: true, status: "success" });
    expect(run("r1")).toMatchObject({ status: "SUCCEEDED", resultSummary: "finished late" });
    expect(run("r1").timedOutAt).toEqual(timedOutAt);

    // Both events are in the audit trail: the timeout, then the reconciling callback.
    expect(audits.map((a) => a.action)).toEqual(["n8n.execution.timed_out", "n8n.callback"]);
    expect(audits[0]).toMatchObject({ userId: "user-1", toolId: "n8n.trigger", metadata: { executionId: "r1" } });
    expect(audits[1]).toMatchObject({ userId: "user-1", result: "success", metadata: { reconciledFrom: "TIMED_OUT" } });
    expect(settled).toEqual([{ userId: "user-1", toolExecutionId: "tool-exec-r1", status: "SUCCEEDED", reconciledFrom: "TIMED_OUT" }]);
  });

  it("TIMED_OUT → FAILED", async () => {
    seedRun("r2");
    await timeOut("r2");
    const res = await callback({ executionId: "r2", status: "error" });
    expect(res.body.data).toMatchObject({ applied: true, status: "error" });
    expect(run("r2")).toMatchObject({ status: "FAILED", errorCode: "WORKFLOW_FAILED" });
    expect(audits.at(-1)).toMatchObject({ result: "failure", metadata: { reconciledFrom: "TIMED_OUT" } });
    expect(settled[0]).toMatchObject({ status: "FAILED", reconciledFrom: "TIMED_OUT" });
  });

  it("an ordinary callback for a waiting run is not described as a reconciliation", async () => {
    seedRun("r3");
    await callback({ executionId: "r3" });
    expect(audits[0]!.metadata).not.toHaveProperty("reconciledFrom");
    expect(settled[0]).not.toHaveProperty("reconciledFrom");
  });
});

describe("invalid, stale and repeated callbacks are rejected safely", () => {
  it.each([
    ["a wrong secret", { secret: "not-the-secret" }],
    ["an unsigned body", { sign: false }],
  ])("%s → 401, and nothing changes", async (_label, opts) => {
    seedRun("r4");
    await timeOut("r4");
    const res = await callback({ executionId: "r4" }, opts);
    expect(res.status).toBe(401);
    expect(res.body.error.message).toBe("Invalid signature");
    expect(run("r4").status).toBe("TIMED_OUT");
    expect(settled).toHaveLength(0);
    expect(audits.filter((a) => a.action === "n8n.callback")).toHaveLength(0);
  });

  it("a tampered body under a captured signature is rejected", async () => {
    seedRun("r5");
    const good = JSON.stringify({ eventId: "e-tamper", executionId: "r5", status: "success", timestamp: new Date(NOW.getTime() - 1000).toISOString() });
    const signature = signCallback(good, SECRET);
    const res = await http(`${base}/api/v1/n8n/callback`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-jarvis-signature": signature },
      body: good.replace("success", "error"),
    });
    expect(res.status).toBe(401);
    expect(run("r5").status).toBe("TRIGGERED");
  });

  it("a correctly signed but STALE callback does not settle a timed-out run", async () => {
    seedRun("r6");
    await timeOut("r6");
    const res = await callback({ executionId: "r6", timestamp: new Date(NOW.getTime() - 3_600_000).toISOString() });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ applied: false, reason: "stale" });
    expect(run("r6").status).toBe("TIMED_OUT");
    expect(settled).toHaveLength(0);
  });

  it.each([
    ["a status other than success or error", { executionId: "r7", status: "TIMED_OUT" }],
    ["a status that tries to set a state directly", { executionId: "r7", status: "SUCCEEDED" }],
    ["no execution id", { status: "success" }],
  ])("%s → 400, and the run keeps its state", async (_label, body) => {
    seedRun("r7");
    const res = await callback(body);
    expect(res.status).toBe(400);
    expect(run("r7").status).toBe("TRIGGERED");
  });

  it("an unknown run id is answered 200 so n8n stops retrying, and nothing is written", async () => {
    const res = await callback({ executionId: "no-such-run" });
    expect(res.body.data).toMatchObject({ applied: false, reason: "unknown_execution" });
    expect(settled).toHaveLength(0);
  });

  it("a redelivered event id is idempotent: applied once, one audit row, one task resolution", async () => {
    seedRun("r8");
    const first = await callback({ executionId: "r8", eventId: "same-event" });
    const again = await callback({ executionId: "r8", eventId: "same-event" });
    expect(first.body.data.applied).toBe(true);
    expect(again.body.data).toMatchObject({ applied: false, reason: "duplicate" });
    expect(audits.filter((a) => a.action === "n8n.callback")).toHaveLength(1);
    expect(settled).toHaveLength(1);
  });

  it("a second, different event for a settled run is refused and the run is not rewritten", async () => {
    seedRun("r9");
    await callback({ executionId: "r9", status: "success" });
    const second = await callback({ executionId: "r9", status: "error" });
    expect(second.body.data.applied).toBe(false);
    expect(run("r9").status).toBe("SUCCEEDED");
    expect(settled).toHaveLength(1);
  });

  it("a run that already FAILED at the door is not_eligible: nothing is written and no task is touched", async () => {
    seedRun("r10", "user-1", { status: "FAILED", errorCode: "INVALID_REQUEST", completedAt: NOW });
    const res = await callback({ executionId: "r10", status: "success" });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ applied: false, reason: "not_eligible" });
    expect(run("r10")).toMatchObject({ status: "FAILED", errorCode: "INVALID_REQUEST", callbackEventId: null });
    expect(settled).toHaveLength(0);
  });

  it("concurrent callbacks: exactly one accepted transition", async () => {
    seedRun("r11");
    const results = await Promise.all([
      callback({ executionId: "r11", status: "success" }),
      callback({ executionId: "r11", status: "error" }),
      callback({ executionId: "r11", status: "success" }),
    ]);
    expect(results.filter((r) => r.body.data.applied)).toHaveLength(1);
    expect(settled).toHaveLength(1);
    expect(["SUCCEEDED", "FAILED"]).toContain(run("r11").status);
  });
});

describe("attribution and the task hook", () => {
  it("attribution comes from the run's row, never from the payload", async () => {
    seedRun("r12", "user-2");
    await callback({ executionId: "r12", userId: "user-1", tenantId: "attacker", toolExecutionId: "forged" });
    expect(audits[0]).toMatchObject({ userId: "user-2" });
    expect(settled).toEqual([{ userId: "user-2", toolExecutionId: "tool-exec-r12", status: "SUCCEEDED" }]);
  });

  it("a hook that throws never turns a delivered callback into a failure", async () => {
    hook = vi.fn(async () => {
      throw new Error("task store down");
    });
    seedRun("r13");
    const res = await callback({ executionId: "r13" });
    expect(res.status).toBe(200);
    expect(res.body.data.applied).toBe(true);
    expect(run("r13").status).toBe("SUCCEEDED");
  });

  it("the hook is told ids and a verdict only: nothing the workflow said", async () => {
    seedRun("r14");
    await callback({ executionId: "r14", summary: "secret summary", errorMessage: "Bearer sk-live-LEAK" });
    expect(JSON.stringify(settled)).not.toMatch(/secret summary|sk-live|Bearer/);
  });
});

describe("what the readers expose, and to whom", () => {
  async function get(path: string, userId: string) {
    const res = await http(`${base}/api/v1/n8n${path}`, { headers: { authorization: `Bearer tok-${userId}` } });
    return { status: res.status, body: (await res.json()) as Record<string, any>, raw: "" };
  }

  it("shows the lifecycle, including when a run timed out, and nothing internal", async () => {
    seedRun("r15");
    await timeOut("r15");
    const res = await get("/executions/r15", "user-1");
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ id: "r15", status: "TIMED_OUT" });
    expect(res.body.data.timedOutAt).toBe(NOW.toISOString());
    for (const secret of ["idempotencyKey", "payloadHash", "toolExecutionId", "transmittedAt", "callbackEventId", "tool-exec-r15", "key-r15"]) {
      expect(JSON.stringify(res.body)).not.toContain(secret);
    }
  });

  it("another account's run is NOT FOUND by id and absent from the list", async () => {
    seedRun("r16", "user-1");
    expect((await get("/executions/r16", "user-2")).status).toBe(404);
    const list = await get("/executions", "user-2");
    expect(list.body.data.executions).toEqual([]);
  });

  it("requires a token", async () => {
    const res = await http(`${base}/api/v1/n8n/executions`);
    expect(res.status).toBe(401);
  });
});

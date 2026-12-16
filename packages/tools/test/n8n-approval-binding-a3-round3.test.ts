// ---------------------------------------------------------------------------
// A3 remediation, round 3 — a replay never claims; the run, the journal and the
// tool's answer agree; the order search yields to the event loop and measures
// bytes; a workflow id is a plain id. Interleavings are forced with a gate, not
// hoped for. Real tool, in-memory repository: this proves the application logic,
// NOT PostgreSQL concurrency. No network, no database.
//
// The file name keeps `n8n-approval-binding-a3` so CI's selector runs it.
// ---------------------------------------------------------------------------

import { describe, it, expect } from "vitest";
import { type N8nExecutionRecord, type N8nExecutionStatus, type N8nWorkflowRecord, type ToolContext } from "@jarvis/core";
import { N8nTriggerWorkflowTool, type N8nTriggerOptions, type N8nTriggerProvider } from "../src/tools/n8n-tools.js";
import { InMemoryN8nRepository, VolatileN8nApprovals, MockN8nProvider, mockKeyDeriver } from "../src/tools/n8n-mock.js";
import { runWithCardConfirmation } from "../src/n8n-card-confirmation.js";

const ROW: N8nWorkflowRecord = {
  id: "wf-1", userId: "user-1", name: "Delete old invoices", webhookPath: "p-1", isActive: true,
  createdAt: new Date(), tenantId: "org-1", instanceKey: "instance-a", libraryVersionId: "v1",
};
const classified = (over: Record<string, unknown>) => Object.assign(new Error("failed"), { classified: over });

function newRepo() {
  const repo = new InMemoryN8nRepository();
  repo.workflows = [{ ...ROW }];
  return repo;
}

function setup(provider: N8nTriggerProvider, repo: InMemoryN8nRepository) {
  const approvals = new VolatileN8nApprovals();
  const tool = new N8nTriggerWorkflowTool(provider, repo, mockKeyDeriver, undefined, undefined, undefined, { approvals, journal: approvals.journal });
  const run = async (params: Record<string, unknown>, signal?: AbortSignal) => {
    const id = approvals.approve("user-1", params, repo.workflows[0]!);
    const result = await runWithCardConfirmation({ approvalId: id, userId: "user-1" }, () => tool.execute(params, { userId: "user-1", approvalId: id, ...(signal ? { signal } : {}) } as ToolContext));
    const journal = await approvals.journal.findByIdempotentKey("user-1", "n8n.trigger", `n8n.trigger:${id}`);
    return { result, journal: journal?.status, approval: approvals.status(id) };
  };
  return { tool, approvals, run };
}

const call = (payload: unknown) => ({ workflowId: "wf-1", payload });

function legacyRun(repo: InMemoryN8nRepository, payload: unknown, status: N8nExecutionStatus, transmitted: boolean): N8nExecutionRecord {
  const payloadHash = mockKeyDeriver.hashPayload(payload);
  const record: N8nExecutionRecord = {
    id: `legacy-${repo.executions.length + 1}`, userId: "user-1", workflowId: "wf-1",
    idempotencyKey: mockKeyDeriver.buildIdempotencyKey("user-1", "wf-1", payloadHash), payloadHash, status,
    remoteExecutionId: null, callbackEventId: null, resultSummary: null, errorCode: null, traceId: "t",
    triggeredAt: new Date(0), completedAt: null, transmittedAt: transmitted ? new Date() : null, timedOutAt: null,
    toolExecutionId: null, lifecycleVersion: 1,
  };
  repo.executions.push(record);
  return record;
}

const BA = { b: 2, a: 1 };
const AB = { a: 1, b: 2 };

describe("F4 — the sweep between one request's history read and its claim", () => {
  /**
   * A reads the history (the earlier run looks in flight) and is held while it
   * spends its approval, before it claims or replays anything. The sweep fails
   * that run as never sent; B arrives and runs completely; A goes on.
   */
  async function interleave(first: unknown, second: unknown) {
    const repo = newRepo();
    const old = legacyRun(repo, BA, "TRIGGERED", false);
    const provider = new MockN8nProvider();
    const a = setup(provider, repo);
    let release!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const held = new Promise<void>((resolve) => (reached = resolve));
    const consume = a.approvals.consumeForExecution.bind(a.approvals);
    a.approvals.consumeForExecution = async (input) => {
      reached();
      await gate;
      return consume(input);
    };

    const running = a.run(call(first));
    await held;
    await repo.failUntransmitted(new Date(), 10);
    const b = await setup(provider, repo).run(call(second));
    release();
    return { repo, old, provider, a: await running, b };
  }

  it.each([["the sorted order", AB, AB], ["the earlier order", BA, BA], ["different orders", AB, BA]])(
    "sends exactly once with both requests in %s",
    async (_label, first, second) => {
      const { repo, old, provider, a, b } = await interleave(first, second);
      expect(provider.triggered).toHaveLength(1);
      expect(b.result.success).toBe(true);
      // A replayed what it had found: it claimed nothing and says nothing was sent.
      expect(a.result.success).toBe(false);
      expect(a.result.error).toMatch(/never left/);
      expect(a.journal).toBe("FAILED");
      // The earlier record is neither retired nor rewritten by A.
      expect(repo.executions.find((e) => e.id === old.id)!.idempotencyKey).toBe(old.idempotencyKey);
      expect(repo.executions).toHaveLength(2);
    }
  );

  it("lets a later, freshly approved request find the run that was sent", async () => {
    const { repo, provider } = await interleave(AB, AB);
    await setup(provider, repo).run(call(AB));
    expect(provider.triggered).toHaveLength(1);
  });

  it("never claims for an earlier run it found, whatever happened to it meanwhile", async () => {
    const repo = newRepo();
    legacyRun(repo, BA, "TRIGGERED", false);
    let claims = 0;
    const begin = repo.beginExecution.bind(repo);
    repo.beginExecution = async (input) => (claims++, begin(input));
    const provider = new MockN8nProvider();
    const outcome = await setup(provider, repo).run(call(AB));
    expect([claims, provider.triggered.length]).toEqual([0, 0]);
    expect(outcome.result.success).toBe(false);
    expect(outcome.result.metadata?.outcome).toBe("unknown");
    expect(outcome.journal).toBe("UNKNOWN");
  });

  it("says unknown when the run it found can no longer be read", async () => {
    const repo = newRepo();
    legacyRun(repo, BA, "TRIGGERED", true);
    repo.findExecutionForUser = async () => {
      throw new Error("down");
    };
    const provider = new MockN8nProvider();
    const outcome = await setup(provider, repo).run(call(AB));
    expect(provider.triggered).toHaveLength(0);
    expect([outcome.result.success, outcome.result.metadata?.outcome, outcome.journal]).toEqual([false, "unknown", "UNKNOWN"]);
  });
});

describe("F7 — run, journal and tool result agree with a callback", () => {
  async function callbackThen(status: "success" | "error", after: Error | null) {
    const repo = newRepo();
    const provider: N8nTriggerProvider = {
      async triggerWorkflow(_path, _payload, correlation, options?: N8nTriggerOptions) {
        await options?.beforeSend?.();
        await repo.applyCallback({ eventId: "e1", executionId: correlation.executionId, status, remoteExecutionId: null, summary: null, errorMessage: null, timestamp: new Date() });
        if (after) throw after;
        return { remoteExecutionId: null, responseSummary: null };
      },
    };
    const outcome = await setup(provider, repo).run(call({}));
    return [repo.executions[0]!.status, outcome.journal, outcome.result.success, outcome.result.metadata?.outcome === "unknown"];
  }
  const AMBIGUOUS = classified({ code: "TOOL_TIMEOUT", sideEffectPossible: true });
  const REJECTED = classified({ code: "AUTHORIZATION_FAILED", sideEffectPossible: false });

  it.each([["an ambiguous transport error", AMBIGUOUS], ["a transport rejection", REJECTED], ["a normal webhook answer", null]])(
    "success callback, then %s: succeeded everywhere",
    async (_label, after) => expect(await callbackThen("success", after)).toEqual(["SUCCEEDED", "SUCCEEDED", true, false])
  );

  it.each([["an ambiguous transport error", AMBIGUOUS], ["a transport rejection", REJECTED], ["a normal webhook answer", null]])(
    "error callback, then %s: failed everywhere",
    async (_label, after) => expect(await callbackThen("error", after)).toEqual(["FAILED", "FAILED", false, false])
  );

  it("keeps UNKNOWN everywhere when no callback settled it", async () => {
    const repo = newRepo();
    const outcome = await setup(new MockN8nProvider({ throwOnTrigger: AMBIGUOUS }), repo).run(call({}));
    expect([repo.executions[0]!.status, outcome.journal, outcome.result.success, outcome.result.metadata?.outcome]).toEqual(["TRIGGERED", "UNKNOWN", false, "unknown"]);
  });
});

describe("F8 — the order search does not hold the event loop, and counts bytes", () => {
  /** 512 orders over a 60 KB payload: inside both limits, formerly one long block. */
  const worst = () => ({ i: [...Array.from({ length: 9 }, () => ({ b: 1, a: 1 })), ...Array<number>(30_000).fill(1)] });

  async function measure(payload: unknown, signal?: AbortSignal) {
    const repo = newRepo();
    legacyRun(repo, { other: 1 }, "SUCCEEDED", true);
    const provider = new MockN8nProvider();
    let ticks = 0;
    let longest = 0;
    let last = performance.now();
    const timer = setInterval(() => {
      ticks++;
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 5);
    const outcome = await setup(provider, repo).run(call(payload), signal);
    clearInterval(timer);
    return { ticks, longest, outcome, sent: provider.triggered.length };
  }

  it("lets timers run during a worst-case search", async () => {
    const { ticks, longest, sent } = await measure(worst());
    expect(sent).toBe(1);
    expect(ticks).toBeGreaterThan(0);
    // Generous for a loaded machine; the point is that no gap approaches a second.
    expect(longest).toBeLessThan(750);
  }, 30_000);

  it("stops, sending and spending nothing, when the call is abandoned during the search", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 1);
    const { outcome, sent } = await measure(worst(), controller.signal);
    expect(sent).toBe(0);
    expect(outcome.approval).toBe("approved");
  }, 30_000);

  it("still finds an earlier order deep in that payload", async () => {
    const stored = worst();
    stored.i[8] = BA as never;
    const asked = worst();
    asked.i[8] = AB as never;
    const repo = newRepo();
    legacyRun(repo, stored, "TRIGGERED", true);
    const provider = new MockN8nProvider();
    await setup(provider, repo).run(call(asked));
    expect(provider.triggered).toHaveLength(0);
  }, 30_000);

  it("applies the 32 MB limit to bytes, not characters", async () => {
    // 40,320 orders: under the limit counted in characters, over it in bytes.
    const payload = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`k${i}`, "é".repeat(60)]));
    const text = JSON.stringify(payload);
    expect(40_320 * text.length).toBeLessThan(32 * 1024 * 1024);
    expect(40_320 * Buffer.byteLength(text, "utf8")).toBeGreaterThan(32 * 1024 * 1024);
    const { outcome, sent } = await measure(payload);
    expect(sent).toBe(0);
    expect(outcome.result.error).toMatch(/cannot be compared/);
    expect(outcome.approval).toBe("approved");
  }, 30_000);
});

describe("F9 — a workflow id is a plain id", () => {
  it.each([
    ["a number", 5], ["a boolean", true], ["an object", { id: "wf-1" }], ["an array", ["wf-1"]], ["null", null], ["empty", ""],
    ["blank", "   "], ["padded", " wf-1 "], ["a path", "../wf-1"], ["a newline", "wf-1\nwf-2"], ["too long", "x".repeat(101)],
  ])("refuses %s before and at execution, sending and spending nothing", async (_label, workflowId) => {
    const repo = newRepo();
    const provider = new MockN8nProvider();
    const t = setup(provider, repo);
    expect(t.tool.validate({ workflowId })).toBe(false);
    const outcome = await t.run({ workflowId: workflowId as never });
    expect(outcome.result.success).toBe(false);
    expect(outcome.approval).toBe("approved");
    expect(provider.triggered).toHaveLength(0);
  });

  it("accepts the ids the server issues", () => {
    const { tool } = setup(new MockN8nProvider(), newRepo());
    for (const workflowId of ["wf-1", "cmabc123def456ghi789jkl0", "wf_2"]) expect(tool.validate({ workflowId })).toBe(true);
  });
});

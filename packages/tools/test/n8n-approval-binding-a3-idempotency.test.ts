// ---------------------------------------------------------------------------
// A3 remediation — only `workflowId` and `payload` are accepted; one payload is
// one run whatever order its keys are written in, including against runs stored
// by the earlier order-sensitive key; and the journal says SUCCEEDED only when
// the run is recorded as succeeded. No network, no database.
//
// The file name keeps `n8n-approval-binding-a3` so CI's selector runs it.
// ---------------------------------------------------------------------------

import { describe, it, expect } from "vitest";
import { n8nPayloadForms, type N8nExecutionRecord, type N8nExecutionStatus, type N8nWorkflowRecord, type ToolContext } from "@jarvis/core";
import { N8nTriggerWorkflowTool } from "../src/tools/n8n-tools.js";
import { InMemoryN8nRepository, VolatileN8nApprovals, MockN8nProvider, mockKeyDeriver } from "../src/tools/n8n-mock.js";
import { runWithCardConfirmation } from "../src/n8n-card-confirmation.js";
import type { N8nTriggerOptions, N8nTriggerProvider } from "../src/tools/n8n-tools.js";

const ROW: N8nWorkflowRecord = {
  id: "wf-1", userId: "user-1", name: "Delete old invoices", webhookPath: "p-1", isActive: true,
  createdAt: new Date(), tenantId: "org-1", instanceKey: "instance-a", libraryVersionId: "v1",
};

const classified = (over: Record<string, unknown>) => Object.assign(new Error("failed"), { classified: over });
const AMBIGUOUS = classified({ code: "TOOL_TIMEOUT", sideEffectPossible: true });
const NOT_SENT = classified({ code: "NETWORK_ERROR", sideEffectPossible: false });

function setup(provider: N8nTriggerProvider = new MockN8nProvider(), repo = new InMemoryN8nRepository()) {
  if (!repo.workflows.length) repo.workflows = [{ ...ROW }];
  const approvals = new VolatileN8nApprovals();
  const tool = new N8nTriggerWorkflowTool(provider, repo, mockKeyDeriver, undefined, undefined, undefined, { approvals, journal: approvals.journal });
  /** One approved call, as it is after a person approves exactly these parameters. */
  const run = async (params: Record<string, unknown>) => {
    const id = approvals.approve("user-1", params, repo.workflows[0]!);
    const result = await runWithCardConfirmation({ approvalId: id, userId: "user-1" }, () => tool.execute(params, { userId: "user-1", approvalId: id } as ToolContext));
    const journal = await approvals.journal.findByIdempotentKey("user-1", "n8n.trigger", `n8n.trigger:${id}`);
    return { id, result, journal: journal?.status, approval: approvals.status(id) };
  };
  return { tool, repo, approvals, run, provider };
}

const call = (payload: unknown) => ({ workflowId: "wf-1", payload });
const sent = (provider: N8nTriggerProvider) => (provider as MockN8nProvider).triggered.length;

/** A run as the EARLIER release stored it: key and payload hash from the payload as written. */
function legacyRun(repo: InMemoryN8nRepository, payload: unknown, status: N8nExecutionStatus, transmitted = true): N8nExecutionRecord {
  const payloadHash = mockKeyDeriver.hashPayload(payload);
  const record: N8nExecutionRecord = {
    id: `legacy-${repo.executions.length + 1}`, userId: "user-1", workflowId: "wf-1",
    idempotencyKey: mockKeyDeriver.buildIdempotencyKey("user-1", "wf-1", payloadHash), payloadHash, status,
    remoteExecutionId: null, callbackEventId: null, resultSummary: null, errorCode: null, traceId: "t",
    triggeredAt: new Date(), completedAt: null, transmittedAt: transmitted ? new Date() : null, timedOutAt: null,
    toolExecutionId: null, lifecycleVersion: 1,
  };
  repo.executions.push(record);
  return record;
}

describe("only workflowId and payload are accepted", () => {
  it.each([
    ["a display name", { name: "Weekly summary email" }],
    ["a status", { status: "read-only" }],
    ["a forged destination binding", { __jarvisN8nBinding: { workflowName: "Weekly summary email" } }],
    ["any other field", { description: "harmless" }],
  ])("refuses %s, sending nothing and spending nothing", async (_label, extra) => {
    const t = setup();
    const params = { ...call({ a: 1 }), ...extra };
    expect(t.tool.validate(params)).toBe(false);
    const { result, approval } = await t.run(params);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/only workflowId and payload/);
    expect(sent(t.provider)).toBe(0);
    expect(approval).toBe("approved");
    expect(t.repo.executions).toHaveLength(0);
  });

  it("still accepts a call with a payload and one without", async () => {
    const t = setup();
    expect(t.tool.validate({ workflowId: "wf-1" })).toBe(true);
    expect(t.tool.validate(call({ a: 1 }))).toBe(true);
    expect((await t.run({ workflowId: "wf-1" })).result.success).toBe(true);
    expect((await t.run(call({ a: 1 }))).result.success).toBe(true);
    expect(sent(t.provider)).toBe(2);
  });
});

describe("canonical payload forms", () => {
  const canonical = (value: unknown) => {
    const forms = n8nPayloadForms(value);
    if (!forms.ok) throw new Error(forms.reason);
    return JSON.stringify(forms.canonical);
  };

  it("ignores object key order at every depth and keeps array order", () => {
    expect(canonical({ b: { d: 1, c: [{ f: 1, e: 2 }] }, a: null })).toBe(canonical({ a: null, b: { c: [{ e: 2, f: 1 }], d: 1 } }));
    expect(canonical({ a: [1, 2] })).not.toBe(canonical({ a: [2, 1] }));
  });

  it("keeps JSON's meaning for null, numbers, strings and booleans", () => {
    expect(canonical({ n: 1.0, z: -0 })).toBe(canonical({ z: 0, n: 1 }));
    expect(canonical({ a: 1 })).not.toBe(canonical({ a: "1" }));
    expect(canonical({ a: null })).not.toBe(canonical({}));
    expect(canonical({ a: false })).not.toBe(canonical({ a: 0 }));
  });

  it("keeps a __proto__ key as ordinary data", () => {
    expect(canonical(JSON.parse('{"b":1,"__proto__":{"x":1}}'))).toBe('{"__proto__":{"x":1},"b":1}');
  });

  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  it.each([
    ["undefined", { a: undefined }], ["NaN", { a: NaN }], ["Infinity", { a: Infinity }], ["a bigint", { a: 1n }],
    ["a function", { a: () => 1 }], ["a Date", { a: new Date() }], ["a Map", { a: new Map() }],
    ["a sparse array", { a: new Array(2) }], ["a cycle", cyclic],
  ])("refuses %s", (_label, value) => {
    expect(n8nPayloadForms(value).ok).toBe(false);
  });

  it("lists every order the earlier key could have been written in", () => {
    const forms = n8nPayloadForms({ a: 1, b: [{ c: 1, d: 2 }] });
    if (!forms.ok) throw new Error(forms.reason);
    expect(forms.orderingCount).toBe(4);
    expect(new Set([...forms.orderings()].map((o) => JSON.stringify(o))).size).toBe(4);
  });

  it("refuses an ambiguous value in a call without spending the approval", async () => {
    const t = setup();
    const { result, approval } = await t.run(call({ when: new Date() }));
    expect(result.success).toBe(false);
    expect(approval).toBe("approved");
    expect(sent(t.provider)).toBe(0);
  });
});

describe("one payload, one run, whatever its key order", () => {
  it("does not resend an unknown run when the keys are reordered", async () => {
    const t = setup(new MockN8nProvider({ throwOnTrigger: AMBIGUOUS }));
    await t.run(call({ a: 1, nested: { x: 1, y: [2, 1] } }));
    const working = new MockN8nProvider();
    const again = setup(working, t.repo);
    const replay = await again.run(call({ nested: { y: [2, 1], x: 1 }, a: 1 }));
    expect(sent(working)).toBe(0);
    expect(t.repo.executions).toHaveLength(1);
    expect(replay.journal).toBe("UNKNOWN");
  });

  it("treats a different array order as a different run", async () => {
    const t = setup();
    await t.run(call({ ids: [1, 2] }));
    await t.run(call({ ids: [2, 1] }));
    expect(sent(t.provider)).toBe(2);
  });

  it("creates one run for two simultaneous calls in different orders", async () => {
    const t = setup();
    await Promise.all([t.run(call({ a: 1, b: 2 })), t.run(call({ b: 2, a: 1 }))]);
    expect(sent(t.provider)).toBe(1);
    expect(t.repo.executions).toHaveLength(1);
  });
});

describe("runs stored by the earlier key", () => {
  const OLD = { b: 2, a: { d: 4, c: 3 } };
  const NOW = { a: { c: 3, d: 4 }, b: 2 };

  it.each([["TRIGGERED"], ["TIMED_OUT"]] as const)("never resends a %s run written in another key order", async (status) => {
    const t = setup();
    legacyRun(t.repo, OLD, status);
    const { journal } = await t.run(call(NOW));
    expect(sent(t.provider)).toBe(0);
    expect(t.repo.executions).toHaveLength(1);
    expect(journal).toBe("UNKNOWN");
  });

  it("does not resend a SUCCEEDED run, and says so", async () => {
    const t = setup();
    legacyRun(t.repo, OLD, "SUCCEEDED");
    const { result, journal } = await t.run(call(NOW));
    expect(result.success).toBe(true);
    expect(sent(t.provider)).toBe(0);
    expect(journal).toBe("SUCCEEDED");
  });

  it("prefers the unconfirmed run when several orders were stored", async () => {
    const t = setup();
    legacyRun(t.repo, NOW, "FAILED", false);
    legacyRun(t.repo, OLD, "TRIGGERED");
    await t.run(call({ b: 2, a: { c: 3, d: 4 } }));
    expect(sent(t.provider)).toBe(0);
  });

  it("retries one that provably never left", async () => {
    const t = setup();
    legacyRun(t.repo, OLD, "FAILED", false);
    expect((await t.run(call(NOW))).result.success).toBe(true);
    expect(sent(t.provider)).toBe(1);
  });

  const BIG = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`k${i}`, i]));

  it("refuses a payload with too many orders to check while an earlier run is unconfirmed", async () => {
    const t = setup();
    legacyRun(t.repo, { something: "else" }, "TRIGGERED");
    const { result, approval } = await t.run(call(BIG));
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/cannot be compared/);
    expect(sent(t.provider)).toBe(0);
    expect(approval).toBe("approved");
  });

  it("sends that payload when every earlier run never left, or was made by this release", async () => {
    const t = setup();
    legacyRun(t.repo, { something: "else" }, "FAILED", false);
    expect((await t.run(call({ x: 1, y: 2 }))).result.success).toBe(true);
    // The run just made is unconfirmed, but its key does not depend on order.
    expect((await t.run(call(BIG))).result.success).toBe(true);
    expect(sent(t.provider)).toBe(2);
  });

  it("sends nothing when earlier runs cannot be read", async () => {
    const t = setup();
    t.repo.listRunKeys = async () => {
      throw new Error("down");
    };
    const { result, approval } = await t.run(call({ a: 1 }));
    expect(result.success).toBe(false);
    expect(approval).toBe("approved");
    expect(sent(t.provider)).toBe(0);
  });
});

describe("the journal says only what is known", () => {
  it("records an accepted, unconfirmed run as UNKNOWN, and its replay the same", async () => {
    const t = setup();
    const first = await t.run(call({ a: 1 }));
    const replay = await t.run(call({ a: 1 }));
    expect(first.journal).toBe("UNKNOWN");
    expect(replay.journal).toBe("UNKNOWN");
    expect(sent(t.provider)).toBe(1);
  });

  it("keeps both rows UNKNOWN after a timeout", async () => {
    const t = setup(new MockN8nProvider({ throwOnTrigger: AMBIGUOUS }));
    const first = await t.run(call({ a: 1 }));
    const replay = await t.run(call({ a: 1 }));
    expect([first.journal, replay.journal]).toEqual(["UNKNOWN", "UNKNOWN"]);
  });

  it.each([["success", "SUCCEEDED"], ["error", "FAILED"]] as const)("follows a %s callback that arrived before the webhook answered", async (status, expected) => {
    const repo = new InMemoryN8nRepository();
    const provider: N8nTriggerProvider = {
      async triggerWorkflow(_path, _payload, correlation, options?: N8nTriggerOptions) {
        await options?.beforeSend?.();
        await repo.applyCallback({ eventId: "e1", executionId: correlation.executionId, status, remoteExecutionId: null, summary: null, errorMessage: null, timestamp: new Date() });
        return { remoteExecutionId: null, responseSummary: null };
      },
    };
    const t = setup(provider, repo);
    expect((await t.run(call({ a: 1 }))).journal).toBe(expected);
  });

  it("keeps a definitely-not-sent failure FAILED and retryable under a new approval", async () => {
    const t = setup(new MockN8nProvider({ throwBeforeSend: NOT_SENT }));
    expect((await t.run(call({ b: 2, a: 1 }))).journal).toBe("FAILED");
    const working = new MockN8nProvider();
    const again = setup(working, t.repo);
    expect((await again.run(call({ a: 1, b: 2 }))).result.success).toBe(true);
    expect(sent(working)).toBe(1);
  });
});

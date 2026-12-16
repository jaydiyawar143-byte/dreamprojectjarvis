// ---------------------------------------------------------------------------
// A3 remediation, round 2 — an earlier run is found by WHAT WAS SENT, whatever
// key it now sits under; the order search is stack-safe and bounded; the journal
// never contradicts a confirmed run; a payload that is not an object never runs.
// Real tool, real hashing, in-memory repository. No network, no database.
//
// The file name keeps `n8n-approval-binding-a3` so CI's selector runs it.
// ---------------------------------------------------------------------------

import { describe, it, expect } from "vitest";
import { n8nPayloadForms, type N8nExecutionRecord, type N8nExecutionStatus, type N8nWorkflowRecord, type ToolContext } from "@jarvis/core";
import { N8nTriggerWorkflowTool, type N8nTriggerOptions, type N8nTriggerProvider } from "../src/tools/n8n-tools.js";
import { InMemoryN8nRepository, VolatileN8nApprovals, MockN8nProvider, mockKeyDeriver } from "../src/tools/n8n-mock.js";
import { runWithCardConfirmation } from "../src/n8n-card-confirmation.js";

const ROW: N8nWorkflowRecord = {
  id: "wf-1", userId: "user-1", name: "Delete old invoices", webhookPath: "p-1", isActive: true,
  createdAt: new Date(), tenantId: "org-1", instanceKey: "instance-a", libraryVersionId: "v1",
};

const classified = (over: Record<string, unknown>) => Object.assign(new Error("failed"), { classified: over });
const ambiguous = () => new MockN8nProvider({ throwOnTrigger: classified({ code: "TOOL_TIMEOUT", sideEffectPossible: true }) });
const neverLeaves = () => new MockN8nProvider({ throwBeforeSend: classified({ code: "NETWORK_ERROR", sideEffectPossible: false }) });
const rejected = () => new MockN8nProvider({ throwOnTrigger: classified({ code: "INVALID_REQUEST", sideEffectPossible: false }) });

function setup(provider: N8nTriggerProvider = new MockN8nProvider(), repo = new InMemoryN8nRepository()) {
  if (!repo.workflows.length) repo.workflows = [{ ...ROW }];
  const approvals = new VolatileN8nApprovals();
  const tool = new N8nTriggerWorkflowTool(provider, repo, mockKeyDeriver, undefined, undefined, undefined, { approvals, journal: approvals.journal });
  const run = async (params: Record<string, unknown>) => {
    const id = approvals.approve("user-1", params, repo.workflows[0]!);
    const result = await runWithCardConfirmation({ approvalId: id, userId: "user-1" }, () => tool.execute(params, { userId: "user-1", approvalId: id } as ToolContext));
    const journal = await approvals.journal.findByIdempotentKey("user-1", "n8n.trigger", `n8n.trigger:${id}`);
    return { id, result, journal: journal?.status, approval: approvals.status(id) };
  };
  return { tool, repo, approvals, run, provider };
}

/** One approved call on a shared repository; says how many requests it sent. */
async function attempt(repo: InMemoryN8nRepository, payload: unknown, provider = new MockN8nProvider()) {
  const outcome = await setup(provider, repo).run({ workflowId: "wf-1", payload });
  return { ...outcome, sent: provider.triggered.length };
}

const keyAsWritten = (payload: unknown) =>
  mockKeyDeriver.buildIdempotencyKey("user-1", "wf-1", mockKeyDeriver.hashPayload(payload));

/** A run as the previous release stored it: key and payload hash from the payload as written. */
function legacyRun(
  repo: InMemoryN8nRepository,
  payload: unknown,
  status: N8nExecutionStatus,
  { transmitted = true, lifecycleVersion = 1 }: { transmitted?: boolean; lifecycleVersion?: number } = {}
): N8nExecutionRecord {
  const record: N8nExecutionRecord = {
    id: `legacy-${repo.executions.length + 1}`, userId: "user-1", workflowId: "wf-1",
    idempotencyKey: keyAsWritten(payload), payloadHash: mockKeyDeriver.hashPayload(payload), status,
    remoteExecutionId: null, callbackEventId: null, resultSummary: null, errorCode: null, traceId: "t",
    triggeredAt: new Date(), completedAt: null, transmittedAt: transmitted ? new Date() : null, timedOutAt: null,
    toolExecutionId: null, lifecycleVersion,
  };
  repo.executions.push(record);
  return record;
}

const BA = { b: 2, a: 1 };
const AB = { a: 1, b: 2 };

describe("C1 — a retried earlier run stays in duplicate detection", () => {
  it.each([["the sorted order", AB], ["the earlier order", BA]])("does not send again after an unknown retry, asked in %s", async (_label, third) => {
    const repo = new InMemoryN8nRepository();
    repo.workflows = [{ ...ROW }];
    legacyRun(repo, BA, "FAILED", { transmitted: false });
    expect((await attempt(repo, AB, ambiguous())).journal).toBe("UNKNOWN");

    for (const payload of [third, AB, BA]) {
      const again = await attempt(repo, payload);
      expect(again.sent).toBe(0);
      expect(again.journal).toBe("UNKNOWN");
    }
  });

  it.each([
    ["accepted and unconfirmed", async (repo: InMemoryN8nRepository) => void (await attempt(repo, AB))],
    ["confirmed", async (repo: InMemoryN8nRepository) => {
      await attempt(repo, AB);
      const run = repo.executions.at(-1)!;
      await repo.applyCallback({ eventId: "e", executionId: run.id, status: "success", remoteExecutionId: null, summary: null, errorMessage: null, timestamp: new Date() });
    }],
    ["timed out", async (repo: InMemoryN8nRepository) => {
      await attempt(repo, AB, ambiguous());
      await repo.markTimedOut(new Date(Date.now() + 60_000), 10);
    }],
    ["failed after sending", async (repo: InMemoryN8nRepository) => void (await attempt(repo, AB, rejected()))],
  ])("does not send again when the retry was %s", async (_label, retry) => {
    const repo = new InMemoryN8nRepository();
    repo.workflows = [{ ...ROW }];
    legacyRun(repo, BA, "FAILED", { transmitted: false });
    await retry(repo);
    expect((await attempt(repo, AB)).sent).toBe(0);
    expect((await attempt(repo, BA)).sent).toBe(0);
  });

  it("keeps the earlier record and never claims a new run under an order-dependent key", async () => {
    const repo = new InMemoryN8nRepository();
    repo.workflows = [{ ...ROW }];
    const old = { ...legacyRun(repo, BA, "FAILED", { transmitted: false }) };
    expect((await attempt(repo, AB)).sent).toBe(1);
    expect(repo.executions[0]).toEqual(old);
    expect(repo.executions[1]!.idempotencyKey).toBe(keyAsWritten(AB));
  });

  // Rows can sit under a key their own payload hash did not make: retired, or
  // reused by a retry before this change. Neither may hide them.
  it.each([["an earlier order's key", keyAsWritten(BA)], ["a retired key", `${keyAsWritten(AB)}:retired:x`], ["any other key", "n8n:user-1:wf-1:elsewhere"]])(
    "finds an unknown run stored under %s",
    async (_label, key) => {
      const repo = new InMemoryN8nRepository();
      repo.workflows = [{ ...ROW }];
      await attempt(repo, AB, ambiguous());
      repo.executions[0]!.idempotencyKey = key;
      expect((await attempt(repo, AB)).sent).toBe(0);
      expect((await attempt(repo, BA)).sent).toBe(0);
    }
  );

  it("finds an earlier release's sent run in another order even under a retired key", async () => {
    const repo = new InMemoryN8nRepository();
    repo.workflows = [{ ...ROW }];
    legacyRun(repo, BA, "TRIGGERED").idempotencyKey += ":retired:x";
    expect((await attempt(repo, AB)).sent).toBe(0);
  });

  it("sends once when two orders retry one never-sent run together", async () => {
    const repo = new InMemoryN8nRepository();
    repo.workflows = [{ ...ROW }];
    legacyRun(repo, BA, "FAILED", { transmitted: false });
    const [first, second] = await Promise.all([attempt(repo, AB), attempt(repo, BA)]);
    expect(first.sent + second.sent).toBe(1);
  });
});

describe("H2 — what an older release can and cannot find", () => {
  it("finds this release's run when the payload is written with sorted keys", async () => {
    const repo = new InMemoryN8nRepository();
    repo.workflows = [{ ...ROW }];
    await attempt(repo, AB, ambiguous());
    expect(repo.executions.some((e) => e.idempotencyKey === keyAsWritten(AB))).toBe(true);
  });

  // A pinned LIMITATION, not a guarantee: it is why docs/DEPLOYMENT.md says an
  // older release must run with n8n switched off.
  it("does NOT find it for the same payload written in another order", async () => {
    const repo = new InMemoryN8nRepository();
    repo.workflows = [{ ...ROW }];
    await attempt(repo, BA, ambiguous());
    expect(repo.executions.some((e) => e.idempotencyKey === keyAsWritten(BA))).toBe(false);
  });
});

describe("M1 — the order search is stack-safe", () => {
  it.each([2779, 6000, 30_000])("runs a payload with an array of %i items beside an earlier run", async (length) => {
    const repo = new InMemoryN8nRepository();
    repo.workflows = [{ ...ROW }];
    legacyRun(repo, { other: 1 }, "SUCCEEDED");
    const result = await attempt(repo, { items: Array.from({ length }, () => 1) });
    expect(result.result.error).toBeUndefined();
    expect(result.sent).toBe(1);
  });

  it("still finds an earlier order inside a long array, keeping array order", async () => {
    const items = (last: unknown, first = "x") => [first, ...Array.from({ length: 2800 }, () => 0), last];
    const repo = new InMemoryN8nRepository();
    repo.workflows = [{ ...ROW }];
    legacyRun(repo, { items: items(BA) }, "TRIGGERED");
    expect((await attempt(repo, { items: items(AB) })).sent).toBe(0);
    expect((await attempt(repo, { items: items(AB, "y") })).sent).toBe(1);
  });

  it("lists orderings of an array in the array's own order", () => {
    const forms = n8nPayloadForms([BA, 7, [BA]]);
    if (!forms.ok) throw new Error(forms.reason);
    expect([...forms.orderings()].map((o) => JSON.stringify(o)).sort()).toEqual(
      ['[{"a":1,"b":2},7,[{"a":1,"b":2}]]', '[{"a":1,"b":2},7,[{"b":2,"a":1}]]', '[{"b":2,"a":1},7,[{"a":1,"b":2}]]', '[{"b":2,"a":1},7,[{"b":2,"a":1}]]']
    );
    const empty = n8nPayloadForms([]);
    expect(empty.ok && [...empty.orderings()]).toEqual([[]]);
  });
});

describe("L5 and the search limits — when every order cannot be tried", () => {
  const MANY_KEYS = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`k${i}`, i]));
  /** 8 keys are 40,320 orders; the length of the text decides the byte limit. */
  const eightKeys = (width: number) => Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`k${i}`, "x".repeat(width)]));

  it.each([
    ["accepted and unconfirmed", "TRIGGERED", {}],
    ["timed out", "TIMED_OUT", {}],
    ["succeeded", "SUCCEEDED", {}],
    ["failed after sending", "FAILED", { transmitted: true }],
    ["failed, from before sends were recorded", "FAILED", { transmitted: false, lifecycleVersion: 0 }],
  ] as const)("sends nothing and spends nothing beside an earlier run that %s", async (_label, status, options) => {
    const repo = new InMemoryN8nRepository();
    repo.workflows = [{ ...ROW }];
    legacyRun(repo, { something: "else" }, status, options);
    const result = await attempt(repo, MANY_KEYS);
    expect(result.result.error).toMatch(/cannot be compared/);
    expect(result.sent).toBe(0);
    expect(result.approval).toBe("approved");
    expect(repo.executions).toHaveLength(1);
  });

  it("sends when the only earlier run provably never left", async () => {
    const repo = new InMemoryN8nRepository();
    repo.workflows = [{ ...ROW }];
    legacyRun(repo, { something: "else" }, "FAILED", { transmitted: false });
    expect((await attempt(repo, MANY_KEYS)).sent).toBe(1);
  });

  it("replays, without searching, a run stored for the payload as it is written now", async () => {
    const repo = new InMemoryN8nRepository();
    repo.workflows = [{ ...ROW }];
    legacyRun(repo, MANY_KEYS, "TRIGGERED");
    const result = await attempt(repo, MANY_KEYS);
    expect(result.sent).toBe(0);
    expect(result.journal).toBe("UNKNOWN");
  });

  it("applies the 32 MB limit: compares below it, refuses above it", async () => {
    for (const [width, sent] of [[40, 1], [200, 0]] as const) {
      const payload = eightKeys(width);
      const size = 40_320 * JSON.stringify(payload).length;
      expect(size > 32 * 1024 * 1024).toBe(sent === 0);
      const repo = new InMemoryN8nRepository();
      repo.workflows = [{ ...ROW }];
      legacyRun(repo, { something: "else" }, "SUCCEEDED");
      expect((await attempt(repo, payload)).sent).toBe(sent);
    }
  }, 60_000);

  it("applies the 50,000-order limit at nine keys", async () => {
    const repo = new InMemoryN8nRepository();
    repo.workflows = [{ ...ROW }];
    legacyRun(repo, { something: "else" }, "SUCCEEDED");
    const result = await attempt(repo, Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, i])));
    expect(result.sent).toBe(0);
    expect(result.approval).toBe("approved");
  });
});

describe("L1 — the journal follows a callback that beat a transport rejection", () => {
  async function callbackThenRejection(status: "success" | "error") {
    const repo = new InMemoryN8nRepository();
    const provider: N8nTriggerProvider = {
      async triggerWorkflow(_path, _payload, correlation, options?: N8nTriggerOptions) {
        await options?.beforeSend?.();
        await repo.applyCallback({ eventId: "e1", executionId: correlation.executionId, status, remoteExecutionId: null, summary: null, errorMessage: null, timestamp: new Date() });
        throw classified({ code: "AUTHORIZATION_FAILED", sideEffectPossible: false });
      },
    };
    const outcome = await setup(provider, repo).run({ workflowId: "wf-1", payload: {} });
    return { ...outcome, run: repo.executions[0]!.status };
  }

  it("keeps a confirmed success a success everywhere", async () => {
    const outcome = await callbackThenRejection("success");
    expect([outcome.run, outcome.journal, outcome.result.success]).toEqual(["SUCCEEDED", "SUCCEEDED", true]);
  });

  it("keeps a confirmed failure a failure", async () => {
    const outcome = await callbackThenRejection("error");
    expect([outcome.run, outcome.journal, outcome.result.success]).toEqual(["FAILED", "FAILED", false]);
  });

  it("does not write FAILED in the journal when the run could not be recorded as failed", async () => {
    const t = setup(rejected());
    t.repo.markFailed = async () => {
      throw new Error("down");
    };
    const outcome = await t.run({ workflowId: "wf-1", payload: {} });
    expect([t.repo.executions[0]!.status, outcome.journal, outcome.result.success]).toEqual(["TRIGGERED", "UNKNOWN", false]);
  });

  it("still records a rejection with no callback as FAILED, and a never-sent run stays retryable", async () => {
    const repo = new InMemoryN8nRepository();
    repo.workflows = [{ ...ROW }];
    expect((await attempt(repo, AB, neverLeaves())).journal).toBe("FAILED");
    expect((await attempt(repo, AB)).sent).toBe(1);
  });
});

describe("L4 — payload must be an object", () => {
  it.each([["a string", "{}"], ["an array", [1]], ["a number", 1], ["a boolean", true], ["null", null], ["over 64KB", { blob: "x".repeat(70_000) }], ["a Date inside", { at: new Date() }]])(
    "refuses %s in validation and execution, sending and spending nothing",
    async (_label, payload) => {
      const t = setup();
      expect(t.tool.validate({ workflowId: "wf-1", payload })).toBe(false);
      const outcome = await t.run({ workflowId: "wf-1", payload });
      expect(outcome.result.success).toBe(false);
      expect(outcome.approval).toBe("approved");
      expect((t.provider as MockN8nProvider).triggered).toHaveLength(0);
      expect(t.repo.executions).toHaveLength(0);
    }
  );

  it("accepts an object, an empty object and no payload", () => {
    const { tool } = setup();
    for (const params of [{ workflowId: "wf-1" }, { workflowId: "wf-1", payload: {} }, { workflowId: "wf-1", payload: { a: [null] } }]) {
      expect(tool.validate(params)).toBe(true);
    }
  });
});

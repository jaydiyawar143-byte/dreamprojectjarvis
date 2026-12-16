// ---------------------------------------------------------------------------
// n8n Phase B — the discovery tool, the input-contract check before
// transmission, and proof that the EXISTING execution path is what runs a
// discovered workflow.
//
// Nothing reaches n8n: the provider is the mock, the repository is the in-memory
// one that obeys the same lifecycle rules as the Prisma one, and the discovery
// port is a fake. No database, no network.
// ---------------------------------------------------------------------------

import { describe, expect, it, vi } from "vitest";
import {
  N8N_DISCOVERY_MESSAGES,
  UNKNOWN_CONTRACT_NOTE,
  UNKNOWN_INPUT_CONTRACT,
  type N8nDiscoveryResult,
  type N8nInputContract,
  type N8nWorkflowSummary,
  type ToolContext,
} from "@jarvis/core";
import { N8nListWorkflowsTool, type N8nDiscoveryPort } from "../src/tools/n8n-discovery-tool.js";
import { type N8nInputContractSource } from "../src/tools/n8n-tools.js";
import { InMemoryN8nRepository, MockN8nProvider, mockKeyDeriver } from "../src/tools/n8n-mock.js";
import { preApprovedN8nTool } from "./helpers/preapproved-n8n.js";

const ctx = (userId = "user-1"): ToolContext => ({ userId, traceId: "trace-b", role: "member" }) as unknown as ToolContext;
const CONNECTION = { kind: "customer_owned" as const, ref: "deployment" };

const summary = (workflowId: string, name: string, over: Partial<N8nWorkflowSummary> = {}): N8nWorkflowSummary => ({
  workflowId,
  name,
  active: true,
  description: null,
  trigger: "webhook",
  inputs: UNKNOWN_INPUT_CONTRACT,
  ...over,
});

function available(workflows: N8nWorkflowSummary[], total = workflows.length): N8nDiscoveryResult {
  return { state: "WORKFLOWS_AVAILABLE", connection: CONNECTION, message: N8N_DISCOVERY_MESSAGES.WORKFLOWS_AVAILABLE, workflows, total, truncated: total > workflows.length };
}

function portReturning(result: N8nDiscoveryResult | (() => never)) {
  const discover = vi.fn(async (_userId: string, _options: { limit: number }) => (typeof result === "function" ? result() : result));
  return { port: { discover } as N8nDiscoveryPort, discover };
}

const reply = (r: { data?: unknown }) => r.data as Record<string, any>;

const declared: N8nInputContract = {
  source: "declared",
  fields: [
    { name: "email", type: "string", required: true },
    { name: "amount", type: "number", required: true },
  ],
};

// ---------------------------------------------------------------------------
// A. Discovery
// ---------------------------------------------------------------------------

describe("n8n.workflows.list — discovery states", () => {
  it("is READ_ONLY, takes no approval, and has no user, tenant or connection parameter", () => {
    const tool = new N8nListWorkflowsTool(portReturning(available([])).port);
    expect(tool.id).toBe("n8n.workflows.list");
    expect(tool.risk).toBe("READ_ONLY");
    expect(tool.requiresApproval).toBe(false);
    expect(tool.requiredPermissions).toEqual(["read"]);
    const names = tool.parameters.map((p) => p.name);
    expect(names).toEqual(["request", "workflowId", "payload", "limit"]);
    for (const forbidden of ["userId", "tenantId", "organizationId", "connectionId", "scope", "url"]) expect(names).not.toContain(forbidden);
  });

  it("reports workflows when the read succeeded with some", async () => {
    const tool = new N8nListWorkflowsTool(portReturning(available([summary("w1", "Daily report"), summary("w2", "Digest", { active: false })])).port);
    const result = await tool.execute({}, ctx());

    expect(result.success).toBe(true);
    expect(reply(result)).toMatchObject({ state: "WORKFLOWS_AVAILABLE", total: 2, truncated: false });
    expect(reply(result).workflows.map((w: N8nWorkflowSummary) => [w.workflowId, w.name, w.active])).toEqual([
      ["w1", "Daily report", true],
      ["w2", "Digest", false],
    ]);
    expect(reply(result).connection).toEqual(CONNECTION);
  });

  it("reports ZERO workflows as its own state when the read succeeded with none", async () => {
    const empty: N8nDiscoveryResult = { state: "NO_WORKFLOWS", connection: CONNECTION, message: N8N_DISCOVERY_MESSAGES.NO_WORKFLOWS, workflows: [], total: 0, truncated: false };
    const result = await new N8nListWorkflowsTool(portReturning(empty).port).execute({}, ctx());
    expect(result.success).toBe(true);
    expect(reply(result)).toMatchObject({ state: "NO_WORKFLOWS", workflows: [], total: 0 });
  });

  it.each(["NOT_CONFIGURED", "INVALID_CONFIGURATION", "UNAVAILABLE", "PERMISSION_DENIED"] as const)(
    "%s is an honest answer with NO workflow list at all — never an empty one",
    async (state) => {
      const result = await new N8nListWorkflowsTool(portReturning({ state, connection: CONNECTION, message: "ignored" }).port).execute({}, ctx());
      expect(result.success).toBe(true);
      expect(reply(result).state).toBe(state);
      expect(reply(result).message).toBe(N8N_DISCOVERY_MESSAGES[state]);
      expect(reply(result)).not.toHaveProperty("workflows");
      expect(reply(result)).not.toHaveProperty("total");
    }
  );

  it("a FAILED read is a failure of the tool — never 'no workflows'", async () => {
    const reported = await new N8nListWorkflowsTool(portReturning({ state: "DISCOVERY_FAILED", connection: CONNECTION, message: "x" }).port).execute({}, ctx());
    expect(reported.success).toBe(false);
    expect(reported.error).toBe(N8N_DISCOVERY_MESSAGES.DISCOVERY_FAILED);
    expect((reported as { data?: unknown }).data).toBeUndefined();

    const thrown = await new N8nListWorkflowsTool(
      portReturning(() => {
        throw new Error("connect ECONNREFUSED postgres://u:pw@db/x");
      }).port
    ).execute({}, ctx());
    expect(thrown.success).toBe(false);
    expect(thrown.error).toBe(N8N_DISCOVERY_MESSAGES.DISCOVERY_FAILED);
    expect(JSON.stringify(thrown)).not.toContain("postgres://");
  });

  it("asks the port for the AUTHENTICATED caller, whatever a model puts in the parameters", async () => {
    const { port, discover } = portReturning(available([]));
    await new N8nListWorkflowsTool(port).execute({ userId: "attacker", tenantId: "t-x", connectionId: "c-x" }, ctx("session-user"));
    expect(discover).toHaveBeenCalledTimes(1);
    expect(discover.mock.calls[0]![0]).toBe("session-user");
  });

  it("requires an authenticated caller", async () => {
    const { port, discover } = portReturning(available([]));
    const result = await new N8nListWorkflowsTool(port).execute({}, { traceId: "t" } as unknown as ToolContext);
    expect(result.success).toBe(false);
    expect(discover).not.toHaveBeenCalled();
  });

  it("bounds the result and says it was cut", async () => {
    const many = Array.from({ length: 120 }, (_, i) => summary(`w${i}`, `Workflow ${i}`));
    const { port, discover } = portReturning(available(many, 120));
    const result = await new N8nListWorkflowsTool(port).execute({ limit: 9999 }, ctx());
    expect(discover.mock.calls[0]![1].limit).toBe(50); // the port is never asked for more than the bound
    expect(reply(result).workflows).toHaveLength(50);
    expect(reply(result)).toMatchObject({ total: 120, truncated: true });

    const small = await new N8nListWorkflowsTool(portReturning(available(many.slice(0, 10), 10)).port).execute({ limit: 3 }, ctx());
    expect(reply(small).workflows).toHaveLength(3);
    expect(reply(small).truncated).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// B. Understanding: what is exposed, what is known
// ---------------------------------------------------------------------------

describe("n8n.workflows.list — what it exposes", () => {
  it("re-projects every workflow onto the safe summary, whatever the port handed back", async () => {
    const generous = {
      ...summary("w1", "Daily report"),
      webhookPath: "secret-path-123",
      nodes: [{ name: "HTTP", credentials: { httpBasicAuth: { id: "cred-9", name: "prod" } } }],
      credentials: { id: "cred-9" },
      apiKey: "N8N-KEY-SHOULD-NEVER-APPEAR",
      url: "https://n8n.internal.example/webhook/secret-path-123",
      settings: { executionOrder: "v1" },
    } as unknown as N8nWorkflowSummary;

    const result = await new N8nListWorkflowsTool(portReturning(available([generous])).port).execute({}, ctx());
    const shown = JSON.stringify(result);

    for (const leaked of ["secret-path-123", "cred-9", "N8N-KEY-SHOULD-NEVER-APPEAR", "n8n.internal.example", "executionOrder", "httpBasicAuth"]) {
      expect(shown, leaked).not.toContain(leaked);
    }
    expect(Object.keys(reply(result).workflows[0]).sort()).toEqual(["active", "description", "inputs", "name", "trigger", "workflowId"]);
  });

  it("reports an UNKNOWN contract as unknown, with the instruction not to guess — and invents no fields", async () => {
    const result = await new N8nListWorkflowsTool(portReturning(available([summary("w1", "Daily report")])).port).execute({}, ctx());
    expect(reply(result).workflows[0].inputs).toEqual({ source: "unknown" });
    expect(reply(result).inputNote).toBe(UNKNOWN_CONTRACT_NOTE);
  });

  it("reports a DECLARED contract exactly, and adds no unknown-schema note when everything is declared", async () => {
    const result = await new N8nListWorkflowsTool(portReturning(available([summary("w1", "Invoice", { inputs: declared })])).port).execute({}, ctx());
    expect(reply(result).workflows[0].inputs).toEqual(declared);
    expect(reply(result)).not.toHaveProperty("inputNote");
  });

  it("treats a malformed contract from the port as unknown, never as something it half-understood", async () => {
    const broken = summary("w1", "Odd", { inputs: { source: "declared", fields: [{ name: "x", type: "object" }] } as never });
    const result = await new N8nListWorkflowsTool(portReturning(available([broken])).port).execute({}, ctx());
    expect(reply(result).workflows[0].inputs).toEqual({ source: "unknown" });
  });

  it("gives a description only when one was supplied, and never makes one up", async () => {
    const result = await new N8nListWorkflowsTool(
      portReturning(available([summary("w1", "Daily report"), summary("w2", "Invoice", { description: "  Reminds a customer.  " })])).port
    ).execute({}, ctx());
    expect(reply(result).workflows.map((w: N8nWorkflowSummary) => w.description)).toEqual([null, "Reminds a customer."]);
  });

  it("checks a payload against a declared contract BEFORE any approval, naming fields and never values", async () => {
    const tool = new N8nListWorkflowsTool(portReturning(available([summary("w1", "Invoice", { inputs: declared })])).port);

    const missing = reply(await tool.execute({ workflowId: "w1", payload: { email: "a@b.test" } }, ctx()));
    expect(missing.inputCheck).toEqual({ workflowId: "w1", checked: true, ok: false, issues: ['missing required field "amount"'], missing: ["amount"] });

    const fine = reply(await tool.execute({ workflowId: "w1", payload: { email: "a@b.test", amount: 5 } }, ctx()));
    expect(fine.inputCheck).toEqual({ workflowId: "w1", checked: true, ok: true });

    const secret = JSON.stringify(await tool.execute({ workflowId: "w1", payload: { email: 7, amount: "SECRET-AMOUNT" } }, ctx()));
    expect(secret).not.toContain("SECRET-AMOUNT");
  });

  it("does not pretend to check a payload for an unknown contract, or for a workflow that is not the caller's", async () => {
    const tool = new N8nListWorkflowsTool(portReturning(available([summary("w1", "Daily report")])).port);

    const unknown = reply(await tool.execute({ workflowId: "w1", payload: { a: 1 } }, ctx()));
    expect(unknown.inputCheck).toMatchObject({ checked: false, reason: UNKNOWN_CONTRACT_NOTE });

    const foreign = reply(await tool.execute({ workflowId: "someone-elses", payload: {} }, ctx()));
    expect(foreign.inputCheck).toMatchObject({ checked: false, reason: "That workflowId is not one of your registered workflows." });
  });
});

describe("n8n.workflows.list — mapping a request", () => {
  const list = [summary("w1", "Daily sales report"), summary("w2", "Weekly marketing digest"), summary("w3", "Sales summary")];

  it("matches one workflow and says to confirm before running", async () => {
    const result = reply(await new N8nListWorkflowsTool(portReturning(available(list)).port).execute({ request: "send the marketing digest" }, ctx()));
    expect(result.mapping.outcome).toBe("match");
    expect(result.mapping.candidates[0].workflowId).toBe("w2");
    expect(result.mapping.guidance).toMatch(/confirm it unless they named it exactly/);
  });

  it("says ambiguous when two fit equally, and tells the model to ask", async () => {
    const result = reply(await new N8nListWorkflowsTool(portReturning(available(list)).port).execute({ request: "the sales one" }, ctx()));
    expect(result.mapping.outcome).toBe("ambiguous");
    expect(result.mapping.guidance).toMatch(/Ask the user which one/);
  });

  it("says none, and tells the model not to name a workflow that is not listed", async () => {
    const result = reply(await new N8nListWorkflowsTool(portReturning(available(list)).port).execute({ request: "book me a flight" }, ctx()));
    expect(result.mapping.outcome).toBe("none");
    expect(result.mapping.guidance).toMatch(/not in the list/);
  });

  it("has no mapping to offer when nothing is registered, and says none", async () => {
    const empty: N8nDiscoveryResult = { state: "NO_WORKFLOWS", connection: CONNECTION, message: "m", workflows: [], total: 0, truncated: false };
    const result = reply(await new N8nListWorkflowsTool(portReturning(empty).port).execute({ request: "daily report" }, ctx()));
    expect(result.mapping).toMatchObject({ outcome: "none", candidates: [] });
  });
});

// ---------------------------------------------------------------------------
// C. Execution: the contract is enforced before anything is sent, and the
//    existing lifecycle is what runs a discovered workflow.
// ---------------------------------------------------------------------------

function triggerWorld(contracts?: N8nInputContractSource, providerConfig = {}) {
  const repo = new InMemoryN8nRepository();
  repo.workflows = [
    { id: "wf-1", userId: "user-1", name: "Invoice reminder", webhookPath: "invoice-reminder", isActive: true, createdAt: new Date() },
    { id: "wf-2", userId: "user-2", name: "Their workflow", webhookPath: "theirs", isActive: true, createdAt: new Date() },
  ];
  const provider = new MockN8nProvider(providerConfig);
  const tool = preApprovedN8nTool(provider, repo, mockKeyDeriver, contracts);
  return { repo, provider, tool };
}

const declaredSource: N8nInputContractSource = { contractFor: async () => declared };

describe("n8n.trigger — the declared contract is enforced before anything is claimed or sent", () => {
  it("refuses a payload that does not match: no run, no transmission, and says so", async () => {
    const { repo, provider, tool } = triggerWorld(declaredSource);
    const result = await tool.execute({ workflowId: "wf-1", payload: { email: "a@b.test", discount: 10 } }, ctx());

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/unexpected field "discount"/);
    expect(result.error).toMatch(/missing required field "amount"/);
    expect(result.error).toMatch(/Nothing was sent/);
    expect(repo.executions).toHaveLength(0); // not even claimed
    expect(provider.triggered).toHaveLength(0);
  });

  it("sends a payload that matches, through the same lifecycle as before", async () => {
    const { repo, provider, tool } = triggerWorld(declaredSource);
    const result = await tool.execute({ workflowId: "wf-1", payload: { email: "a@b.test", amount: 5 } }, ctx());

    expect(result.success).toBe(true);
    expect(provider.triggered).toHaveLength(1);
    expect(repo.executions).toHaveLength(1);
  });

  it("holds a source that cannot answer to a refusal: not knowing is not permission to send", async () => {
    const { repo, provider, tool } = triggerWorld({
      contractFor: async () => {
        throw new Error("contract store down");
      },
    });
    const result = await tool.execute({ workflowId: "wf-1", payload: { anything: 1 } }, ctx());
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/could not be checked, so nothing was sent/);
    expect(JSON.stringify(result)).not.toContain("contract store down");
    expect(repo.executions).toHaveLength(0);
    expect(provider.triggered).toHaveLength(0);
  });

  it("does NOT refuse an unknown contract, and adds no rule nobody declared", async () => {
    for (const contracts of [undefined, { contractFor: async () => UNKNOWN_INPUT_CONTRACT } as N8nInputContractSource]) {
      const { provider, tool } = triggerWorld(contracts);
      const result = await tool.execute({ workflowId: "wf-1", payload: { whatever: "the user said", n: 1 } }, ctx());
      expect(result.success).toBe(true);
      expect(provider.triggered[0]!.payload).toEqual({ whatever: "the user said", n: 1 });
    }
  });

  it("asks its source about the AUTHENTICATED caller's workflow only", async () => {
    const asked: Array<[string, string]> = [];
    const { tool } = triggerWorld({ contractFor: async (userId, workflowId) => (asked.push([userId, workflowId]), UNKNOWN_INPUT_CONTRACT) });
    await tool.execute({ workflowId: "wf-1", payload: {} }, ctx("user-1"));
    await tool.execute({ workflowId: "wf-2", payload: {} }, ctx("user-1")); // another user's: refused before the source is asked
    expect(asked).toEqual([["user-1", "wf-1"]]);
  });
});

describe("n8n.trigger — the existing execution path, proved on a discovered workflow", () => {
  it("rejects another tenant's workflow, indistinguishably from one that does not exist", async () => {
    const { repo, provider, tool } = triggerWorld();
    const theirs = await tool.execute({ workflowId: "wf-2", payload: {} }, ctx("user-1"));
    const missing = await tool.execute({ workflowId: "wf-nope", payload: {} }, ctx("user-1"));
    expect(theirs.success).toBe(false);
    expect(theirs.error).toBe(missing.error);
    expect(repo.executions).toHaveLength(0);
    expect(provider.triggered).toHaveLength(0);
  });

  it("is approval-gated by declaration, so the executor cannot run it unapproved", () => {
    const { tool } = triggerWorld();
    expect(tool.risk).toBe("EXTERNAL_SIDE_EFFECT");
    expect(tool.requiresApproval).toBe(true);
  });

  it("an accepted trigger is TRIGGERED, not SUCCEEDED, and the result does not claim completion", async () => {
    const { repo, tool } = triggerWorld();
    const result = await tool.execute({ workflowId: "wf-1", payload: { a: 1 } }, ctx());

    expect(reply(result)).toMatchObject({ status: "TRIGGERED", idempotent: false });
    expect(JSON.stringify(result)).not.toMatch(/succeeded|completed|finished/i);
    expect(repo.executions[0]!.status).toBe("TRIGGERED");
  });

  it("marks transmission immediately before the request, and a mark that cannot be written sends nothing", async () => {
    const { repo, provider, tool } = triggerWorld();
    vi.spyOn(repo, "markTransmitting").mockResolvedValue(false);
    const result = await tool.execute({ workflowId: "wf-1", payload: { a: 1 } }, ctx());
    expect(result.success).toBe(false);
    expect(provider.triggered).toHaveLength(0);
  });

  it("a failure BEFORE transmission is FAILED and may be retried; nothing was sent", async () => {
    const { repo, provider, tool } = triggerWorld(undefined, { throwBeforeSend: Object.assign(new Error("invalid path"), { classified: { code: "INVALID_REQUEST", retryable: false, sideEffectPossible: false, message: "invalid path" } }) });
    const result = await tool.execute({ workflowId: "wf-1", payload: { a: 1 } }, ctx());
    expect(result.success).toBe(false);
    expect(repo.executions[0]!.status).toBe("FAILED");
    expect(provider.triggered).toHaveLength(0);
  });

  it("a timeout AFTER transmission is UNKNOWN, is never reported as a failure that invites a retry, and is never re-sent", async () => {
    const timeout = Object.assign(new Error("n8n did not respond in time"), { classified: { code: "TOOL_TIMEOUT", retryable: true, sideEffectPossible: true, message: "n8n did not respond in time" } });
    const { repo, provider, tool } = triggerWorld(undefined, { throwOnTrigger: timeout });

    const first = await tool.execute({ workflowId: "wf-1", payload: { a: 1 } }, ctx());
    expect(first.success).toBe(false);
    expect(first.metadata).toMatchObject({ outcome: "unknown" });
    expect(first.error).toMatch(/may have started/);
    expect(repo.executions[0]!.status).toBe("TRIGGERED"); // not FAILED: a FAILED row would invite a double fire

    // The same request again: replayed from the record, NOT sent a second time.
    const again = await tool.execute({ workflowId: "wf-1", payload: { a: 1 } }, ctx());
    expect(again.success).toBe(true); // "already submitted, awaiting confirmation" — pending, not a new success
    expect(reply(again)).toMatchObject({ idempotent: true, status: "TRIGGERED" });
    expect(repo.executions).toHaveLength(1);
    expect(provider.triggered).toHaveLength(0); // the mock never accepted either attempt
  });

  it("an identical trigger is deduplicated and never fires twice", async () => {
    const { repo, provider, tool } = triggerWorld();
    await tool.execute({ workflowId: "wf-1", payload: { a: 1 } }, ctx());
    const second = await tool.execute({ workflowId: "wf-1", payload: { a: 1 } }, ctx());

    expect(reply(second)).toMatchObject({ idempotent: true });
    expect(provider.triggered).toHaveLength(1);
    expect(repo.executions).toHaveLength(1);

    // A DIFFERENT payload is a different intent and is a new run.
    await tool.execute({ workflowId: "wf-1", payload: { a: 2 } }, ctx());
    expect(repo.executions).toHaveLength(2);
  });

  it("correlates the run with the executor's id, the user and the trace; n8n is given the run's own id", async () => {
    const { repo, provider, tool } = triggerWorld();
    await tool.execute({ workflowId: "wf-1", payload: { a: 1 } }, { ...ctx(), executionId: "exec-77" } as ToolContext);

    expect(repo.executions[0]).toMatchObject({ userId: "user-1", traceId: "trace-b", toolExecutionId: "exec-77" });
    expect(provider.triggered[0]!.correlation).toEqual({ executionId: repo.executions[0]!.id, traceId: "trace-b" });
  });

  it("a callback resolves the run it names, a duplicate is harmless, and the first answer stands", async () => {
    const { repo, tool } = triggerWorld();
    await tool.execute({ workflowId: "wf-1", payload: { a: 1 } }, ctx());
    await tool.execute({ workflowId: "wf-1", payload: { a: 2 } }, ctx());
    const [one, two] = repo.executions;

    const applied = await repo.applyCallback({ eventId: "evt-1", executionId: one!.id, status: "success", remoteExecutionId: null, summary: "done" } as never);
    expect(applied).toMatchObject({ applied: true });
    expect(repo.executions.find((e) => e.id === one!.id)!.status).toBe("SUCCEEDED");
    expect(repo.executions.find((e) => e.id === two!.id)!.status).toBe("TRIGGERED"); // the other run is untouched

    // The same event again, and a contradictory late one: neither changes the settled run.
    const duplicate = await repo.applyCallback({ eventId: "evt-1", executionId: one!.id, status: "success", remoteExecutionId: null, summary: "done" } as never);
    expect(duplicate).toMatchObject({ applied: false });
    const contradiction = await repo.applyCallback({ eventId: "evt-2", executionId: one!.id, status: "error", remoteExecutionId: null, summary: null } as never);
    expect(contradiction).toMatchObject({ applied: false });
    expect(repo.executions.find((e) => e.id === one!.id)!.status).toBe("SUCCEEDED");
  });

  it("an identical trigger after a CONFIRMED success says so and does not resend", async () => {
    const { repo, provider, tool } = triggerWorld();
    await tool.execute({ workflowId: "wf-1", payload: { a: 1 } }, ctx());
    await repo.applyCallback({ eventId: "evt-1", executionId: repo.executions[0]!.id, status: "success", remoteExecutionId: null, summary: "done" } as never);

    const again = await tool.execute({ workflowId: "wf-1", payload: { a: 1 } }, ctx());
    expect(reply(again)).toMatchObject({ idempotent: true, status: "SUCCEEDED" });
    expect(reply(again).message).toMatch(/already completed; it was not sent again/);
    expect(provider.triggered).toHaveLength(1);
  });
});

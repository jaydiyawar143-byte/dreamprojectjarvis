// ---------------------------------------------------------------------------
// n8n Phase B — the discovery contract, as pure functions.
//
// These pin the three things a model must not be able to blur: workflow
// METADATA, the input CONTRACT (declared, or honestly unknown) and the PAYLOAD.
// Nothing here reads, calls or stores anything.
// ---------------------------------------------------------------------------

import { describe, expect, it } from "vitest";
import {
  N8N_DISCOVERY_MAX,
  N8N_DISCOVERY_MESSAGES,
  N8N_DISCOVERY_STATES,
  UNKNOWN_CONTRACT_NOTE,
  UNKNOWN_INPUT_CONTRACT,
  discoveryReadSucceeded,
  mapRequestToWorkflows,
  missingRequiredInputs,
  parseInputContract,
  validatePayloadAgainstContract,
  type N8nInputContract,
  type N8nWorkflowSummary,
} from "../src/n8n-workflow-discovery.js";

const wf = (workflowId: string, name: string, over: Partial<N8nWorkflowSummary> = {}): N8nWorkflowSummary => ({
  workflowId,
  name,
  active: true,
  description: null,
  trigger: "webhook",
  inputs: UNKNOWN_INPUT_CONTRACT,
  ...over,
});

const contract: N8nInputContract = {
  source: "declared",
  fields: [
    { name: "email", type: "string", required: true },
    { name: "amount", type: "number", required: true },
    { name: "urgent", type: "boolean", required: false },
  ],
};

describe("the states", () => {
  it("are seven, each with a fixed sentence", () => {
    expect(N8N_DISCOVERY_STATES).toHaveLength(7);
    for (const state of N8N_DISCOVERY_STATES) expect(N8N_DISCOVERY_MESSAGES[state].length).toBeGreaterThan(20);
  });

  it("only two of them are a finding about workflows, and a failed read is neither", () => {
    expect(N8N_DISCOVERY_STATES.filter((s) => discoveryReadSucceeded(s))).toEqual(["NO_WORKFLOWS", "WORKFLOWS_AVAILABLE"]);
    expect(discoveryReadSucceeded("DISCOVERY_FAILED")).toBe(false);
  });

  it("never say 'no workflows' for a failed read, and say the read failed is not 'none'", () => {
    expect(N8N_DISCOVERY_MESSAGES.DISCOVERY_FAILED).toMatch(/does not mean you have none/);
    expect(N8N_DISCOVERY_MESSAGES.DISCOVERY_FAILED).not.toMatch(/no workflow has been registered/);
  });

  it("carry no URL, key, host or provider text", () => {
    for (const message of Object.values(N8N_DISCOVERY_MESSAGES)) {
      expect(message).not.toMatch(/https?:|api[_ -]?key|secret|token|N8N_|localhost|\.test\b/i);
    }
  });

  it("bound a discovery", () => {
    expect(N8N_DISCOVERY_MAX).toBe(50);
  });
});

describe("the input contract", () => {
  it("is UNKNOWN by default, and says so without guessing a field", () => {
    expect(UNKNOWN_INPUT_CONTRACT).toEqual({ source: "unknown" });
    expect(UNKNOWN_CONTRACT_NOTE).toMatch(/publishes no request schema/);
    expect(UNKNOWN_CONTRACT_NOTE).toMatch(/do not add or rename any/);
  });

  it("parses a well-formed declaration and nothing else", () => {
    expect(parseInputContract(contract)).toEqual(contract);
    expect(parseInputContract({ source: "unknown" })).toEqual(UNKNOWN_INPUT_CONTRACT);

    for (const bad of [
      null,
      "declared",
      {},
      { source: "declared" },
      { source: "declared", fields: [{ name: "x", type: "date", required: true }] }, // type not supported
      { source: "declared", fields: [{ name: "1bad", type: "string", required: true }] }, // name shape
      { source: "declared", fields: [{ name: "a", type: "string", required: true }, { name: "a", type: "string", required: false }] }, // duplicate
      { source: "declared", fields: [{ name: "a", type: "string" }] }, // required missing
      { source: "inferred", fields: [] },
    ]) {
      expect(parseInputContract(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe("a payload against a contract", () => {
  it("accepts a payload that fits", () => {
    expect(validatePayloadAgainstContract(contract, { email: "a@b.test", amount: 5 })).toEqual({ ok: true });
    expect(validatePayloadAgainstContract(contract, { email: "a@b.test", amount: 5, urgent: false })).toEqual({ ok: true });
  });

  it("names a missing required field, and a field of the wrong type", () => {
    const missing = validatePayloadAgainstContract(contract, { email: "a@b.test" });
    expect(missing).toEqual({ ok: false, issues: ['missing required field "amount"'] });

    const wrong = validatePayloadAgainstContract(contract, { email: "a@b.test", amount: "five" });
    expect(wrong).toEqual({ ok: false, issues: ['field "amount" must be a number'] });
    expect(validatePayloadAgainstContract(contract, { email: "a@b.test", amount: Number.NaN })).toMatchObject({ ok: false });
  });

  it("rejects a field the contract does not have — nothing is sent that nobody declared", () => {
    expect(validatePayloadAgainstContract(contract, { email: "a@b.test", amount: 1, discount: 10 })).toEqual({
      ok: false,
      issues: ['unexpected field "discount"'],
    });
  });

  it("treats null and an empty string as absent", () => {
    expect(validatePayloadAgainstContract(contract, { email: "", amount: null })).toMatchObject({
      ok: false,
      issues: ['missing required field "email"', 'missing required field "amount"'],
    });
  });

  it("never puts a VALUE in an issue", () => {
    const check = validatePayloadAgainstContract(contract, { email: 99, amount: "SECRET-VALUE-123", "weird key with spaces & SECRET-KEY": "SECRET-V2" });
    expect(JSON.stringify(check)).not.toMatch(/SECRET/);
    expect(check).toMatchObject({ ok: false });
    expect(JSON.stringify(check)).toContain("(unrecognised field)");
  });

  it("cannot refuse a payload for an UNKNOWN contract: no schema is invented to refuse it with", () => {
    expect(validatePayloadAgainstContract(UNKNOWN_INPUT_CONTRACT, { anything: 1, at: "all" })).toEqual({ ok: true });
  });

  it("lists what a request still has to ask for", () => {
    expect(missingRequiredInputs(contract, { email: "a@b.test" })).toEqual(["amount"]);
    expect(missingRequiredInputs(contract, { email: "a@b.test", amount: 1 })).toEqual([]);
    expect(missingRequiredInputs(UNKNOWN_INPUT_CONTRACT, {})).toEqual([]);
  });
});

describe("mapping a request onto the discovered workflows", () => {
  const list = [
    wf("w1", "Daily sales report", { description: "Emails the sales summary to the team" }),
    wf("w2", "Weekly marketing digest"),
    wf("w3", "Invoice reminder", { description: "Reminds a customer about an unpaid invoice" }),
    wf("w4", "Old sales report", { active: false }),
  ];

  it("picks the one workflow that clearly fits", () => {
    const mapping = mapRequestToWorkflows(list, "send me the marketing digest");
    expect(mapping.outcome).toBe("match");
    expect(mapping.candidates[0]).toMatchObject({ workflowId: "w2", sharedWords: expect.arrayContaining(["marketing", "digest"]) });
  });

  it("treats a workflow whose whole name is in the request as a match", () => {
    expect(mapRequestToWorkflows(list, "please run Daily sales report for me").candidates[0]!.workflowId).toBe("w1");
  });

  it("is ambiguous when two fit equally — it does not choose", () => {
    const twins = [wf("a", "Customer report"), wf("b", "Customer summary")];
    const mapping = mapRequestToWorkflows(twins, "customer");
    expect(mapping.outcome).toBe("ambiguous");
    expect(mapping.candidates.map((c) => c.workflowId).sort()).toEqual(["a", "b"]);
  });

  it("says none when nothing registered fits, and never reaches for a near miss", () => {
    expect(mapRequestToWorkflows(list, "book a flight to Goa")).toEqual({ outcome: "none", candidates: [] });
    expect(mapRequestToWorkflows(list, "")).toEqual({ outcome: "none", candidates: [] });
    expect(mapRequestToWorkflows([], "daily sales report")).toEqual({ outcome: "none", candidates: [] });
  });

  it("says inactive_only when the only fit cannot run", () => {
    const mapping = mapRequestToWorkflows([wf("w4", "Old sales report", { active: false })], "old sales report");
    expect(mapping.outcome).toBe("inactive_only");
  });

  it("prefers an active fit over an inactive one", () => {
    const mapping = mapRequestToWorkflows(list, "sales report");
    expect(mapping.outcome).toMatch(/match|ambiguous/);
    expect(mapping.candidates.some((c) => c.workflowId === "w1")).toBe(true);
  });

  it("can only name a workflow that is in the list it was given", () => {
    const mapping = mapRequestToWorkflows(list, "run the payroll workflow and the sales report");
    for (const candidate of mapping.candidates) expect(list.map((w) => w.workflowId)).toContain(candidate.workflowId);
  });

  it("ignores words that say nothing about WHICH workflow ('run', 'workflow', 'n8n')", () => {
    expect(mapRequestToWorkflows(list, "run a workflow on n8n").outcome).toBe("none");
  });

  it("is deterministic", () => {
    expect(mapRequestToWorkflows(list, "invoice")).toEqual(mapRequestToWorkflows(list, "invoice"));
  });
});

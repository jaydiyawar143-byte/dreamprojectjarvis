// ---------------------------------------------------------------------------
// n8n Phase B.1 — declared contracts, workflow metadata and matching, as pure
// functions. Nothing here reads, calls or stores anything.
// ---------------------------------------------------------------------------

import { describe, expect, it } from "vitest";
import {
  N8N_CONTRACT_MAX_BYTES,
  N8N_DESCRIPTION_MAX,
  UNKNOWN_INPUT_CONTRACT,
  mapRequestToWorkflows,
  parseInputContract,
  parseWorkflowMetadataPatch,
  validatePayloadAgainstContract,
  type N8nInputContract,
  type N8nWorkflowSummary,
} from "../src/n8n-workflow-discovery.js";

const declared = (fields: unknown[], over: Record<string, unknown> = {}) => ({ source: "declared", fields, ...over });
const contractOf = (fields: unknown[], over: Record<string, unknown> = {}): N8nInputContract => {
  const parsed = parseInputContract(declared(fields, over));
  if (!parsed) throw new Error("the fixture contract did not parse");
  return parsed;
};
const field = (name: string, type: string, over: Record<string, unknown> = {}) => ({ name, type, required: false, ...over });

describe("the contract: types, constraints and strictness", () => {
  it("supports object and array beside the scalar types, with constraints and a version", () => {
    const value = declared(
      [
        field("name", "string", { required: true, minLength: 2, maxLength: 10 }),
        field("plan", "string", { enum: ["basic", "pro"] }),
        field("count", "number", { minimum: 1, maximum: 5, integer: true }),
        field("tags", "array", { minItems: 1, maxItems: 3 }),
        field("meta", "object", { description: "Extra details" }),
      ],
      { version: 1 }
    );
    expect(parseInputContract(value)).toEqual(value);
  });

  it("rejects what it does not understand", () => {
    for (const bad of [
      declared([field("a", "date")]),
      declared([field("a", "string", { pattern: "x" })]), // unknown constraint
      declared([field("a", "string", { minimum: 1 })]), // constraint of another type
      declared([field("a", "number", { minimum: 5, maximum: 1 })]),
      declared([field("a", "string", { minLength: -1 })]),
      declared([field("a", "string", { minLength: 3, maxLength: 2 })]),
      declared([field("a", "string", { enum: [] })]),
      declared([field("a", "string", { enum: [1] })]),
      declared([field("a", "boolean", { enum: [true] })]),
      declared([field("a", "array", { maxItems: 1.5 })]),
      declared([field("a", "string"), field("a", "number")]), // duplicate
      declared([field("jarvisExecutionId", "string")]), // JARVIS writes these itself
      declared([field("jarvisTraceId", "string")]),
      declared([field("constructor", "string")]),
      declared([], { version: 2 }),
      declared([], { extra: true }),
      declared([], { allowAdditionalFields: "yes" }),
      declared(Array.from({ length: 51 }, (_, i) => field(`f${i}`, "string"))),
    ]) {
      expect(parseInputContract(bad), JSON.stringify(bad).slice(0, 120)).toBeNull();
    }
  });

  it("is bounded in size, and refuses a description or enum that carries a secret or a link", () => {
    const long = Array.from({ length: 50 }, (_, i) => field(`field${i}`, "string", { description: "d".repeat(200) }));
    expect(JSON.stringify(declared(long)).length).toBeGreaterThan(N8N_CONTRACT_MAX_BYTES);
    expect(parseInputContract(declared(long))).toBeNull();
    expect(parseInputContract(declared([field("a", "string", { description: "api_key=abc123def456" })]))).toBeNull();
    expect(parseInputContract(declared([field("a", "string", { description: "see https://x.test/hook" })]))).toBeNull();
    expect(parseInputContract(declared([field("a", "string", { enum: ["ghp_abcdefghijklmnopqrstuvwxyz012345"] })]))).toBeNull();
  });
});

describe("a payload against a contract", () => {
  const contract = contractOf([
    field("name", "string", { required: true, minLength: 2, maxLength: 5 }),
    field("plan", "string", { enum: ["basic", "pro"] }),
    field("count", "number", { minimum: 1, maximum: 5, integer: true }),
    field("tags", "array", { maxItems: 2 }),
    field("meta", "object"),
  ]);
  const issues = (payload: Record<string, unknown>, c: N8nInputContract = contract) => {
    const check = validatePayloadAgainstContract(c, payload);
    return check.ok ? [] : check.issues;
  };

  it("accepts a payload that fits", () => {
    expect(issues({ name: "Asha", plan: "pro", count: 3, tags: ["a"], meta: { x: 1 } })).toEqual([]);
  });

  it("checks types and constraints, naming only the field", () => {
    expect(issues({ name: "a" })).toEqual(['field "name" is shorter than allowed']);
    expect(issues({ name: "abcdefgh" })).toEqual(['field "name" is longer than allowed']);
    expect(issues({ name: "Asha", plan: "SECRET" })).toEqual(['field "plan" is not one of the allowed values']);
    expect(issues({ name: "Asha", count: 9 })).toEqual(['field "count" is outside the allowed range']);
    expect(issues({ name: "Asha", count: 1.5 })).toEqual(['field "count" must be a whole number']);
    expect(issues({ name: "Asha", tags: ["a", "b", "c"] })).toEqual(['field "tags" has too many or too few items']);
    expect(issues({ name: "Asha", tags: { a: 1 } })).toEqual(['field "tags" must be an array']);
    expect(issues({ name: "Asha", meta: [1] })).toEqual(['field "meta" must be an object']);
  });

  it("never puts a value in an issue", () => {
    const check = validatePayloadAgainstContract(contract, { name: "SECRET-VALUE-1", plan: "SECRET-VALUE-2", count: "SECRET-VALUE-3", "x@SECRET": 1 });
    expect(check.ok).toBe(false);
    expect(JSON.stringify(check)).not.toContain("SECRET");
  });

  it("lets extra fields through only when the contract says it is open", () => {
    expect(issues({ other: 1 }, contractOf([]))).toEqual(['unexpected field "other"']);
    expect(issues({ other: 1 }, contractOf([], { allowAdditionalFields: true }))).toEqual([]);
  });

  it("does not read a field from the payload's prototype", () => {
    expect(issues({}, contractOf([field("toString", "string", { required: true })]))).toEqual(['missing required field "toString"']);
  });

  it("bounds depth and size under a declared contract", () => {
    let deep: Record<string, unknown> = { v: 1 };
    for (let i = 0; i < 12; i++) deep = { deep };
    expect(issues({ name: "Asha", meta: deep })).toEqual(["the payload is nested too deeply"]);
    expect(issues({ name: "Asha", meta: { blob: "x".repeat(70_000) } })).toEqual(["the payload is too large"]);
  });

  it("claims nothing about an unknown contract", () => {
    expect(validatePayloadAgainstContract(UNKNOWN_INPUT_CONTRACT, { anything: { at: "all" } })).toEqual({ ok: true });
  });
});

describe("a metadata change, before it may be stored", () => {
  it("accepts a description and a contract, trimmed and normalized", () => {
    expect(parseWorkflowMetadataPatch({ description: "  Sends the invoice  ", inputContract: declared([field("email", "string")]) })).toEqual({
      ok: true,
      patch: { description: "Sends the invoice", inputContract: declared([field("email", "string")]) },
    });
  });

  it("changes only what is named, and clears with null, an empty text or an unknown contract", () => {
    expect(parseWorkflowMetadataPatch({ description: "x" })).toEqual({ ok: true, patch: { description: "x" } });
    expect(parseWorkflowMetadataPatch({ description: "   " })).toEqual({ ok: true, patch: { description: null } });
    expect(parseWorkflowMetadataPatch({ description: null, inputContract: null })).toEqual({ ok: true, patch: { description: null, inputContract: null } });
    expect(parseWorkflowMetadataPatch({ inputContract: { source: "unknown" } })).toEqual({ ok: true, patch: { inputContract: null } });
  });

  it("refuses everything else, without repeating what was sent", () => {
    for (const bad of [
      null,
      [],
      "text",
      {},
      { webhookPath: "SECRET-PATH" },
      { description: "x", name: "SECRET-NAME" },
      { description: 5 },
      { description: "S".repeat(N8N_DESCRIPTION_MAX + 1) },
      { description: "password: SECRET123" },
      { description: "post to https://SECRET.test/webhook" },
      { description: "line\u2028SECRET" },
      { inputContract: { source: "declared", fields: [{ name: "SECRET FIELD" }] } },
      { inputContract: { nodes: [{ credentials: "SECRET" }] } },
    ]) {
      const result = parseWorkflowMetadataPatch(bad);
      expect(result.ok, JSON.stringify(bad)?.slice(0, 80)).toBe(false);
      expect(JSON.stringify(result)).not.toContain("SECRET");
    }
  });
});

describe("matching with metadata", () => {
  const wf = (workflowId: string, name: string, over: Partial<N8nWorkflowSummary> = {}): N8nWorkflowSummary => ({
    workflowId,
    name,
    active: true,
    description: null,
    trigger: "webhook",
    inputs: UNKNOWN_INPUT_CONTRACT,
    ...over,
  });

  it("matches on a description", () => {
    const mapping = mapRequestToWorkflows([wf("a", "Flow A", { description: "Chases unpaid invoices" }), wf("b", "Flow B")], "chase the unpaid invoice");
    expect(mapping.outcome).toBe("match");
    expect(mapping.candidates.map((c) => c.workflowId)).toEqual(["a"]);
  });

  it("matches on a declared input field name, split into words, or its description", () => {
    const list = [
      wf("a", "Flow A", { inputs: contractOf([field("customerEmail", "string")]) }),
      wf("b", "Flow B", { inputs: contractOf([field("ref", "string", { description: "The shipment tracking number" })]) }),
    ];
    expect(mapRequestToWorkflows(list, "something for this customer email").candidates.map((c) => c.workflowId)).toEqual(["a"]);
    expect(mapRequestToWorkflows(list, "shipment tracking").candidates.map((c) => c.workflowId)).toEqual(["b"]);
  });

  it("is ambiguous when only an input field separates two workflows — that is not a material difference", () => {
    const list = [wf("a", "Customer sync", { inputs: contractOf([field("email", "string")]) }), wf("b", "Customer export")];
    expect(mapRequestToWorkflows(list, "customer email").outcome).toBe("ambiguous");
  });

  it("lets a name outweigh an input field", () => {
    const list = [wf("a", "Refund order"), wf("b", "Flow B", { inputs: contractOf([field("refund", "boolean")]) })];
    const mapping = mapRequestToWorkflows(list, "refund");
    expect(mapping.outcome).toBe("match");
    expect(mapping.candidates[0]!.workflowId).toBe("a");
  });

  it("says inactive_only and none as before", () => {
    expect(mapRequestToWorkflows([wf("a", "Flow", { active: false, description: "Sends invoices" })], "invoice").outcome).toBe("inactive_only");
    expect(mapRequestToWorkflows([wf("a", "Flow", { description: "Sends invoices" })], "book a flight").outcome).toBe("none");
  });
});

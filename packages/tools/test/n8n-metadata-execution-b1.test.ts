// ---------------------------------------------------------------------------
// n8n Phase B.1 — the trigger and the discovery tool over declared contracts
// and a caller's real permission. Fakes only: no n8n, no database, no network.
// ---------------------------------------------------------------------------

import { describe, expect, it, vi } from "vitest";
import { UNKNOWN_INPUT_CONTRACT, type N8nDiscoveryResult, type N8nInputContract } from "@jarvis/core";
import { type N8nExecutionAccess, type N8nInputContractSource } from "../src/tools/n8n-tools.js";
import { N8nListWorkflowsTool } from "../src/tools/n8n-discovery-tool.js";
import { preApprovedN8nTool } from "./helpers/preapproved-n8n.js";

const context = { userId: "user-a", traceId: "trace-1" } as never;
const declared: N8nInputContract = { source: "declared", fields: [{ name: "email", type: "string", required: true }] };

function world(options: { contract?: N8nInputContract; access?: N8nExecutionAccess } = {}) {
  const send = vi.fn(async () => ({ remoteExecutionId: "remote-1", responseSummary: null }));
  const find = vi.fn(async (userId: string, id: string) =>
    userId === "user-a" && id === "wf-1" ? { id, userId, name: "Invoice", webhookPath: "hook", isActive: true, createdAt: new Date(0) } : null
  );
  const begin = vi.fn(async () => ({ record: { id: "run-1", status: "TRIGGERED" }, created: true }));
  const repo = {
    findWorkflowForUser: find,
    listRunKeys: async () => [],
    beginExecution: begin,
    markTransmitting: async () => true,
    markTriggered: async () => {},
    markFailed: async () => {},
  };
  const contracts: N8nInputContractSource = { contractFor: async () => options.contract ?? UNKNOWN_INPUT_CONTRACT };
  const tool = preApprovedN8nTool(
    { triggerWorkflow: send },
    repo as never,
    { hashPayload: () => "hash", buildIdempotencyKey: () => "key" },
    contracts,
    options.access
  );
  return { tool, send, find, begin };
}

describe("n8n.trigger and a declared contract", () => {
  it("refuses before anything is claimed or sent, naming fields and no value", async () => {
    const { tool, send, begin } = world({ contract: declared });
    const result = await tool.execute({ workflowId: "wf-1", payload: { mail: "SECRET-VALUE" } }, context);
    expect(result.success).toBe(false);
    expect(result.error).toContain('missing required field "email"');
    expect(result.error).toContain('unexpected field "mail"');
    expect(JSON.stringify(result)).not.toContain("SECRET-VALUE");
    expect(begin).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("says a payload was checked against the declared contract", async () => {
    const { tool, send } = world({ contract: declared });
    const result = await tool.execute({ workflowId: "wf-1", payload: { email: "a@b.test" } }, context);
    expect(result).toMatchObject({ success: true, data: { inputsChecked: "declared" } });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("never claims to have validated against an unknown contract", async () => {
    const { tool } = world();
    const result = await tool.execute({ workflowId: "wf-1", payload: { anything: 1 } }, context);
    expect(result).toMatchObject({ success: true, data: { inputsChecked: "not_checked" } });
    expect(String((result.data as { inputNote?: string }).inputNote)).toMatch(/not checked/i);
  });
});

describe("n8n.trigger and the caller's permission on the connection", () => {
  it("refuses a caller who may not execute, before reading the workflow", async () => {
    const { tool, send, find, begin } = world({ access: { canExecute: async () => false } });
    const result = await tool.execute({ workflowId: "wf-1", payload: {} }, context);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not allowed to run/i);
    expect(find).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses when the permission cannot be checked", async () => {
    const { tool, send } = world({ access: { canExecute: async () => Promise.reject(new Error("db down: SECRET")) } });
    const result = await tool.execute({ workflowId: "wf-1" }, context);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result)).not.toContain("SECRET");
    expect(send).not.toHaveBeenCalled();
  });

  it("asks about the session's user and runs for one who may", async () => {
    const canExecute = vi.fn(async () => true);
    const { tool, send } = world({ access: { canExecute } });
    // A caller cannot name another user: an extra parameter is refused outright (A3).
    expect((await tool.execute({ workflowId: "wf-1", userId: "user-b" }, context)).success).toBe(false);
    expect(canExecute).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect((await tool.execute({ workflowId: "wf-1" }, context)).success).toBe(true);
    expect(canExecute).toHaveBeenCalledWith("user-a");
    expect(canExecute).not.toHaveBeenCalledWith("user-b");
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("n8n.workflows.list", () => {
  const result: N8nDiscoveryResult = {
    state: "WORKFLOWS_AVAILABLE",
    connection: { kind: "customer_owned", ref: "deployment" },
    message: "",
    workflows: [{ workflowId: "wf-1", name: "Flow", active: true, description: "Chases invoices", trigger: "webhook", inputs: declared }],
    total: 1,
    truncated: false,
    canExecute: false,
  };

  it("passes on the description, the contract and whether the caller may run them", async () => {
    const tool = new N8nListWorkflowsTool({ discover: async () => result });
    const answer = await tool.execute({ request: "invoices" }, context);
    expect(answer).toMatchObject({
      success: true,
      data: { canExecute: false, workflows: [{ description: "Chases invoices", inputs: declared }], mapping: { outcome: "match" } },
    });
    expect(String((answer.data as { executeNote?: string }).executeNote)).toMatch(/may not run/i);
  });
});

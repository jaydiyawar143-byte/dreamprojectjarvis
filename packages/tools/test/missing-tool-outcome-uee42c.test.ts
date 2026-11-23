// ---------------------------------------------------------------------------
// UEE-4.2C — a tool that does not exist is a FAILURE, never a prevention.
//
// A hallucinated tool name used to be bucketed "prevented" (nothing ran, so it
// was kept out of `failed`), which let a turn whose only call named a tool that
// does not exist answer `success: true`. These tests run the REAL ToolExecutor,
// so they also pin the one string the core's classification compares against.
// A real policy, permission or approval prevention must stay what it was.
// ---------------------------------------------------------------------------

import { describe, expect, it, vi } from "vitest";
import {
  TOOL_NOT_FOUND_ERROR,
  buildExecutionReport,
  capabilityRefForTool,
  outcomeFromToolExecution,
  reportApprovedExecution,
  type IApprovalManager,
  type IPermissionChecker,
  type ITool,
  type ToolExecutionResult,
} from "@jarvis/core";
import { ToolExecutor } from "../src/executor.js";

const tool = (over: Partial<ITool> & { id: string }): ITool => ({
  name: over.id,
  description: over.id,
  category: "system",
  risk: "EXTERNAL_SIDE_EFFECT",
  parameters: [],
  requiresApproval: false,
  requiredPermissions: ["read"],
  version: "1.0.0",
  enabled: true,
  execute: async () => ({ success: true, data: {} }),
  validate: () => true,
  ...over,
});

const approvals = (): IApprovalManager =>
  ({
    requestApproval: vi.fn(async () => ({ id: "approval-1" })),
    findExistingForTool: vi.fn(async () => null),
    findApprovalsForTool: vi.fn(async () => []),
  }) as never;

function executor(tools: ITool[], opts: { permitted?: boolean; accessGate?: unknown; lifecycle?: unknown } = {}) {
  const perms: IPermissionChecker = { hasPermission: () => opts.permitted !== false };
  const registry = { get: (id: string) => tools.find((t) => t.id === id) };
  return new ToolExecutor(registry as never, perms, approvals(), { log: async () => undefined } as never, {
    ...(opts.accessGate ? { accessGate: opts.accessGate as never } : {}),
    ...(opts.lifecycle ? { lifecycle: opts.lifecycle as never } : {}),
  });
}

const call = (e: ToolExecutor, toolId: string, params: Record<string, unknown> = {}) =>
  e.execute({ toolId, params, userId: "u1", role: "member" as never, traceId: "t" });

const outcomeOf = (result: ToolExecutionResult, id: string, risk: ITool["risk"] = "EXTERNAL_SIDE_EFFECT") =>
  outcomeFromToolExecution(result, capabilityRefForTool({ id, risk }));
const reportOf = (result: ToolExecutionResult, id: string) => {
  const outcome = outcomeOf(result, id);
  return buildExecutionReport({ executions: [{ toolId: id, status: result.status, success: result.status === "completed", outcome }] as never });
};

describe("a tool that does not exist", () => {
  it("the real executor answers with exactly the string the core compares against, and no result", async () => {
    const result = await call(executor([]), "mcp.dates.days_between");
    expect(result.status).toBe("failed");
    expect(result.error).toBe(TOOL_NOT_FOUND_ERROR);
    expect(result.result).toBeUndefined();
  });

  it("is a FAILED outcome of kind tool_not_found, with a fixed safe sentence", async () => {
    const result = await call(executor([]), "mcp.dates.days_between");
    const outcome = outcomeOf(result, "mcp.dates.days_between");
    expect(outcome).toMatchObject({
      status: "failed",
      failure: { kind: "tool_not_found", code: "TOOL_NOT_FOUND", message: "That tool is not available." },
      sideEffect: "none",
      retryable: false,
    });
  });

  it("is reported as failed — not prevented, not denied, and never a success", async () => {
    const report = reportOf(await call(executor([]), "mcp.dates.days_between"), "mcp.dates.days_between");
    expect(report.state).toBe("failed");
    expect(report.counts).toMatchObject({ failed: 1, prevented: 0, denied: 0, succeeded: 0 });
    expect(report.allFailed).toBe(true);
    expect(report.verified).toBe(false);
  });

  it("an approved-action report says it failed, in fixed words that expose nothing internal", async () => {
    const result = await call(executor([]), "mcp.dates.days_between");
    const report = reportApprovedExecution(result, { id: "mcp.dates.days_between", risk: "EXTERNAL_SIDE_EFFECT" });
    expect(report.state).toBe("failed");
    expect(report.verified).toBe(false);
    expect(report.message).toBe("The action failed. That tool is not available.");
    expect(JSON.stringify(report)).not.toMatch(/stack|Error:|at .*\(|\.ts:|registry/i);
  });

  it("is failed for a read as well as a write", async () => {
    const result = await call(executor([]), "x.read");
    expect(outcomeOf(result, "x.read", "READ_ONLY")).toMatchObject({ status: "failed", failure: { kind: "tool_not_found" } });
  });

  it("is not guessed from near variants or from a tool's own words", () => {
    const base = { executionId: "e", toolId: "x", status: "failed", startedAt: new Date() } as ToolExecutionResult;
    for (const error of ["tool not found", "Tool not found: x", "Tool not found ", undefined]) {
      expect(outcomeOf({ ...base, error } as ToolExecutionResult, "x").status).toBe("failed");
      expect((outcomeOf({ ...base, error } as ToolExecutionResult, "x") as { failure: { kind: string } }).failure.kind).toBe("not_run");
    }
    // A tool that RAN and said it, in its own result, is an ordinary tool failure.
    const ran = { ...base, error: TOOL_NOT_FOUND_ERROR, result: { success: false, error: TOOL_NOT_FOUND_ERROR } } as ToolExecutionResult;
    expect(outcomeOf(ran, "x")).toMatchObject({ status: "failed", failure: { kind: "tool_failed" } });
  });
});

describe("real prevention keeps its meaning", () => {
  it("a missing permission is DENIED, not failed", async () => {
    const t = tool({ id: "write.guarded" });
    const result = await call(executor([t], { permitted: false }), "write.guarded");
    expect(result.status).toBe("permission_denied");
    expect(outcomeOf(result, "write.guarded")).toMatchObject({ status: "failed", failure: { kind: "refused" } });
    expect(reportOf(result, "write.guarded")).toMatchObject({ state: "denied", counts: { denied: 1, failed: 0, prevented: 0 } });
  });

  it("an access gate that refuses (a policy) is DENIED, not failed", async () => {
    const t = tool({ id: "write.gated-by-org" });
    const accessGate = { check: async () => ({ allowed: false, reason: "Not available to your organization." }) };
    const result = await call(executor([t], { accessGate }), "write.gated-by-org");
    expect(result.status).toBe("permission_denied");
    expect(reportOf(result, "write.gated-by-org").state).toBe("denied");
  });

  it("an approval-gated call is PENDING, nothing ran", async () => {
    const t = tool({ id: "write.needs-approval", requiresApproval: true, risk: "HIGH_IMPACT" });
    const result = await call(executor([t]), "write.needs-approval");
    expect(result.status).toBe("approval_pending");
    expect(reportOf(result, "write.needs-approval").state).toBe("pending");
  });

  it("invalid input never reached the tool: PREVENTED, as before", async () => {
    const t = tool({ id: "write.strict", validate: () => false });
    const result = await call(executor([t]), "write.strict");
    expect(result.error).toBe("Invalid input parameters");
    expect(outcomeOf(result, "write.strict")).toMatchObject({ status: "failed", failure: { kind: "not_run" } });
    expect(reportOf(result, "write.strict")).toMatchObject({ state: "prevented", counts: { prevented: 1, failed: 0 } });
  });

  it("a service that is shutting down refuses a write: PREVENTED, as before", async () => {
    const t = tool({ id: "write.during-shutdown" });
    const lifecycle = { canAcceptNewWork: () => false, trackExecution: () => ({ complete: () => undefined }) };
    const result = await call(executor([t], { lifecycle }), "write.during-shutdown");
    expect(result.status).toBe("failed");
    expect(reportOf(result, "write.during-shutdown").state).toBe("prevented");
  });

  it.each(["unavailable", "not_requested"] as const)("%s (stated by the orchestrator, not the executor) stays PREVENTED", (status) => {
    const result = { executionId: "e", toolId: "marketing.content.publish", status, startedAt: new Date() } as ToolExecutionResult;
    expect(reportOf(result, "marketing.content.publish").state).toBe("prevented");
  });
});

describe("what did not change", () => {
  it("a confirmed success is still a success", async () => {
    const t = tool({ id: "write.ok" });
    const result = await call(executor([t]), "write.ok");
    expect(reportOf(result, "write.ok")).toMatchObject({ state: "succeeded", verified: true });
    expect(reportApprovedExecution(result, { id: "write.ok", risk: "EXTERNAL_SIDE_EFFECT" })).toMatchObject({ state: "succeeded", verified: true, message: null });
  });

  it("a tool that ran and failed is still an ordinary failure", async () => {
    const t = tool({ id: "write.bad", execute: async () => ({ success: false, error: "Upstream hiccup" }) });
    const result = await call(executor([t]), "write.bad");
    expect(outcomeOf(result, "write.bad")).toMatchObject({ status: "failed", failure: { kind: "tool_failed" }, sideEffect: "possible" });
    expect(reportOf(result, "write.bad").state).toBe("failed");
  });
});

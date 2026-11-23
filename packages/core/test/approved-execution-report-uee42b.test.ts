// UEE-4.2B — the persisted run decides what a workflow trigger's report says.
import { describe, expect, it } from "vitest";
import { readWorkflowRunConfirmation, reportApprovedExecution } from "../src/approved-execution-report.js";
import type { ToolExecutionResult } from "../src/types/execution.js";
import type { WorkflowRunReader } from "../src/types/n8n.js";

const WRITE = "EXTERNAL_SIDE_EFFECT";
const TOOL = { id: "n8n.trigger", risk: WRITE };

const accepted = (runId: unknown = "run-1"): ToolExecutionResult =>
  ({
    executionId: "e",
    toolId: "n8n.trigger",
    status: "completed",
    startedAt: new Date(),
    result: { success: true, data: { status: "TRIGGERED" }, metadata: { workflowRunId: runId } },
  }) as ToolExecutionResult;

const readerOf = (runs: Record<string, { userId: string; status: string }>): WorkflowRunReader => ({
  async findRun(userId, runId) {
    const run = runs[runId];
    return run && run.userId === userId ? { status: run.status } : null;
  },
  async findRunByToolExecution() {
    return null;
  },
});

async function reportFor(status: string | null, reader?: WorkflowRunReader) {
  const r = reader ?? readerOf(status ? { "run-1": { userId: "u1", status } } : {});
  const workflowRun = await readWorkflowRunConfirmation(accepted(), TOOL, "u1", r);
  return { workflowRun, report: reportApprovedExecution(accepted(), TOOL, workflowRun ? { workflowRun } : {}) };
}

describe("readWorkflowRunConfirmation", () => {
  it("reads the run's recorded status under the caller's own user id", async () => {
    expect((await reportFor("SUCCEEDED")).workflowRun).toEqual({ status: "SUCCEEDED" });
  });

  it("another account's run reads as absent", async () => {
    const reader = readerOf({ "run-1": { userId: "someone-else", status: "SUCCEEDED" } });
    expect(await readWorkflowRunConfirmation(accepted(), TOOL, "u1", reader)).toBeUndefined();
  });

  it.each([
    ["no reader", undefined, "u1", accepted()],
    ["an empty user id", readerOf({}), "", accepted()],
    ["no run id", readerOf({ "run-1": { userId: "u1", status: "SUCCEEDED" } }), "u1", accepted(null)],
    ["a malformed run id", readerOf({}), "u1", accepted("../../etc")],
    ["a run id of the wrong type", readerOf({}), "u1", accepted(42)],
    ["a missing execution", readerOf({}), "u1", undefined],
  ])("%s → undefined", async (_label, reader, userId, execution) => {
    expect(await readWorkflowRunConfirmation(execution as never, TOOL, userId, reader as never)).toBeUndefined();
  });

  it("only a workflow trigger reads a run", async () => {
    const reader = readerOf({ "run-1": { userId: "u1", status: "SUCCEEDED" } });
    expect(await readWorkflowRunConfirmation(accepted(), { id: "whatsapp.send", risk: WRITE }, "u1", reader)).toBeUndefined();
  });

  it("a reader that throws is no confirmation, never an error", async () => {
    const reader: WorkflowRunReader = { findRun: async () => { throw new Error("db down"); } };
    expect(await readWorkflowRunConfirmation(accepted(), TOOL, "u1", reader)).toBeUndefined();
  });
});

describe("the report follows the recorded run", () => {
  it("TRIGGERED, or no record at all: pending, never success", async () => {
    for (const status of ["TRIGGERED", null]) {
      const { report } = await reportFor(status);
      expect(report.state).toBe("pending");
      expect(report.verified).toBe(false);
      expect(report.message).not.toMatch(/success|executed|completed/i);
    }
  });

  it("SUCCEEDED from a signed callback is the only confirmed success", async () => {
    const { report } = await reportFor("SUCCEEDED");
    expect(report).toMatchObject({ state: "succeeded", verified: true, message: null });
  });

  it("FAILED is a failure the workflow reported", async () => {
    const { report } = await reportFor("FAILED");
    expect(report.state).toBe("failed");
    expect(report.verified).toBe(false);
  });

  it("TIMED_OUT is uncertain: not a failure, not a success", async () => {
    const { report } = await reportFor("TIMED_OUT");
    expect(report.state).toBe("uncertain");
    expect(report.verified).toBe(false);
    expect(report.message).toMatch(/cannot tell/);
    expect(report.message).not.toMatch(/failed|success/i);
  });

  it("an unknown recorded status is treated as no confirmation", async () => {
    const { report } = await reportFor("WEIRD");
    expect(report.state).toBe("pending");
  });

  it("a late callback changes the answer on the next read", async () => {
    const runs: Record<string, { userId: string; status: string }> = { "run-1": { userId: "u1", status: "TIMED_OUT" } };
    const reader = readerOf(runs);
    expect((await reportFor(null, reader)).report.state).toBe("uncertain");
    runs["run-1"]!.status = "SUCCEEDED";
    expect((await reportFor(null, reader)).report.state).toBe("succeeded");
  });

  it("never carries the run id, a payload or a provider sentence", async () => {
    const { report } = await reportFor("TIMED_OUT");
    expect(JSON.stringify(report)).not.toContain("run-1");
  });
});

// ---------------------------------------------------------------------------
// UEE-4.1 — execution reporting integrity.
//
// Pure contract: aggregate counts and the fixed client sentence come from the
// normalized outcome of each execution, never from the tool's legacy `success`
// field, its status, or what a model then said. The tests here mutate those
// legacy fields and the outcomes independently so a report that drifts back to
// "status completed means success" fails loudly.
// ---------------------------------------------------------------------------

import { describe, expect, it } from "vitest";

import {
  buildExecutionReport,
  countExecutionOutcomes,
  reconcileToolExecutionSummary,
} from "../src/execution-report.js";
import { outcomeFromToolExecution, type CapabilityRef, type UnifiedExecutionOutcome } from "../src/execution-capability.js";
import type {
  ToolExecutionEntry,
  ToolExecutionResult,
  ToolExecutionStatus,
  ToolExecutionSummary,
} from "../src/types/execution.js";

const READ: CapabilityRef = { id: "data.read", kind: "native", risk: "READ_ONLY" };
const WRITE: CapabilityRef = { id: "meta.pause", kind: "native", risk: "HIGH_IMPACT" };
const WORKFLOW: CapabilityRef = { id: "n8n.trigger", kind: "n8n_workflow", risk: "EXTERNAL_SIDE_EFFECT" };

function execution(over: Partial<ToolExecutionResult> = {}): ToolExecutionResult {
  return {
    executionId: "exec-1",
    toolId: "data.read",
    status: "completed",
    result: { success: true },
    startedAt: new Date(0),
    completedAt: new Date(1),
    durationMs: 1,
    ...over,
  };
}

function outcome(exec: ToolExecutionResult, ref: CapabilityRef = READ): UnifiedExecutionOutcome {
  return outcomeFromToolExecution(exec, ref);
}

function entry(
  toolId: string,
  status: ToolExecutionStatus,
  resultOutcome: UnifiedExecutionOutcome,
  over: Partial<ToolExecutionEntry> = {}
): ToolExecutionEntry {
  return {
    toolId,
    status,
    success: status === "completed",
    outcome: resultOutcome,
    ...over,
  };
}

function summary(entries: ToolExecutionEntry[]): ToolExecutionSummary {
  const succeeded = entries.filter((e) => e.status === "completed").length;
  const failed = entries.filter((e) => ["failed", "timed_out"].includes(e.status)).length;
  const denied = entries.filter((e) =>
    ["permission_denied", "approval_required", "approval_pending", "approval_denied"].includes(e.status)
  ).length;
  return {
    total: entries.length,
    succeeded,
    failed,
    denied,
    allSucceeded: entries.length > 0 && succeeded === entries.length,
    allFailed: entries.length > 0 && (succeeded + denied) === 0 && failed > 0,
    executions: entries,
  };
}

describe("UEE-4.1 aggregate counts", () => {
  it("counts a confirmed read as the only success and lets the model's answer stand", () => {
    const entries = [entry("data.read", "completed", outcome(execution()))];
    const report = buildExecutionReport(summary(entries));

    expect(report.counts).toEqual({ total: 1, succeeded: 1, failed: 0, pending: 0, uncertain: 0, denied: 0, prevented: 0, unknown: 0 });
    expect(report.state).toBe("succeeded");
    expect(report.verified).toBe(true);
    expect(report.message).toBeNull();
  });

  it("never counts an accepted workflow trigger as a confirmed success", () => {
    const accepted = entry("n8n.trigger", "completed", outcome(execution({ toolId: "n8n.trigger", result: { success: true } }), WORKFLOW));
    const report = buildExecutionReport(summary([accepted]));

    expect(accepted.success).toBe(true);
    expect(report.counts.succeeded).toBe(0);
    expect(report.counts.pending).toBe(1);
    expect(report.state).toBe("pending");
    expect(report.verified).toBe(false);
    expect(report.message).toContain("pending");
    expect(report.message).toContain("cannot confirm");
    expect(report.message).not.toContain("completed successfully");
  });

  it("reports a timed-out write as uncertain, not as a clean failure or a success", () => {
    const timedOut = entry("meta.pause", "timed_out", outcome(execution({ toolId: "meta.pause", status: "timed_out", result: undefined, error: "timeout" }), WRITE));
    const report = buildExecutionReport(summary([timedOut]));

    expect(report.counts.failed).toBe(0);
    expect(report.counts.uncertain).toBe(1);
    expect(report.state).toBe("uncertain");
    expect(report.allFailed).toBe(false);
    expect(report.message).toContain("uncertain");
    expect(report.message).not.toContain("failed");
  });

  it("keeps a refusal separate from a failure and lets the answer stand", () => {
    const refused = entry("meta.pause", "permission_denied", outcome(execution({ toolId: "meta.pause", status: "permission_denied", result: undefined }), WRITE));
    const report = buildExecutionReport(summary([refused]));

    expect(report.counts.denied).toBe(1);
    expect(report.counts.failed).toBe(0);
    expect(report.state).toBe("denied");
    expect(report.allFailed).toBe(false);
    // Nothing ran, so there is no execution to narrate: the model's "I can't"
    // answer stays, and the refusal is still in the structured report.
    expect(report.message).toBeNull();
  });

  it("keeps a call that never reached the tool out of the failure count", () => {
    const prevented = entry("marketing.content.publish", "unavailable", outcome(
      execution({ toolId: "marketing.content.publish", status: "unavailable", result: undefined }), WRITE
    ));
    const report = buildExecutionReport(summary([prevented]));

    expect(report.counts.prevented).toBe(1);
    expect(report.counts.failed).toBe(0);
    expect(report.counts.denied).toBe(0);
    expect(report.state).toBe("prevented");
    expect(report.allFailed).toBe(false);
    expect(report.message).toBeNull();
  });

  it("keeps a tool the model only proposed out of the failure count", () => {
    const prevented = entry("meta.create", "not_requested", outcome(
      execution({ toolId: "meta.create", status: "not_requested", result: undefined }), WRITE
    ));
    const report = buildExecutionReport(summary([prevented]));

    expect(report.counts.prevented).toBe(1);
    expect(report.counts.failed).toBe(0);
    expect(report.state).toBe("prevented");
    expect(report.allFailed).toBe(false);
    expect(report.message).toBeNull();
  });

  it("keeps an unanswered approval out of the denied bucket", () => {
    const waiting = entry("meta.pause", "approval_pending", outcome(execution({ toolId: "meta.pause", status: "approval_pending", result: undefined }), WRITE));
    const report = buildExecutionReport(summary([waiting]));

    expect(report.counts.pending).toBe(1);
    expect(report.counts.denied).toBe(0);
    expect(report.state).toBe("pending");
  });

  it("lets the model's approval request stand when every execution is only waiting for approval", () => {
    for (const status of ["approval_required", "approval_pending"] as const) {
      const waiting = entry("meta.pause", status, outcome(execution({ toolId: "meta.pause", status, result: undefined }), WRITE));
      const report = buildExecutionReport(summary([waiting]));

      expect(report.state).toBe("pending");
      // Nothing ran: it is not a success, not verified, and has no fixed correction to replace the request.
      expect(report.counts).toEqual({ total: 1, succeeded: 0, failed: 0, pending: 1, uncertain: 0, denied: 0, prevented: 0, unknown: 0 });
      expect(report.verified).toBe(false);
      expect(report.allSucceeded).toBe(false);
      expect(report.message).toBeNull();
    }
    const two = buildExecutionReport(summary([
      entry("meta.pause", "approval_required", outcome(execution({ toolId: "meta.pause", status: "approval_required", result: undefined }), WRITE)),
      entry("meta.create", "approval_pending", outcome(execution({ toolId: "meta.create", status: "approval_pending", result: undefined }), WRITE)),
    ]));
    expect(two).toMatchObject({ state: "pending", verified: false, counts: { total: 2, pending: 2, succeeded: 0 }, message: null });
  });

  it("still reports a transmitted or in-progress execution as pending, and an uncertain one as uncertain", () => {
    const accepted = entry("n8n.trigger", "completed", outcome(execution({ toolId: "n8n.trigger", result: { success: true } }), WORKFLOW));
    const acceptedReport = buildExecutionReport(summary([accepted]));
    expect(acceptedReport.state).toBe("pending");
    expect(acceptedReport.message).toContain("still pending");

    // A write that is executing may already have an effect: it is pending WORK, not an approval request.
    const running = entry("meta.pause", "executing", outcome(execution({ toolId: "meta.pause", status: "executing", result: undefined }), WRITE));
    const runningReport = buildExecutionReport(summary([running]));
    expect(runningReport.state).toBe("pending");
    expect(runningReport.message).toContain("still pending");

    const timedOut = entry("meta.pause", "timed_out", outcome(execution({ toolId: "meta.pause", status: "timed_out", result: undefined }), WRITE));
    const timedOutReport = buildExecutionReport(summary([timedOut]));
    expect(timedOutReport.state).toBe("uncertain");
    expect(timedOutReport.message).toContain("uncertain");
  });

  it("does not let a waiting approval hide an execution that did run", () => {
    const waiting = entry("meta.pause", "approval_required", outcome(execution({ toolId: "meta.pause", status: "approval_required", result: undefined }), WRITE));
    const accepted = entry("n8n.trigger", "completed", outcome(execution({ toolId: "n8n.trigger", result: { success: true } }), WORKFLOW));
    const report = buildExecutionReport(summary([waiting, accepted]));

    expect(report.state).toBe("pending");
    expect(report.counts.pending).toBe(2);
    expect(report.message).toContain("pending");
    expect(report.message).toContain("cannot confirm");
  });

  it("reports a refused call and a call that never ran together as mixed, never as failed or succeeded", () => {
    const refused = entry("meta.pause", "permission_denied", outcome(execution({ toolId: "meta.pause", status: "permission_denied", result: undefined }), WRITE));
    const notRun = entry("meta.create", "not_requested", outcome(execution({ toolId: "meta.create", status: "not_requested", result: undefined }), WRITE));
    const report = buildExecutionReport(summary([refused, notRun]));

    expect(report.counts).toEqual({ total: 2, succeeded: 0, failed: 0, pending: 0, uncertain: 0, denied: 1, prevented: 1, unknown: 0 });
    expect(report.state).toBe("mixed");
    expect(report.mixed).toBe(true);
    expect(report.verified).toBe(false);
    expect(report.allSucceeded).toBe(false);
    expect(report.allFailed).toBe(false);
    expect(report.message).toBe(
      "This turn is only partly complete: 1 refused execution, 1 execution not run. I cannot say the whole request completed."
    );
    // Neither one is narrated as a failure or a confirmed success.
    expect(report.message).not.toContain("failure");
    expect(report.message).not.toContain("confirmed");
  });

  it("reports each category in a mixed turn and refuses to call the whole request complete", () => {
    const entries = [
      entry("data.read", "completed", outcome(execution())),
      entry("n8n.trigger", "completed", outcome(execution({ toolId: "n8n.trigger", result: { success: true } }), WORKFLOW)),
      entry("data.fail", "failed", outcome(execution({ toolId: "data.fail", status: "failed", result: { success: false }, error: "boom" }))),
      entry("meta.pause", "timed_out", outcome(execution({ toolId: "meta.pause", status: "timed_out", result: undefined }), WRITE)),
      entry("meta.create", "permission_denied", outcome(execution({ toolId: "meta.create", status: "permission_denied", result: undefined }), WRITE)),
    ];
    const report = buildExecutionReport(summary(entries));

    expect(report.counts).toEqual({ total: 5, succeeded: 1, failed: 1, pending: 1, uncertain: 1, denied: 1, prevented: 0, unknown: 0 });
    expect(report.state).toBe("mixed");
    expect(report.mixed).toBe(true);
    expect(report.verified).toBe(false);
    for (const word of ["1 execution confirmed", "1 failure", "1 pending execution", "1 uncertain execution", "1 refused execution"]) {
      expect(report.message).toContain(word);
    }
    expect(report.message).toContain("cannot say the whole request completed");
  });

  it("counts a missing outcome as unknown and never as a success", () => {
    const report = buildExecutionReport(summary([entry("data.read", "completed", undefined as never)]));

    expect(report.counts.unknown).toBe(1);
    expect(report.state).toBe("uncertain");
    expect(report.verified).toBe(false);
  });
});

describe("UEE-4.1 mutation resistance", () => {
  it("ignores a mutated legacy `success` flag when the outcome is pending", () => {
    const base = outcome(execution({ toolId: "n8n.trigger", result: { success: true } }), WORKFLOW);
    for (const success of [true, false]) {
      const report = buildExecutionReport(summary([entry("n8n.trigger", "completed", base, { success })]));
      expect(report.counts.pending).toBe(1);
      expect(report.counts.succeeded).toBe(0);
      expect(report.state).toBe("pending");
    }
  });

  it("changes the report when and only when the outcome's status changes", () => {
    const statuses = ["succeeded", "failed", "pending", "uncertain"] as const;
    const ref = WRITE;
    const cases = statuses.map((status) => {
      const exec = status === "uncertain"
        ? execution({ toolId: "meta.pause", status: "timed_out", result: undefined })
        : status === "pending"
        ? execution({ toolId: "meta.pause", status: "approval_pending", result: undefined })
        : status === "failed"
        ? execution({ toolId: "meta.pause", status: "failed", result: { success: false }, error: "boom" })
        : execution({ toolId: "meta.pause", status: "completed", result: { success: true } });
      const derived = outcome(exec, ref);
      expect(derived.status).toBe(status);
      return buildExecutionReport(summary([entry("meta.pause", exec.status, derived)])).state;
    });
    expect(cases).toEqual([...statuses]);
  });

  it("does not let a tampered model-shaped summary supply its own counts", () => {
    const honest = summary([entry("n8n.trigger", "completed", outcome(execution({ toolId: "n8n.trigger", result: { success: true } }), WORKFLOW))]);
    expect(countExecutionOutcomes({ executions: honest.executions }).succeeded).toBe(0);

    const forged = { ...honest, succeeded: 99, allSucceeded: true, total: 99 };
    expect(countExecutionOutcomes({ executions: forged.executions }).succeeded).toBe(0);
    expect(buildExecutionReport(forged).verified).toBe(false);
  });

  it("reconciles the legacy counters without editing a single entry", () => {
    const entries = [entry("n8n.trigger", "completed", outcome(execution({ toolId: "n8n.trigger", result: { success: true } }), WORKFLOW))];
    const before = summary(entries);
    const after = reconcileToolExecutionSummary({ ...before });

    expect(after).toMatchObject({ total: 1, succeeded: 0, failed: 0, denied: 0, allSucceeded: false, allFailed: false });
    expect(after.executions).toEqual(before.executions);
    expect(after.executions[0]).toMatchObject({ status: "completed", success: true });
  });

  it("preserves the legacy denied field while moving the outcome into the report", () => {
    const refused = entry("meta.pause", "permission_denied", outcome(
      execution({ toolId: "meta.pause", status: "permission_denied", result: undefined }), WRITE
    ));
    const before = summary([refused]);
    const after = reconcileToolExecutionSummary({ ...before });

    expect(after).toMatchObject({ failed: 0, denied: 1, allFailed: false });
    expect(buildExecutionReport(after).counts).toMatchObject({ denied: 1, failed: 0 });
  });

  it("does not mutate a failure into a failure when the outcome says it never ran", () => {
    const prevented = entry("marketing.content.publish", "unavailable", outcome(
      execution({ toolId: "marketing.content.publish", status: "unavailable", result: undefined }), WRITE
    ));
    const before = summary([prevented]);
    const after = reconcileToolExecutionSummary({ ...before });

    expect(after).toMatchObject({ failed: 0, denied: 0, allFailed: false });
    expect(buildExecutionReport(after).counts.prevented).toBe(1);
  });
});

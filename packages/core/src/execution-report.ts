// ---------------------------------------------------------------------------
// UEE-4.1 — Execution Outcome & Reporting Integrity.
//
// The bridge between a normalized tool outcome (UEE-4) and what a person is
// told. Pure and I/O-free. It reads only the execution summary's own outcomes
// and statuses: never a tool payload, a model message, a prompt or a parameter.
//
// THE DEFECT THIS FIXES. `ToolExecutionSummary` used to count `status ===
// "completed"` as a success. An n8n trigger that was merely ACCEPTED has that
// status, so it was counted and narrated as a completed workflow. A timed-out
// write was counted as a clean failure. Both are wrong: one is pending, the
// other uncertain. Here every execution goes into exactly one bucket, and a
// deterministic report is produced whenever something actually ran and the
// turn is not fully confirmed.
//
// An outcome that was PREVENTED from running (unavailable, not requested, an
// invalid call) is not a failed execution. It is kept out of `failed` and its
// turn keeps the model's explanation — the safety paths that stop a write
// before execution must still answer the person rather than return an error.
// ---------------------------------------------------------------------------

import type { ToolExecutionSummary } from "./types/execution.js";
import type { UnifiedExecutionOutcome } from "./execution-capability.js";

export type ExecutionReportState =
  | "not_run"
  | "succeeded"
  | "failed"
  | "pending"
  | "uncertain"
  | "denied"
  | "prevented"
  | "mixed";

export interface ExecutionReportCounts {
  total: number;
  /** Confirmed by the execution's own outcome. Never a pending trigger. */
  succeeded: number;
  /** The tool ran and reported a failure. Never a timeout on a write. */
  failed: number;
  pending: number;
  /** May have happened; must be checked, never retried or called a success. */
  uncertain: number;
  /** A person or policy refused it; nothing ran. */
  denied: number;
  /** The server never handed it to the tool (unavailable, not requested). */
  prevented: number;
  /** No trustworthy outcome could be derived. Reported as uncertain, not as a success. */
  unknown: number;
}

export interface ExecutionReport {
  state: ExecutionReportState;
  /** True only when every execution was confirmed to have succeeded. */
  verified: boolean;
  counts: ExecutionReportCounts;
  allSucceeded: boolean;
  allFailed: boolean;
  mixed: boolean;
  /**
   * A fixed correction for the client, or null when the model's own answer may
   * stand. Counts and categories only: no tool id, parameter, payload or
   * provider sentence is repeated here. A prevented or refused-only turn has
   * no execution to narrate, so its answer stands; so does a turn whose every
   * execution is still waiting for approval (nothing ran).
   */
  message: string | null;
}

// `approval_required` and `approval_pending` are not refusals: UEE-4 calls them
// pending, and a person may still answer them. Only a decided denial is denied.
const DENIAL_STATUSES = new Set([
  "permission_denied",
  "approval_denied",
]);

function isDenialStatus(status: string): boolean {
  return DENIAL_STATUSES.has(status);
}

/**
 * An execution that is only WAITING FOR A PERSON'S APPROVAL: the server held it
 * before anything ran (`sideEffect: "none"`), so there is nothing to report as
 * pending work and nothing that may have happened. Decided from the server-built
 * outcome alone — never from a model's metadata or words.
 */
function isAwaitingApproval(execution: Pick<ToolExecutionSummary["executions"][number], "outcome">): boolean {
  const outcome = execution.outcome;
  return (
    outcome !== undefined &&
    outcome.status === "pending" &&
    (outcome.reason === "approval_required" || outcome.reason === "approval_pending") &&
    outcome.sideEffect === "none"
  );
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

/**
 * Count executions by what actually happened, not by the tool's return shape.
 *
 * `succeeded` here means CONFIRMED success. The `success` field on an entry is
 * left alone: it continues to mean "the tool returned success", which is why
 * an accepted trigger can have `success: true` and `outcome.status: pending`.
 */
export function countExecutionOutcomes(summary: Pick<ToolExecutionSummary, "executions">): ExecutionReportCounts {
  const counts: ExecutionReportCounts = {
    total: 0,
    succeeded: 0,
    failed: 0,
    pending: 0,
    uncertain: 0,
    denied: 0,
    prevented: 0,
    unknown: 0,
  };

  for (const execution of summary.executions) {
    counts.total++;
    if (execution.outcome === undefined) {
      // A report can never repair a missing outcome by guessing: the safest
      // category is one that explicitly says it is not known.
      counts.unknown++;
      continue;
    }
    switch (outcomeCategory(execution.outcome, execution.status)) {
      case "succeeded":
        counts.succeeded++;
        break;
      case "failed":
        counts.failed++;
        break;
      case "pending":
        counts.pending++;
        break;
      case "uncertain":
        counts.uncertain++;
        break;
      case "denied":
        counts.denied++;
        break;
      case "prevented":
        counts.prevented++;
        break;
    }
  }
  return counts;
}

type ExecutionCategory = Exclude<ExecutionReportState, "not_run" | "mixed">;

/**
 * One bucket per execution. A refusal and a tool that never ran are not
 * failures — they are the system saying "this did not happen".
 */
export function outcomeCategory(
  outcome: UnifiedExecutionOutcome,
  toolStatus: string
): ExecutionCategory {
  if (outcome.status === "succeeded") return "succeeded";
  if (outcome.status === "pending") return "pending";
  if (outcome.status === "uncertain") return "uncertain";
  if (outcome.status === "failed") {
    if (outcome.failure.kind === "not_run") return "prevented";
    if (outcome.failure.kind === "refused" || isDenialStatus(toolStatus)) return "denied";
  }
  if (isDenialStatus(toolStatus)) return "denied";
  return "failed";
}

/**
 * The aggregate verdict and the fixed sentence a client may show.
 *
 * A turn with no tools is `not_run` and has no correction: a model answering
 * from its own knowledge has no execution to report. A refused or prevented
 * turn likewise has no execution to narrate. Any turn in which something DID
 * run and was not confirmed carries a report message, even when the rest
 * succeeded, so a model cannot bury a pending write under "all done".
 */
export function buildExecutionReport(summary: Pick<ToolExecutionSummary, "executions">): ExecutionReport {
  const counts = countExecutionOutcomes(summary);
  const allSucceeded = counts.total > 0 && counts.succeeded === counts.total;
  const allFailed = counts.total > 0 && counts.failed === counts.total;
  const categories = [
    counts.succeeded > 0,
    counts.failed > 0,
    counts.pending > 0,
    counts.uncertain > 0 || counts.unknown > 0,
    counts.denied > 0,
    counts.prevented > 0,
  ].filter(Boolean).length;
  const mixed = categories > 1;
  // A turn in which EVERY execution is still waiting for approval ran nothing: the
  // model's own request ("please confirm it") is the right answer, so no fixed
  // correction is sent. The state stays `pending` and nothing is `verified`.
  const approvalOnly = counts.total > 0 && summary.executions.every(isAwaitingApproval);

  let state: ExecutionReportState;
  if (counts.total === 0) state = "not_run";
  else if (allSucceeded) state = "succeeded";
  else if (mixed) state = "mixed";
  else if (counts.failed > 0) state = "failed";
  else if (counts.pending > 0) state = "pending";
  else if (counts.uncertain > 0 || counts.unknown > 0) state = "uncertain";
  else if (counts.denied > 0) state = "denied";
  else if (counts.prevented > 0) state = "prevented";
  else state = "mixed";

  return {
    state,
    verified: allSucceeded,
    counts,
    allSucceeded,
    allFailed,
    mixed,
    message: approvalOnly ? null : reportMessage(state, counts),
  };
}

function reportMessage(state: ExecutionReportState, counts: ExecutionReportCounts): string | null {
  if (state === "not_run" || state === "succeeded" || state === "denied" || state === "prevented") return null;

  if (state === "mixed") {
    // Only non-empty categories are named. A person should not be told about
    // "0 failures" when the thing that matters is the one pending write.
    const parts: string[] = [];
    if (counts.succeeded > 0) parts.push(`${plural(counts.succeeded, "execution")} confirmed`);
    if (counts.failed > 0) parts.push(plural(counts.failed, "failure"));
    if (counts.pending > 0) parts.push(plural(counts.pending, "pending execution"));
    const unresolved = counts.uncertain + counts.unknown;
    if (unresolved > 0) parts.push(plural(unresolved, "uncertain execution"));
    if (counts.denied > 0) parts.push(plural(counts.denied, "refused execution"));
    if (counts.prevented > 0) parts.push(plural(counts.prevented, "execution not run", "executions not run"));
    return `This turn is only partly complete: ${parts.join(", ")}. I cannot say the whole request completed.`;
  }

  if (state === "pending") {
    return `${plural(counts.pending, "execution")} ${counts.pending === 1 ? "is" : "are"} still pending. I cannot confirm that ${counts.pending === 1 ? "it" : "they"} completed.`;
  }

  if (state === "uncertain") {
    const n = counts.uncertain + counts.unknown;
    return `${plural(n, "outcome")} ${n === 1 ? "is" : "are"} uncertain. I cannot say whether ${n === 1 ? "it" : "they"} completed, so I have not reported ${n === 1 ? "it" : "them"} as a success.`;
  }

  return `${plural(counts.failed, "execution")} failed. Nothing was confirmed as completed.`;
}

/**
 * Update a legacy summary's counters from the authoritative outcomes.
 *
 * `success`, `status`, `error` and `durationMs` on each entry stay byte-for-byte
 * as they were: they are the tool's own return, not a verdict about the world.
 * `denied` is also preserved: it is the legacy status-based field, while the
 * richer outcome-based categories are on `ExecutionReport`. Only `succeeded`,
 * `failed` and the two aggregates are corrected, so a pending trigger is no
 * longer a confirmed success and a timeout is no longer a clean failure.
 */
export function reconcileToolExecutionSummary<T extends ToolExecutionSummary>(summary: T): T {
  const counts = countExecutionOutcomes(summary);
  return {
    ...summary,
    succeeded: counts.succeeded,
    failed: counts.failed,
    denied: summary.denied,
    allSucceeded: counts.total > 0 && counts.succeeded === counts.total,
    allFailed: counts.total > 0 && counts.failed === counts.total,
  };
}

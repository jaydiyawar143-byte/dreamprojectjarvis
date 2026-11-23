// ---------------------------------------------------------------------------
// UEE-4.2A — what a person is told after an APPROVED action ran.
//
// An approval-gated write does not run inside the orchestrator turn: it runs
// when the person confirms, from the chat route's CONFIRM branch or the
// Confirm button's endpoint. Both used to read `result.success` and say
// "executed successfully", which is exactly the claim UEE-4.1 removed from the
// orchestrator: an accepted n8n trigger has `status: "completed"` and
// `success: true` and has completed nothing.
//
// This is the ONE place both routes turn the executor's result into an outcome,
// a report and a sentence. Pure and I/O-free.
//
// WHAT IT READS. The executor's own `ToolExecutionResult` — its status, whether
// the result says success, the metadata flags `outcomeFromToolExecution` reads —
// and the tool's risk, which the caller takes from the server-held pending
// action, never from a request body or a model. It never reads a model's words:
// there is no parameter through which an `executionReport` or `toolExecution` a
// model wrote could arrive, so none can be trusted.
//
// WHAT IT NEVER SAYS. A provider's sentence, a payload, a parameter, an id of
// the provider's, or a credential. The sentences are fixed; a failure's wording
// is the classifier's fixed or safe-to-surface text, as UEE-4 already uses.
//
// FAIL CLOSED. A result that is missing, not an object, or carries a status this
// contract does not know has NO outcome, and no outcome is reported as
// uncertain — never as a success and never as a confirmed failure.
// ---------------------------------------------------------------------------

import { buildExecutionReport, type ExecutionReport, type ExecutionReportState } from "./execution-report.js";
import { capabilityRefForTool, outcomeFromToolExecution, type OutcomeFromToolExecutionOptions, type UnifiedExecutionOutcome, type WorkflowRunConfirmation } from "./execution-capability.js";
import { RiskLevelSchema, type RiskLevel } from "./types/tool.js";
import type { ToolExecutionEntry, ToolExecutionResult } from "./types/execution.js";
import type { WorkflowRunReader } from "./types/n8n.js";

/** What a route needs to say about one approved execution. All server-derived. */
export interface ApprovedExecutionReport {
  /** The aggregate verdict: one of `ExecutionReportState`. */
  readonly state: ExecutionReportState;
  /** True only when the execution was CONFIRMED to have succeeded. */
  readonly verified: boolean;
  /** The normalized outcome, or null when none could be derived (reported as uncertain). */
  readonly outcome: UnifiedExecutionOutcome | null;
  /** The same report the orchestrator builds, for the one execution. */
  readonly report: ExecutionReport;
  /**
   * A fixed sentence for the person, or null when the execution was confirmed
   * and the caller may report it as done.
   */
  readonly message: string | null;
}

/** What the caller knows about the tool: its id and, from the pending action, its risk. */
export interface ApprovedExecutionTool {
  readonly id: string;
  /** The server-held risk. Anything that is not a known risk level is read as a write. */
  readonly risk?: string;
}

const WRITE_RISK: RiskLevel = "EXTERNAL_SIDE_EFFECT";

/** A risk this contract recognises, else the most cautious one: a write. */
function readRisk(value: unknown): RiskLevel {
  const parsed = RiskLevelSchema.safeParse(value);
  return parsed.success ? parsed.data : WRITE_RISK;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The fixed sentence for one outcome. Counts and categories only; the one piece
 * of wording that is not written here is a definite failure's reason, which is
 * the classifier's own fixed or safe-to-surface text.
 */
function approvedExecutionMessage(state: ExecutionReportState, outcome: UnifiedExecutionOutcome | null): string | null {
  if (state === "succeeded") return null;

  if (outcome?.status === "pending") {
    return outcome.reason === "awaiting_confirmation"
      ? "The action was accepted, but it has not been confirmed as complete. I cannot say it finished."
      : outcome.reason === "in_progress"
        ? "The action is still in progress. I cannot say it finished."
        : "The action is not finished yet. I cannot say it completed.";
  }
  if (outcome?.status === "failed") {
    if (state === "denied") return "The action was refused, so it was not run.";
    if (state === "prevented") return "The action could not be run, so nothing was done.";
    return outcome.sideEffect === "possible"
      ? "The action did not report success, and it may have had an effect before it stopped. Check before trying again."
      : // The classifier's catch-all ("Data retrieval failed.") says nothing about an action; a specific wording does.
        outcome.failure.code === "TOOL_EXECUTION_FAILED"
        ? "The action failed."
        : `The action failed. ${outcome.failure.message}`;
  }
  if (state === "denied") return "The action was refused, so it was not run.";
  if (state === "prevented") return "The action could not be run, so nothing was done.";
  // Uncertain, or no outcome at all: never a success, never a confirmed failure.
  return "I cannot tell whether the action happened. I have not reported it as done. Check before trying again.";
}

/**
 * Normalize ONE approved execution and say what can honestly be said about it.
 *
 * Total: any input produces a report and nothing is thrown. `options` is how a
 * workflow run's own record is handed in once something reads it (UEE-4.2B);
 * until then an accepted trigger is `pending`, which is the correct answer.
 */
export function reportApprovedExecution(
  execution: ToolExecutionResult | null | undefined,
  tool: ApprovedExecutionTool,
  options: OutcomeFromToolExecutionOptions = {}
): ApprovedExecutionReport {
  let outcome: UnifiedExecutionOutcome | null = null;
  try {
    if (isRecord(execution) && typeof execution.status === "string") {
      const toolId = typeof tool?.id === "string" && tool.id.length > 0 ? tool.id : String(execution.toolId ?? "");
      const ref = capabilityRefForTool({ id: toolId, risk: readRisk(tool?.risk) });
      outcome = outcomeFromToolExecution(execution, ref, options);
    }
  } catch {
    outcome = null;
  }

  const status = isRecord(execution) && typeof execution.status === "string" ? execution.status : "unknown";
  // `success` here is the tool's return, kept as UEE-4.1 keeps it; `outcome` is what says what happened.
  const entry = {
    toolId: typeof tool?.id === "string" ? tool.id : "",
    status,
    success: isRecord(execution) && execution.status === "completed" && isRecord(execution.result) && execution.result.success === true,
    ...(outcome ? { outcome } : {}),
  } as ToolExecutionEntry;

  const report = buildExecutionReport({ executions: [entry] });
  return Object.freeze({
    state: report.state,
    verified: report.verified,
    outcome,
    report,
    message: approvedExecutionMessage(report.state, outcome),
  });
}

// ---------------------------------------------------------------------------
// UEE-4.2B — the persisted run decides what a workflow trigger's outcome is.
//
// An accepted trigger is `pending` until JARVIS's own record of the run says
// otherwise: SUCCEEDED or FAILED from a signed callback, TIMED_OUT from the
// 30-minute sweep (uncertain). This reads that record through the narrow
// `WorkflowRunReader` port — never the tool's words, never the database.
// ---------------------------------------------------------------------------


const RUN_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * What the repository recorded about the run THIS execution started, or
 * undefined when there is nothing to read (not a workflow trigger, no run id, no
 * reader, another account's run, or a read that failed). Undefined is "no
 * confirmation", which the outcome layer reports as pending — never as success.
 *
 * The user id is the caller's own, from the server-held pending action or task:
 * a run id a result carries is looked up under it, so it can only ever find that
 * account's run.
 */
export async function readWorkflowRunConfirmation(
  execution: ToolExecutionResult | null | undefined,
  tool: ApprovedExecutionTool,
  userId: string,
  reader: WorkflowRunReader | null | undefined
): Promise<WorkflowRunConfirmation | undefined> {
  try {
    if (!reader || typeof userId !== "string" || userId.length === 0) return undefined;
    if (capabilityRefForTool({ id: String(tool?.id ?? ""), risk: readRisk(tool?.risk) }).kind !== "n8n_workflow") return undefined;
    const metadata = isRecord(execution) && isRecord(execution.result) ? execution.result.metadata : undefined;
    const runId = isRecord(metadata) ? metadata.workflowRunId : undefined;
    if (typeof runId !== "string" || !RUN_ID.test(runId)) return undefined;
    const run = await reader.findRun(userId, runId);
    return run && typeof run.status === "string" ? { status: run.status } : undefined;
  } catch {
    return undefined;
  }
}

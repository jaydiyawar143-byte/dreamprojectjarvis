// ---------------------------------------------------------------------------
// UEE-4.2A.1 — reading what the SERVER says about an approved action.
//
// `POST /pending-actions/:id/confirm` answers with the executor's projected
// result and, beside it, `executionState`, `executionVerified` and
// `executionReport` — derived on the server from that result. A tool that was
// only ACCEPTED (an n8n trigger) has a `completed` result with `success: true`
// and is `pending` in the report; reading the result alone said "Executed
// successfully!". The report is what a screen believes.
//
// Nothing here trusts its input: it is JSON from the network. A value that is
// not one of the known states, or a report that disagrees with the state, is
// "invalid" and is shown as not confirmed — never as success. A response with
// no report at all (an older server) is "absent", and the caller keeps its
// previous reading of the result.
// ---------------------------------------------------------------------------

export type ExecutionState = "succeeded" | "failed" | "pending" | "uncertain" | "denied" | "prevented" | "mixed" | "not_run";

const STATES: ReadonlySet<string> = new Set(["succeeded", "failed", "pending", "uncertain", "denied", "prevented", "mixed", "not_run"]);

export type ExecutionVerdict =
  | { kind: "absent" }
  | { kind: "invalid" }
  | {
      kind: "report";
      state: ExecutionState;
      /** True only for a CONFIRMED success: state "succeeded" and the server's own verified flag. */
      confirmed: boolean;
      /** The server's fixed sentence, or null. Bounded; shown as text. */
      message: string | null;
    };

/** Fixed wording for a state, used when the server sent no usable sentence. Never says "success". */
export const EXECUTION_STATE_FALLBACK: Record<Exclude<ExecutionState, "succeeded">, string> = {
  pending: "The action was accepted, but it has not been confirmed as complete.",
  uncertain: "I cannot tell whether the action happened. Check before trying again.",
  failed: "The action failed.",
  denied: "The action was refused, so it was not run.",
  prevented: "The action could not be run, so nothing was done.",
  mixed: "The action was only partly confirmed.",
  not_run: "Nothing was run.",
};

const MAX_MESSAGE = 400;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function readExecutionVerdict(data: unknown): ExecutionVerdict {
  if (!isRecord(data)) return { kind: "absent" };
  const hasState = "executionState" in data;
  const hasReport = "executionReport" in data;
  const hasVerified = "executionVerified" in data;
  if (!hasState && !hasReport && !hasVerified) return { kind: "absent" };

  const state = data.executionState;
  if (typeof state !== "string" || !STATES.has(state)) return { kind: "invalid" };

  let verified = data.executionVerified === true;
  let message: string | null = null;
  if (hasReport) {
    const report = data.executionReport;
    if (!isRecord(report)) return { kind: "invalid" };
    // A report that disagrees with the state is not believed in either direction.
    if (report.state !== state) return { kind: "invalid" };
    if (typeof report.verified === "boolean") verified = verified && report.verified;
    else verified = false;
    if (typeof report.message === "string" && report.message.trim().length > 0 && report.message.length <= MAX_MESSAGE) {
      message = report.message.trim();
    }
  }

  return { kind: "report", state: state as ExecutionState, confirmed: state === "succeeded" && verified, message };
}

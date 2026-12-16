// ---------------------------------------------------------------------------
// UEE-4.2B — the n8n execution sweep: a run that never reports back.
//
// A workflow trigger is accepted long before the workflow finishes, and a
// finished workflow tells JARVIS by a signed callback. If that callback never
// comes the run would stay TRIGGERED forever and a person would be told
// "pending" for as long as they looked. This sweep is what ends that wait — in
// the honest direction:
//
//   TRIGGERED, TRANSMITTED, older than 30 minutes, no callback  → TIMED_OUT
//       UNCERTAIN. The workflow may have run; nothing is retried. A signed
//       callback that arrives later still settles it (SUCCEEDED or FAILED).
//
//   TRIGGERED, NEVER TRANSMITTED, older than 30 minutes         → FAILED (NOT_SENT)
//       The process died between claiming the run and sending it, so it
//       provably did nothing, and an identical request may start a new attempt.
//
// WHAT IT DOES NOT DO. It never calls n8n, never retries, never resends, and
// never touches a run that has a callback: every move is one conditional UPDATE
// in the repository, so a callback that lands first keeps the row and the sweep
// moves nothing. Whichever of the two reaches a row first wins it.
//
// SHAPE. The same as the memory retention sweep, for the same reasons: one
// interval timer started after the server listens; a tick that fires during a
// sweep joins it (never overlaps); the timer stops when draining begins and the
// in-flight sweep is tracked so the drain waits for it; each sweep is bounded.
//
// WHAT IT LOGS. Counts and a duration. Never a user id, a payload, a URL, a
// callback secret or anything n8n said. An audit row per moved run carries ids
// only: the run, the trace, the threshold.
// ---------------------------------------------------------------------------

import { randomUUID } from "node:crypto";
import { operationalLog } from "./observability/index.js";
import {
  N8N_STALE_EXECUTION_MS,
  N8N_SWEEP_BATCH_LIMIT,
  type AuditLogger,
  type IN8nRepository,
  type N8nSweptExecution,
  type ShutdownLifecycle,
} from "@jarvis/core";

export type N8nSweepLog = (level: "info" | "warn", event: string, meta?: Record<string, unknown>) => void;

/** The fallback sink: the operational log, stamped with this component. */
const sweepLog = operationalLog.child("n8n-execution-sweep");

/** At most this many batches per sweep, so one sweep is bounded however large a backlog is. */
export const N8N_SWEEP_MAX_BATCHES = 5;

export interface N8nExecutionSweepDeps {
  repo: Pick<IN8nRepository, "markTimedOut" | "failUntransmitted">;
  /** Optional: each moved run is recorded to the shared audit log when present. */
  auditLogger?: Pick<AuditLogger, "log">;
  now?: () => Date;
  /** How long a run may wait for its callback. Defaults to the owner's decision: 30 minutes. */
  staleAfterMs?: number;
  batchLimit?: number;
  maxBatches?: number;
}

export interface N8nSweepResult {
  /** Transmitted runs moved to TIMED_OUT (uncertain). */
  timedOut: number;
  /** Never-transmitted runs moved to FAILED (NOT_SENT). */
  notSent: number;
  batches: number;
}

export class N8nExecutionSweep {
  constructor(private readonly deps: N8nExecutionSweepDeps) {}

  async sweep(): Promise<N8nSweepResult> {
    const now = (this.deps.now ?? (() => new Date()))();
    const staleAfterMs = this.deps.staleAfterMs ?? N8N_STALE_EXECUTION_MS;
    const olderThan = new Date(now.getTime() - staleAfterMs);
    const limit = this.deps.batchLimit ?? N8N_SWEEP_BATCH_LIMIT;
    const maxBatches = this.deps.maxBatches ?? N8N_SWEEP_MAX_BATCHES;

    const result: N8nSweepResult = { timedOut: 0, notSent: 0, batches: 0 };
    for (let batch = 0; batch < maxBatches; batch++) {
      const timedOut = await this.deps.repo.markTimedOut(olderThan, limit);
      const notSent = await this.deps.repo.failUntransmitted(olderThan, limit);
      result.batches += 1;
      result.timedOut += timedOut.length;
      result.notSent += notSent.length;
      await this.audit(timedOut, "n8n.execution.timed_out", "pending", staleAfterMs);
      await this.audit(notSent, "n8n.execution.not_sent", "failure", staleAfterMs);
      // A short batch means the backlog is worked off; the rest waits for the next sweep.
      if (timedOut.length < limit && notSent.length < limit) break;
    }
    return result;
  }

  /**
   * The timeout is kept in the audit history even after a late callback settles
   * the run: the row's own status moves on, this record does not. Attribution
   * comes from the row; a failure to write it never undoes the (already durable) move.
   */
  private async audit(
    runs: N8nSweptExecution[],
    action: string,
    result: "pending" | "failure",
    staleAfterMs: number
  ): Promise<void> {
    if (!this.deps.auditLogger) return;
    for (const run of runs) {
      await this.deps.auditLogger
        .log({
          userId: run.userId,
          action,
          toolId: "n8n.trigger",
          result,
          traceId: run.traceId,
          metadata: { executionId: run.id, staleAfterMs },
        })
        .catch(() => {
          // The move is already stored; a missing audit row is not a failed sweep.
        });
    }
  }
}

// ---------------------------------------------------------------------------
// The timer
// ---------------------------------------------------------------------------

export interface N8nExecutionSweepSchedulerOptions {
  sweep: Pick<N8nExecutionSweep, "sweep">;
  lifecycle: ShutdownLifecycle;
  /** Milliseconds between sweeps. 0 or negative disables the sweep. */
  intervalMs: number;
  log?: N8nSweepLog;
}

export interface N8nExecutionSweepScheduler {
  /** Run (or join) one sweep now. */
  sweep(): Promise<void>;
  /** Stop the timer and wait for a sweep in flight. */
  stop(): Promise<void>;
}

const SWEEP_RISK = "LOW_IMPACT" as const;

export function startN8nExecutionSweep(options: N8nExecutionSweepSchedulerOptions): N8nExecutionSweepScheduler {
  const { lifecycle, intervalMs } = options;
  // Through the operational log by default — timestamped, attributed and
  // redacted — and never able to stop a sweep: whatever logs, a failure to log
  // is swallowed here, so a closed stream cannot end the timer or skip a pass.
  const sink: N8nSweepLog = options.log ?? ((level, event, meta) => sweepLog[level](event, meta));
  const log: N8nSweepLog = (level, event, meta) => {
    try {
      sink(level, event, meta);
    } catch {
      // Nowhere left to report it.
    }
  };

  if (intervalMs <= 0) {
    log("info", "n8n_execution_sweep_disabled", { reason: "JARVIS_N8N_SWEEP_INTERVAL_MS is 0 or negative" });
    return { sweep: () => Promise.resolve(), stop: () => Promise.resolve() };
  }

  let stopped = false;
  let inFlight: Promise<void> | null = null;

  const run = async (): Promise<void> => {
    const startedAt = Date.now();
    const handle = lifecycle.trackExecution(`n8n-execution-sweep-${randomUUID()}`, SWEEP_RISK);
    try {
      const result = await options.sweep.sweep();
      // Counts only: never a user id, never anything n8n said.
      if (result.timedOut > 0 || result.notSent > 0) {
        log("info", "n8n_execution_sweep_completed", { ...result, durationMs: Date.now() - startedAt });
      }
    } catch (error) {
      log("warn", "n8n_execution_sweep_error", { errorName: error instanceof Error ? error.name : typeof error });
    } finally {
      handle.complete();
    }
  };

  const sweep = (): Promise<void> => {
    if (stopped || !lifecycle.canAcceptNewWork(SWEEP_RISK)) return Promise.resolve();
    if (inFlight) return inFlight;
    const current = run();
    inFlight = current;
    void current.finally(() => {
      if (inFlight === current) inFlight = null;
    });
    return current;
  };

  let timer: ReturnType<typeof setInterval> | null = setInterval(() => void sweep(), intervalMs);
  const stopTimer = (): void => {
    if (timer !== null) clearInterval(timer);
    timer = null;
  };
  const unsubscribe = lifecycle.onStateChange((state) => {
    if (state !== "RUNNING") stopTimer();
  });

  log("info", "n8n_execution_sweep_started", { intervalMs });
  // The first sweep, now: what went stale while the process was down.
  void sweep();

  return {
    sweep,
    async stop() {
      if (stopped) return;
      stopped = true;
      stopTimer();
      unsubscribe();
      await inFlight;
    },
  };
}

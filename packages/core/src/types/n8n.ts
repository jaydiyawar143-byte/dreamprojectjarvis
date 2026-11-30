// ---------------------------------------------------------------------------
// n8n automation domain types (Sprint 5.4)
// ---------------------------------------------------------------------------
// The integration model is the one docs/ARCHITECTURE.md §9.1 already specifies:
//
//   - n8n runs as a separate service
//   - JARVIS communicates via REST webhooks
//   - JARVIS triggers workflows and receives results
//
// That last clause is why this is bidirectional: an outbound trigger starts a
// workflow, and n8n calls back asynchronously with the result. Both directions
// need their own authentication, and they use DIFFERENT secrets in opposite
// directions (see packages/n8n/src/config.ts).
// ---------------------------------------------------------------------------

import type { N8nWorkflowMetadataPatch } from "../n8n-workflow-discovery.js";

/**
 * Lifecycle of one workflow run.
 *
 * TRIGGERED is the ambiguous state: the request left JARVIS but no callback has
 * arrived. It is deliberately NOT treated as failure — an automation may have
 * side effects even if we never hear back, so it must never be auto-retried.
 * This mirrors the UNKNOWN status in the Phase 10 tool execution journal.
 */
export type N8nExecutionStatus = "TRIGGERED" | "SUCCEEDED" | "FAILED" | "TIMED_OUT";

/**
 * UEE-4.2B — how long a TRIGGERED run may wait for its callback before the
 * sweep marks it TIMED_OUT. Decided by the owner: 30 minutes.
 *
 * TIMED_OUT is UNCERTAIN, not failed: the workflow may have run. A valid signed
 * callback that arrives later still settles it.
 */
export const N8N_STALE_EXECUTION_MS = 30 * 60 * 1000;

/**
 * UEE-4.2C — the lifecycle version new code writes on every run it creates. The
 * database default is 0 (a legacy row, or one an older release inserted). Only a
 * run at THIS version has a trustworthy `transmittedAt`, so only it may be retried
 * after a not-sent failure or be marked NOT_SENT. Never inferred from another field.
 */
export const N8N_LIFECYCLE_VERSION = 1;

/** The most runs one sweep moves, so a backlog is worked off in bounded batches. */
export const N8N_SWEEP_BATCH_LIMIT = 100;

export interface N8nWorkflowRecord {
  id: string;
  userId: string;
  /** Operator-facing name. */
  name: string;
  /** n8n webhook path segment, e.g. "abc-123-def". Never a full URL. */
  webhookPath: string;
  isActive: boolean;
  createdAt: Date;
  /** Phase B.1 — written by an owner or admin; null when nobody has. */
  description?: string | null;
  /** Phase B.1 — the stored declared contract, UNPARSED: validate before use. Null means unknown. */
  inputContract?: unknown;
  /** Phase B.2 — the connection an approved proposal bound the row to. Null means bound to nothing. */
  tenantId?: string | null;
  instanceKey?: string | null;
  /** "<instance key>:<n8n id>" and the n8n versionId that was approved. */
  libraryEntryRef?: string | null;
  libraryVersionId?: string | null;
  /** The approved version the metadata was written against. */
  metadataVersionId?: string | null;
  /** Another version seen in n8n when a run was checked; null when none was. */
  observedVersionId?: string | null;
}

/** Phase B.2 — records what a run's version check saw. Never changes what is approved. */
export interface N8nVersionObserver {
  recordObservedVersion(userId: string, workflowId: string, versionId: string | null): Promise<void>;
}

/** Phase B.1 — the narrow surface that reads and writes a workflow's metadata, always by owner. */
export interface N8nWorkflowMetadataStore {
  findWorkflowForUser(userId: string, workflowId: string): Promise<N8nWorkflowRecord | null>;
  /** False when no row of this user's has that id. */
  updateWorkflowMetadata(
    userId: string,
    workflowId: string,
    patch: N8nWorkflowMetadataPatch,
    /** Phase B.2 — the approved version this write confirms the metadata against, when it does. */
    stamp?: { metadataVersionId: string | null }
  ): Promise<boolean>;
}

export interface N8nExecutionRecord {
  id: string;
  userId: string;
  workflowId: string;
  /** Deterministic key making a retried trigger a no-op. */
  idempotencyKey: string;
  /** n8n's own execution id, when it reports one. */
  remoteExecutionId: string | null;
  status: N8nExecutionStatus;
  /** SHA-256 of the request payload — auditable without storing the payload. */
  payloadHash: string;
  /** Callback event id, once a result has been applied. Blocks replay. */
  callbackEventId: string | null;
  resultSummary: string | null;
  errorCode: string | null;
  traceId: string;
  triggeredAt: Date;
  completedAt: Date | null;
  /**
   * UEE-4.2B — set immediately before the request is dispatched. NULL means the
   * request provably never left (the only case a failed attempt may be retried);
   * once set it is never cleared and the attempt is never retried automatically.
   */
  transmittedAt: Date | null;
  /** UEE-4.2B — when the 30-minute sweep timed the run out; kept after a late callback settles it. */
  timedOutAt: Date | null;
  /** UEE-4.2B — the executor's id for the call that triggered the run, when it had one. */
  toolExecutionId: string | null;
  /** UEE-4.2C — 0 for a legacy / older-release run, `N8N_LIFECYCLE_VERSION` for one written by lifecycle-aware code. */
  lifecycleVersion: number;
}

/** A3 — one run as an idempotency check needs it: its keys and how far it got. */
export type N8nRunKey = Pick<N8nExecutionRecord, "id" | "idempotencyKey" | "payloadHash" | "status" | "transmittedAt" | "lifecycleVersion">;

export interface N8nTriggerResult {
  /** n8n execution id when the instance returns one; null for fire-and-forget. */
  remoteExecutionId: string | null;
  /** Response body n8n returned synchronously, already size-bounded. */
  responseSummary: string | null;
}

/** Result payload posted back by an n8n workflow when it finishes. */
export interface N8nCallbackEvent {
  /** Unique per delivery. The replay/dedup key. */
  eventId: string;
  /** JARVIS execution id this result belongs to. */
  executionId: string;
  status: "success" | "error";
  remoteExecutionId: string | null;
  /** Free-form summary from the workflow, truncated before storage. */
  summary: string | null;
  errorMessage: string | null;
  timestamp: Date;
}

export interface RecordCallbackResult {
  applied: boolean;
  duplicate: boolean;
  /** True when no execution with this id exists. */
  notFound: boolean;
  /**
   * Owning tenant and trace of the affected execution, when one was found.
   *
   * The repository returns these because the callback itself cannot be trusted
   * to name a tenant: attribution must come from the row JARVIS created when it
   * triggered the workflow, never from the inbound payload.
   */
  userId?: string;
  traceId?: string;
  /**
   * UEE-4.2B — the callback was authentic and named a real run, but the run was
   * not in a state a callback may change (already SUCCEEDED or FAILED). Nothing
   * was written.
   */
  ineligible?: boolean;
  /** UEE-4.2B — the state the run was in when this callback settled it, when that was TIMED_OUT. */
  reconciledFrom?: "TIMED_OUT";
  /** The state the run is in after this call, when one was found. */
  status?: N8nExecutionStatus;
  /** The executor call that triggered the run, so the task that ran it can be resolved. */
  toolExecutionId?: string | null;
}

/** One run a sweep moved, with what a safe audit row and a task lookup need. Never a payload. */
export interface N8nSweptExecution {
  id: string;
  userId: string;
  traceId: string;
  toolExecutionId: string | null;
}

/**
 * UEE-4.2B — the one narrow read the reporting and task layers use to learn what
 * JARVIS recorded about a run. Scoped by user: another account's run reads as
 * absent. Never throws for a missing run; a failed read is the caller's to treat
 * as "no confirmation".
 */
export interface WorkflowRunReader {
  findRun(userId: string, runId: string): Promise<{ status: string } | null>;
  /**
   * UEE-4.2C — the run one executor call triggered, by the SAME user and the
   * executor's id (`tool_execution_id`). This is how a task left RUNNING finds the
   * run it is waiting on. Never an unscoped lookup: another account's run with the
   * same id reads as absent.
   */
  findRunByToolExecution(userId: string, toolExecutionId: string): Promise<{ status: string } | null>;
}

export interface IN8nRepository {
  /**
   * Resolves a workflow the user is allowed to trigger. Returns null when the
   * workflow does not exist OR belongs to another user — the caller must not be
   * able to tell those apart.
   */
  findWorkflowForUser(userId: string, workflowId: string): Promise<N8nWorkflowRecord | null>;

  listWorkflowsForUser(userId: string): Promise<N8nWorkflowRecord[]>;

  /**
   * A3 — every run of one of the user's workflows. All of them: a run left out
   * could be sent a second time.
   */
  listRunKeys(userId: string, workflowId: string): Promise<N8nRunKey[]>;

  /**
   * Claims an execution slot. A repeated idempotencyKey returns the EXISTING
   * row with created=false, so a retried trigger never starts a second run.
   */
  beginExecution(input: {
    userId: string;
    workflowId: string;
    idempotencyKey: string;
    payloadHash: string;
    traceId: string;
    /** UEE-4.2B — the executor's id for this call, so a callback can resolve its task. */
    toolExecutionId?: string;
  }): Promise<{ record: N8nExecutionRecord; created: boolean }>;

  /**
   * UEE-4.2B — says "the request is about to be dispatched". One conditional
   * UPDATE, only for a run that is still TRIGGERED, has no callback and has not
   * been marked before. True means the mark was written and the request may be
   * sent; false means it may not (the run moved, or the write found no row).
   * A write that cannot be made throws: nothing is sent without the mark.
   */
  markTransmitting(executionId: string): Promise<boolean>;

  /**
   * Records what n8n returned synchronously. Fills the remote id and summary only
   * while the run is still TRIGGERED with no callback applied; it never changes a
   * status, so an old webhook response cannot overwrite a newer callback result.
   * Returns whether the row was still eligible.
   */
  markTriggered(
    executionId: string,
    remoteExecutionId: string | null,
    responseSummary: string | null
  ): Promise<boolean>;

  /**
   * Records a trigger that never reached, or was rejected by, n8n. Moves only a
   * run that is still TRIGGERED with no callback applied; a SUCCEEDED, TIMED_OUT
   * or already FAILED run is never overwritten. Returns whether it moved.
   */
  markFailed(executionId: string, errorCode: string, message: string): Promise<boolean>;

  /**
   * Applies an async result. Idempotent on callbackEventId. Eligible runs are
   * TRIGGERED and TIMED_OUT (a late signed callback reconciles a timed-out run);
   * a run already SUCCEEDED or FAILED reports `ineligible` and is not written.
   */
  applyCallback(event: N8nCallbackEvent): Promise<RecordCallbackResult>;

  /**
   * UEE-4.2B — the stale-run sweep. Moves TRIGGERED runs that were TRANSMITTED
   * and have waited longer than `olderThan` with no callback to TIMED_OUT, by
   * conditional UPDATEs, at most `limit` per call. Returns the runs it moved.
   * Never touches a run that has a callback, and never a run that was not sent.
   */
  markTimedOut(olderThan: Date, limit: number): Promise<N8nSweptExecution[]>;

  /**
   * UEE-4.2B — the sweep's other half. A TRIGGERED run that is stale and was
   * NEVER transmitted (the process died between claiming the run and sending
   * it) provably did nothing: it becomes FAILED (NOT_SENT), and a later identical
   * request may start a new attempt. Same conditional-update discipline.
   */
  failUntransmitted(olderThan: Date, limit: number): Promise<N8nSweptExecution[]>;

  /** Tenant-scoped audit read. Never returns another user's executions. */
  listExecutionsForUser(
    userId: string,
    options?: { workflowId?: string; limit?: number }
  ): Promise<N8nExecutionRecord[]>;

  findExecutionForUser(userId: string, executionId: string): Promise<N8nExecutionRecord | null>;
}

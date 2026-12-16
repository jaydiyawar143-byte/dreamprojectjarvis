import { Prisma } from "@prisma/client";
import type { PrismaClient } from "@prisma/client";
import { N8N_LIFECYCLE_VERSION } from "@jarvis/core";
import type {
  IN8nRepository,
  N8nWorkflowMetadataPatch,
  N8nWorkflowMetadataStore,
  LibraryAllowlistRegistry,
  N8nWorkflowRecord,
  N8nExecutionRecord,
  N8nExecutionStatus,
  N8nRunKey,
  N8nCallbackEvent,
  N8nSweptExecution,
  RecordCallbackResult,
  WorkflowRunReader,
} from "@jarvis/core";

// ---------------------------------------------------------------------------
// PrismaN8nRepository (Sprint 5.4)
// ---------------------------------------------------------------------------
// Three invariants live here:
//
//  1. TENANT ISOLATION. Every lookup is filtered by userId. A workflow or
//     execution belonging to another user reads as "not found", never as
//     "forbidden" — IDOR-safe, and it does not confirm the id exists.
//
//  2. OUTBOUND IDEMPOTENCY. beginExecution relies on the unique constraint on
//     idempotency_key rather than a read-then-write check, which would race
//     under concurrent triggers and start two workflow runs.
//
//  3. INBOUND IDEMPOTENCY. applyCallback claims callback_event_id in the same
//     UPDATE that writes the result, and only for a row that has not already
//     been completed. A redelivered callback therefore matches no row.
//
//  4. RACE-SAFE LIFECYCLE (UEE-4.2B). Every write that moves a run is ONE
//     conditional UPDATE whose WHERE clause names the state it expects. Nothing
//     reads a status, decides in memory, and then writes:
//       - the webhook's own answer (markTriggered) and a failure (markFailed)
//         only touch a run that is still TRIGGERED with no callback applied, so
//         a slow webhook response can never overwrite a newer callback result;
//       - a callback moves TRIGGERED or TIMED_OUT, and only once;
//       - the sweep moves only TRIGGERED runs with no callback.
//     Whichever of a callback and a sweep reaches a row first wins it, and the
//     other matches zero rows and re-reads: a valid callback after a timeout
//     still settles the run.
//
//  5. SAFE RETRY (UEE-4.2B). transmitted_at is written immediately before the
//     request is dispatched. A FAILED run whose transmitted_at is still NULL
//     provably never left, so its idempotency key is retired (renamed, never
//     deleted) in one conditional UPDATE and a new attempt takes the key. A run
//     that was ever transmitted is never retried here.
//
//  6. VERSIONED PROOF (UEE-4.2C). "transmitted_at is NULL" only means "never
//     sent" for a run written by code that records it. lifecycle_version says
//     which: new code writes 1 explicitly; the column's default, 0, is what every
//     legacy row and anything an OLDER release inserts carries. The retry and the
//     NOT_SENT sweep both require version 1 INSIDE their conditional UPDATE, so a
//     run an older release already sent can never be retried or called "not sent"
//     — not even in a mixed fleet or after a rollback.
// ---------------------------------------------------------------------------

const UNIQUE_CONSTRAINT = "P2002";

function toWorkflow(row: {
  id: string;
  userId: string;
  name: string;
  webhookPath: string;
  isActive: boolean;
  createdAt: Date;
  description?: string | null;
  inputContract?: unknown;
  tenantId?: string | null;
  instanceKey?: string | null;
  libraryEntryRef?: string | null;
  libraryVersionId?: string | null;
  metadataVersionId?: string | null;
  observedVersionId?: string | null;
}): N8nWorkflowRecord {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    webhookPath: row.webhookPath,
    isActive: row.isActive,
    createdAt: row.createdAt,
    // Stored JSON is handed on unparsed: whoever uses it validates it again.
    description: row.description ?? null,
    inputContract: row.inputContract ?? null,
    tenantId: row.tenantId ?? null,
    instanceKey: row.instanceKey ?? null,
    libraryEntryRef: row.libraryEntryRef ?? null,
    libraryVersionId: row.libraryVersionId ?? null,
    metadataVersionId: row.metadataVersionId ?? null,
    observedVersionId: row.observedVersionId ?? null,
  };
}

function toExecution(row: {
  id: string;
  userId: string;
  workflowId: string;
  idempotencyKey: string;
  remoteExecutionId: string | null;
  status: string;
  payloadHash: string;
  callbackEventId: string | null;
  resultSummary: string | null;
  errorCode: string | null;
  traceId: string;
  triggeredAt: Date;
  completedAt: Date | null;
  transmittedAt: Date | null;
  timedOutAt: Date | null;
  toolExecutionId: string | null;
  lifecycleVersion: number;
}): N8nExecutionRecord {
  return {
    id: row.id,
    userId: row.userId,
    workflowId: row.workflowId,
    idempotencyKey: row.idempotencyKey,
    remoteExecutionId: row.remoteExecutionId,
    status: row.status as N8nExecutionStatus,
    payloadHash: row.payloadHash,
    callbackEventId: row.callbackEventId,
    resultSummary: row.resultSummary,
    errorCode: row.errorCode,
    traceId: row.traceId,
    triggeredAt: row.triggeredAt,
    completedAt: row.completedAt,
    transmittedAt: row.transmittedAt,
    timedOutAt: row.timedOutAt,
    toolExecutionId: row.toolExecutionId,
    lifecycleVersion: row.lifecycleVersion,
  };
}

/** How many times a claim or a callback re-reads after losing a race to another writer. */
const MAX_RACE_ROUNDS = 3;

export interface WorkflowRegistration {
  userId: string;
  name: string;
  webhookPath: string;
  entryRef: string;
  versionId: string;
  tenantId: string;
  instanceKey: string;
}

/**
 * The one write that puts a workflow on a trigger allow-list, inside the
 * caller's transaction: an approved proposal (18.3B), an owner's own addition
 * and an approved access request (n8n B.3) all come through here.
 */
export async function registerWorkflowRow(
  tx: Prisma.TransactionClient,
  input: WorkflowRegistration
): Promise<{ outcome: "created" | "unchanged" | "updated" | "conflict" }> {
  const { userId, name, webhookPath, entryRef, versionId, tenantId, instanceKey } = input;
  const byRef = await tx.n8nWorkflow.findFirst({ where: { userId, libraryEntryRef: entryRef }, orderBy: { createdAt: "asc" } });
  if (byRef) {
    // B.2 — an approved write is the only thing that binds a row. A newly
    // approved version forgets what a run saw; metadata another
    // Organization wrote does not follow the row to this one.
    const bound = byRef.tenantId === tenantId && byRef.instanceKey === instanceKey;
    const approval = {
      name,
      libraryVersionId: versionId,
      isActive: true,
      tenantId,
      instanceKey,
      observedVersionId: null,
      ...(byRef.tenantId && byRef.tenantId !== tenantId
        ? { description: null, inputContract: Prisma.DbNull, metadataVersionId: null }
        : {}),
    };
    if (byRef.webhookPath === webhookPath) {
      if (bound && byRef.libraryVersionId === versionId && byRef.isActive && !byRef.observedVersionId) {
        return { outcome: "unchanged" as const };
      }
      await tx.n8nWorkflow.update({ where: { id: byRef.id }, data: approval });
      return { outcome: "updated" as const };
    }
    const holder = await tx.n8nWorkflow.findUnique({ where: { userId_webhookPath: { userId, webhookPath } } });
    if (holder) return { outcome: "conflict" as const };
    await tx.n8nWorkflow.update({ where: { id: byRef.id }, data: { ...approval, webhookPath } });
    return { outcome: "updated" as const };
  }
  const holder = await tx.n8nWorkflow.findUnique({ where: { userId_webhookPath: { userId, webhookPath } } });
  if (holder) return { outcome: holder.libraryEntryRef === entryRef ? ("unchanged" as const) : ("conflict" as const) };
  await tx.n8nWorkflow.create({
    data: { userId, name, webhookPath, isActive: true, libraryEntryRef: entryRef, libraryVersionId: versionId, tenantId, instanceKey },
  });
  return { outcome: "created" as const };
}

export class PrismaN8nRepository implements IN8nRepository, LibraryAllowlistRegistry, WorkflowRunReader, N8nWorkflowMetadataStore {
  constructor(private prisma: PrismaClient) {}

  // Phase B.1 — one update, scoped by owner AND id in its WHERE clause, so
  // another account's row matches nothing. It touches the two metadata columns
  // only: it cannot make a workflow triggerable, active or point elsewhere. B.2
  // adds the stamp saying which approved version the metadata was confirmed against.
  async updateWorkflowMetadata(
    userId: string,
    workflowId: string,
    patch: N8nWorkflowMetadataPatch,
    stamp?: { metadataVersionId: string | null }
  ): Promise<boolean> {
    const { description, inputContract } = patch;
    const { count } = await this.prisma.n8nWorkflow.updateMany({
      where: { id: workflowId, userId },
      data: {
        ...(description !== undefined ? { description } : {}),
        ...(inputContract !== undefined
          ? { inputContract: inputContract === null ? Prisma.DbNull : (inputContract as unknown as Prisma.InputJsonValue) }
          : {}),
        ...(stamp ? { metadataVersionId: stamp.metadataVersionId } : {}),
      },
    });
    return count === 1;
  }

  // Phase B.2 — what a run's version check saw. One column, scoped by owner and
  // id; it approves nothing.
  async recordObservedVersion(userId: string, workflowId: string, versionId: string | null): Promise<void> {
    await this.prisma.n8nWorkflow.updateMany({ where: { id: workflowId, userId }, data: { observedVersionId: versionId } });
  }

  // -------------------------------------------------------------------------
  // Phase 18.3B — the trigger allow-list's one writer: a workflow added from
  // the Automation Library by an approved proposal. Idempotent. In ONE
  // transaction: the row this entry already has (same path: nothing to do;
  // another path, the workflow's webhook moved: the row follows it, unless
  // that path is another row's), or else a new row — and a path another row
  // already holds is never taken from it. Two registrations arriving
  // together meet the (user, path) unique key; the loser reads the winner.
  // -------------------------------------------------------------------------

  async registerLibraryWorkflow(input: WorkflowRegistration): Promise<{ outcome: "created" | "unchanged" | "updated" | "conflict" }> {
    const attempt = () => this.prisma.$transaction((tx) => registerWorkflowRow(tx, input));
    try {
      return await attempt();
    } catch (err) {
      if ((err as { code?: string }).code !== UNIQUE_CONSTRAINT) throw err;
      // Another registration took the path first: read what it left.
      return attempt();
    }
  }

  async findLibraryRegistrations(
    userId: string,
    entryRefs: string[],
    binding?: { tenantId: string; instanceKey: string }
  ): Promise<Array<{ entryRef: string; versionId: string | null }>> {
    if (entryRefs.length === 0) return [];
    const rows = await this.prisma.n8nWorkflow.findMany({
      where: {
        userId,
        isActive: true,
        libraryEntryRef: { in: entryRefs },
        // B.2 — a row bound to nothing, or elsewhere, is not on THIS allow-list,
        // so it can be proposed and approved again.
        ...(binding ? { tenantId: binding.tenantId, instanceKey: binding.instanceKey } : {}),
      },
      select: { libraryEntryRef: true, libraryVersionId: true },
    });
    return rows
      .filter((row): row is { libraryEntryRef: string; libraryVersionId: string | null } => row.libraryEntryRef !== null)
      .map((row) => ({ entryRef: row.libraryEntryRef, versionId: row.libraryVersionId }));
  }

  async findWorkflowForUser(
    userId: string,
    workflowId: string
  ): Promise<N8nWorkflowRecord | null> {
    const row = await this.prisma.n8nWorkflow.findFirst({
      // userId is part of the filter, not a post-hoc check.
      where: { id: workflowId, userId, isActive: true },
    });
    return row ? toWorkflow(row) : null;
  }

  async listWorkflowsForUser(userId: string): Promise<N8nWorkflowRecord[]> {
    const rows = await this.prisma.n8nWorkflow.findMany({
      where: { userId, isActive: true },
      orderBy: { createdAt: "desc" },
    });
    return rows.map(toWorkflow);
  }

  async listRunKeys(userId: string, workflowId: string): Promise<N8nRunKey[]> {
    const rows = await this.prisma.n8nExecution.findMany({
      where: { userId, workflowId },
      select: { id: true, idempotencyKey: true, payloadHash: true, status: true, transmittedAt: true, lifecycleVersion: true },
    });
    return rows.map((row) => ({ ...row, status: row.status as N8nExecutionStatus }));
  }

  async beginExecution(input: {
    userId: string;
    workflowId: string;
    idempotencyKey: string;
    payloadHash: string;
    traceId: string;
    toolExecutionId?: string;
  }): Promise<{ record: N8nExecutionRecord; created: boolean }> {
    for (let round = 0; round < MAX_RACE_ROUNDS; round++) {
      try {
        const row = await this.prisma.n8nExecution.create({
          data: {
            userId: input.userId,
            workflowId: input.workflowId,
            idempotencyKey: input.idempotencyKey,
            payloadHash: input.payloadHash,
            traceId: input.traceId,
            ...(input.toolExecutionId ? { toolExecutionId: input.toolExecutionId } : {}),
            // Explicit, never left to the column default (0 = "not lifecycle-aware").
            lifecycleVersion: N8N_LIFECYCLE_VERSION,
            status: "TRIGGERED",
          },
        });
        return { record: toExecution(row), created: true };
      } catch (err) {
        if ((err as { code?: string }).code !== UNIQUE_CONSTRAINT) throw err;
      }

      // Someone already claimed this exact (user, workflow, payload). Read what
      // they left rather than starting a second run.
      const existing = await this.prisma.n8nExecution.findUnique({
        where: { idempotencyKey: input.idempotencyKey },
      });
      if (!existing) continue; // The key was retired between the two statements: claim it again.

      if (existing.status === "FAILED" && existing.transmittedAt === null && existing.lifecycleVersion === N8N_LIFECYCLE_VERSION) {
        // PROVABLY NEVER SENT. Retire the key in ONE conditional UPDATE (the
        // attempt and its history stay, under a key nothing can collide with)
        // and go round again: the next create either wins the key or meets the
        // winner of a concurrent retry and reports that run instead.
        await this.prisma.n8nExecution.updateMany({
          where: {
            id: existing.id,
            idempotencyKey: input.idempotencyKey,
            status: "FAILED",
            transmittedAt: null,
            // The version is part of the WRITE, not only of the read above.
            lifecycleVersion: N8N_LIFECYCLE_VERSION,
          },
          data: { idempotencyKey: `${input.idempotencyKey}:retired:${existing.id}` },
        });
        continue;
      }
      return { record: toExecution(existing), created: false };
    }
    throw new Error("n8n execution could not be claimed");
  }

  async markTransmitting(executionId: string): Promise<boolean> {
    const result = await this.prisma.n8nExecution.updateMany({
      where: { id: executionId, status: "TRIGGERED", callbackEventId: null, transmittedAt: null },
      data: { transmittedAt: new Date() },
    });
    return result.count === 1;
  }

  async markTriggered(
    executionId: string,
    remoteExecutionId: string | null,
    responseSummary: string | null
  ): Promise<boolean> {
    // Fills what the webhook answered. Never sets a status: the run is already
    // TRIGGERED, and a run a callback has settled is left exactly as it is.
    const result = await this.prisma.n8nExecution.updateMany({
      where: { id: executionId, status: "TRIGGERED", callbackEventId: null },
      data: { remoteExecutionId, resultSummary: responseSummary },
    });
    return result.count === 1;
  }

  async markFailed(executionId: string, errorCode: string, message: string): Promise<boolean> {
    const result = await this.prisma.n8nExecution.updateMany({
      where: { id: executionId, status: "TRIGGERED", callbackEventId: null },
      data: {
        status: "FAILED",
        errorCode,
        resultSummary: message,
        completedAt: new Date(),
      },
    });
    return result.count === 1;
  }

  async applyCallback(event: N8nCallbackEvent): Promise<RecordCallbackResult> {
    for (let round = 0; round < MAX_RACE_ROUNDS; round++) {
      const existing = await this.prisma.n8nExecution.findUnique({
        where: { id: event.executionId },
      });
      if (!existing) {
        return { applied: false, duplicate: false, notFound: true };
      }
      // Attribution comes from the row JARVIS created, never from the payload.
      const owner = {
        userId: existing.userId,
        traceId: existing.traceId,
        toolExecutionId: existing.toolExecutionId,
        status: existing.status as N8nExecutionStatus,
      };

      // Already carries a callback: this is a redelivery of a result we applied.
      if (existing.callbackEventId !== null) {
        return { applied: false, duplicate: true, notFound: false, ...owner };
      }
      // Only a run still waiting (TRIGGERED) or one the sweep gave up on
      // (TIMED_OUT) may be settled. A run that already SUCCEEDED or FAILED is
      // never rewritten by a callback.
      if (existing.status !== "TRIGGERED" && existing.status !== "TIMED_OUT") {
        return { applied: false, duplicate: false, notFound: false, ineligible: true, ...owner };
      }

      const next: N8nExecutionStatus = event.status === "success" ? "SUCCEEDED" : "FAILED";
      try {
        // The conditional updateMany is what makes this atomic: it names the
        // state this read saw AND an unclaimed callback slot, so two callbacks,
        // or a callback and the sweep, race on the row and exactly one wins.
        const result = await this.prisma.n8nExecution.updateMany({
          where: { id: event.executionId, callbackEventId: null, status: existing.status },
          data: {
            callbackEventId: event.eventId,
            status: next,
            resultSummary: event.summary ?? existing.resultSummary,
            errorCode: event.status === "error" ? "WORKFLOW_FAILED" : null,
            remoteExecutionId: event.remoteExecutionId ?? existing.remoteExecutionId,
            completedAt: new Date(),
          },
        });
        if (result.count === 1) {
          return {
            applied: true,
            duplicate: false,
            notFound: false,
            ...owner,
            status: next,
            ...(existing.status === "TIMED_OUT" ? { reconciledFrom: "TIMED_OUT" as const } : {}),
          };
        }
        // The run moved between the read and the write (the sweep, or another
        // callback). Look again at what it is now.
      } catch (err) {
        // The unique index on callback_event_id caught a replay of the SAME event
        // id against a different execution.
        if ((err as { code?: string }).code === UNIQUE_CONSTRAINT) {
          return { applied: false, duplicate: true, notFound: false, ...owner };
        }
        throw err;
      }
    }
    // Still losing after every round: another writer is settling it. Nothing was written.
    return { applied: false, duplicate: true, notFound: false };
  }

  async markTimedOut(olderThan: Date, limit: number): Promise<N8nSweptExecution[]> {
    return this.sweep(olderThan, limit, true);
  }

  async failUntransmitted(olderThan: Date, limit: number): Promise<N8nSweptExecution[]> {
    return this.sweep(olderThan, limit, false);
  }

  /**
   * One bounded batch. The candidate read only NAMES rows; every move is its own
   * conditional UPDATE that re-states the whole eligibility test, so a row a
   * callback settled in between matches zero rows and is skipped.
   */
  private async sweep(olderThan: Date, limit: number, transmitted: boolean): Promise<N8nSweptExecution[]> {
    const take = Math.min(Math.max(Math.floor(limit), 1), 500);
    const eligible = {
      status: "TRIGGERED",
      callbackEventId: null,
      transmittedAt: transmitted ? { not: null } : null,
      triggeredAt: { lt: olderThan },
      // "Provably never sent" is only provable for a run that records transmitted_at. A legacy or
      // older-release run (version 0) is never classified NOT_SENT; the transmitted branch below
      // (TIMED_OUT) stays version-agnostic because it needs a recorded transmit time anyway.
      ...(transmitted ? {} : { lifecycleVersion: N8N_LIFECYCLE_VERSION }),
    } as const;
    const candidates = await this.prisma.n8nExecution.findMany({
      where: eligible,
      orderBy: { triggeredAt: "asc" },
      take,
      select: { id: true, userId: true, traceId: true, toolExecutionId: true },
    });

    const moved: N8nSweptExecution[] = [];
    const now = new Date();
    for (const candidate of candidates) {
      const result = await this.prisma.n8nExecution.updateMany({
        where: { ...eligible, id: candidate.id },
        data: transmitted
          ? { status: "TIMED_OUT", timedOutAt: now }
          : { status: "FAILED", errorCode: "NOT_SENT", resultSummary: "The request was never sent.", completedAt: now },
      });
      if (result.count === 1) moved.push(candidate);
    }
    return moved;
  }

  /** WorkflowRunReader: the run an executor call triggered, scoped to its owner (served by the (user_id, tool_execution_id) index). */
  async findRunByToolExecution(userId: string, toolExecutionId: string): Promise<{ status: string } | null> {
    const row = await this.prisma.n8nExecution.findFirst({
      where: { userId, toolExecutionId },
      orderBy: { triggeredAt: "desc" },
      select: { status: true },
    });
    return row ? { status: row.status } : null;
  }

  /** WorkflowRunReader: one run, by the caller's own user id. */
  async findRun(userId: string, runId: string): Promise<{ status: string } | null> {
    const row = await this.prisma.n8nExecution.findFirst({
      where: { id: runId, userId },
      select: { status: true },
    });
    return row ? { status: row.status } : null;
  }

  async listExecutionsForUser(
    userId: string,
    options?: { workflowId?: string; limit?: number }
  ): Promise<N8nExecutionRecord[]> {
    const rows = await this.prisma.n8nExecution.findMany({
      where: { userId, ...(options?.workflowId ? { workflowId: options.workflowId } : {}) },
      orderBy: { triggeredAt: "desc" },
      take: Math.min(Math.max(options?.limit ?? 50, 1), 200),
    });
    return rows.map(toExecution);
  }

  async findExecutionForUser(
    userId: string,
    executionId: string
  ): Promise<N8nExecutionRecord | null> {
    const row = await this.prisma.n8nExecution.findFirst({
      where: { id: executionId, userId },
    });
    return row ? toExecution(row) : null;
  }
}

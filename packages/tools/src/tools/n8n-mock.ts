import { createHash } from "node:crypto";
import { N8N_LIFECYCLE_VERSION, computeParamsHash, n8nApprovalBinding } from "@jarvis/core";
import type { ApprovalConsumptionInput, ApprovalConsumptionResult, N8nApprovalBinding } from "@jarvis/core";
import { MemoryApprovalConsumer, MemoryExecutionJournal, type MemoryApprovalRecord } from "../execution-journal.js";
import type {
  IN8nRepository,
  N8nCallbackEvent,
  N8nExecutionRecord,
  N8nExecutionStatus,
  N8nSweptExecution,
  N8nTriggerResult,
  N8nWorkflowRecord,
  RecordCallbackResult,
  WorkflowRunReader,
} from "@jarvis/core";
import type { N8nTriggerProvider, N8nTriggerOptions, N8nKeyDeriver, N8nApprovalPort } from "./n8n-tools.js";

// ---------------------------------------------------------------------------
// MockN8nProvider (Sprint 5.4)
// ---------------------------------------------------------------------------
// Mirrors meta-ads-mock.ts, google-ads-mock.ts and whatsapp-mock.ts: tests need
// no live n8n instance, no base URL, no API key, and no network.
//
// throwOnTrigger reproduces provider failures. The thrown error may carry a
// `classified` field so tests can exercise the sideEffectPossible branch, which
// is the difference between "safe to report failed" and "may have run".
// ---------------------------------------------------------------------------

export interface MockN8nProviderConfig {
  /** Thrown AFTER the transport recorded "about to send" — the request may have left. */
  throwOnTrigger?: Error;
  /** Thrown BEFORE it — the request provably never left (an invalid path, an early abort). */
  throwBeforeSend?: Error;
  delayMs?: number;
  remoteExecutionId?: string | null;
  responseSummary?: string | null;
}

export class MockN8nProvider implements N8nTriggerProvider {
  readonly triggered: {
    webhookPath: string;
    payload: Record<string, unknown>;
    correlation: { executionId: string; traceId: string };
  }[] = [];

  constructor(private config: MockN8nProviderConfig = {}) {}

  async triggerWorkflow(
    webhookPath: string,
    payload: Record<string, unknown>,
    correlation: { executionId: string; traceId: string },
    options?: N8nTriggerOptions
  ): Promise<N8nTriggerResult> {
    if (this.config.delayMs) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, this.config.delayMs);
        options?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("Aborted"));
        });
      });
    }
    if (options?.signal?.aborted) throw new Error("Aborted");
    if (this.config.throwBeforeSend) throw this.config.throwBeforeSend;
    if (options?.beforeSend) {
      // As the real client: a send that cannot be recorded is not made.
      try {
        await options.beforeSend();
      } catch {
        throw Object.assign(new Error("n8n request was not sent"), {
          classified: { code: "INTERNAL_ERROR", retryable: false, sideEffectPossible: false, message: "n8n request was not sent" },
        });
      }
    }
    if (this.config.throwOnTrigger) throw this.config.throwOnTrigger;

    this.triggered.push({ webhookPath, payload, correlation });
    return {
      remoteExecutionId: this.config.remoteExecutionId ?? "n8n-exec-1",
      responseSummary: this.config.responseSummary ?? null,
    };
  }
}

/**
 * Real hashing, so idempotency behaviour under test matches production. Only
 * the transport is faked.
 */
export const mockKeyDeriver: N8nKeyDeriver = {
  hashPayload(payload: unknown): string {
    const text = typeof payload === "string" ? payload : JSON.stringify(payload ?? null);
    return createHash("sha256").update(text, "utf8").digest("hex");
  },
  buildIdempotencyKey(userId: string, workflowId: string, payloadHash: string): string {
    return `n8n:${userId}:${workflowId}:${payloadHash}`;
  },
};

// ---------------------------------------------------------------------------
// InMemoryN8nRepository (UEE-4.2B)
// ---------------------------------------------------------------------------
// A test double that obeys the SAME lifecycle rules as PrismaN8nRepository, so a
// test of the tool, the callback route, the sweep or a task can state "a late
// callback after a timeout settles the run" without a database. Each method is
// the in-memory image of one conditional UPDATE: it checks the state it expects
// and writes in the same synchronous step. The database's own race behaviour is
// proved against PostgreSQL in the repository's integration test, not here.
//
// `now` is injectable so a test moves the clock instead of waiting 30 minutes.
// ---------------------------------------------------------------------------

export class InMemoryN8nRepository implements IN8nRepository, WorkflowRunReader {
  workflows: N8nWorkflowRecord[] = [];
  executions: N8nExecutionRecord[] = [];
  now: () => Date = () => new Date();
  private seq = 0;

  async findWorkflowForUser(userId: string, workflowId: string) {
    return this.workflows.find((w) => w.id === workflowId && w.userId === userId && w.isActive) ?? null;
  }
  async listWorkflowsForUser(userId: string) {
    return this.workflows.filter((w) => w.userId === userId && w.isActive);
  }

  async listRunKeys(userId: string, workflowId: string) {
    // As Prisma: every run of this workflow, retired keys included, as copies.
    return this.executions
      .filter((e) => e.userId === userId && e.workflowId === workflowId)
      .map(({ id, idempotencyKey, payloadHash, status, transmittedAt, lifecycleVersion }) => ({ id, idempotencyKey, payloadHash, status, transmittedAt, lifecycleVersion }));
  }

  async beginExecution(input: {
    userId: string;
    workflowId: string;
    idempotencyKey: string;
    payloadHash: string;
    traceId: string;
    toolExecutionId?: string;
  }): Promise<{ record: N8nExecutionRecord; created: boolean }> {
    const existing = this.executions.find((e) => e.idempotencyKey === input.idempotencyKey);
    if (existing && existing.status === "FAILED" && existing.transmittedAt === null && existing.lifecycleVersion === N8N_LIFECYCLE_VERSION) {
      // Provably never sent (and written by code that records it): retire the key (the attempt stays) and claim it anew.
      existing.idempotencyKey = `${input.idempotencyKey}:retired:${existing.id}`;
    } else if (existing) {
      return { record: existing, created: false };
    }
    const record: N8nExecutionRecord = {
      id: `exec-${++this.seq}`,
      userId: input.userId,
      workflowId: input.workflowId,
      idempotencyKey: input.idempotencyKey,
      remoteExecutionId: null,
      status: "TRIGGERED",
      payloadHash: input.payloadHash,
      callbackEventId: null,
      resultSummary: null,
      errorCode: null,
      traceId: input.traceId,
      triggeredAt: this.now(),
      completedAt: null,
      transmittedAt: null,
      timedOutAt: null,
      toolExecutionId: input.toolExecutionId ?? null,
      lifecycleVersion: N8N_LIFECYCLE_VERSION,
    };
    this.executions.push(record);
    return { record, created: true };
  }

  async markTransmitting(executionId: string): Promise<boolean> {
    const e = this.executions.find((x) => x.id === executionId);
    if (!e || e.status !== "TRIGGERED" || e.callbackEventId !== null || e.transmittedAt !== null) return false;
    e.transmittedAt = this.now();
    return true;
  }

  async markTriggered(executionId: string, remoteExecutionId: string | null, summary: string | null): Promise<boolean> {
    const e = this.executions.find((x) => x.id === executionId);
    if (!e || e.status !== "TRIGGERED" || e.callbackEventId !== null) return false;
    e.remoteExecutionId = remoteExecutionId;
    e.resultSummary = summary;
    return true;
  }

  async markFailed(executionId: string, errorCode: string, message: string): Promise<boolean> {
    const e = this.executions.find((x) => x.id === executionId);
    if (!e || e.status !== "TRIGGERED" || e.callbackEventId !== null) return false;
    e.status = "FAILED";
    e.errorCode = errorCode;
    e.resultSummary = message;
    e.completedAt = this.now();
    return true;
  }

  async applyCallback(event: N8nCallbackEvent): Promise<RecordCallbackResult> {
    const e = this.executions.find((x) => x.id === event.executionId);
    if (!e) return { applied: false, duplicate: false, notFound: true };
    const owner = { userId: e.userId, traceId: e.traceId, toolExecutionId: e.toolExecutionId, status: e.status };
    if (e.callbackEventId !== null || this.executions.some((x) => x.callbackEventId === event.eventId)) {
      return { applied: false, duplicate: true, notFound: false, ...owner };
    }
    if (e.status !== "TRIGGERED" && e.status !== "TIMED_OUT") {
      return { applied: false, duplicate: false, notFound: false, ineligible: true, ...owner };
    }
    const from = e.status;
    const next: N8nExecutionStatus = event.status === "success" ? "SUCCEEDED" : "FAILED";
    e.callbackEventId = event.eventId;
    e.status = next;
    e.resultSummary = event.summary ?? e.resultSummary;
    e.errorCode = event.status === "error" ? "WORKFLOW_FAILED" : null;
    e.remoteExecutionId = event.remoteExecutionId ?? e.remoteExecutionId;
    e.completedAt = this.now();
    return {
      applied: true,
      duplicate: false,
      notFound: false,
      ...owner,
      status: next,
      ...(from === "TIMED_OUT" ? { reconciledFrom: "TIMED_OUT" as const } : {}),
    };
  }

  async markTimedOut(olderThan: Date, limit: number): Promise<N8nSweptExecution[]> {
    return this.sweep(olderThan, limit, true);
  }
  async failUntransmitted(olderThan: Date, limit: number): Promise<N8nSweptExecution[]> {
    return this.sweep(olderThan, limit, false);
  }
  private sweep(olderThan: Date, limit: number, transmitted: boolean): N8nSweptExecution[] {
    const rows = this.executions
      .filter(
        (e) =>
          e.status === "TRIGGERED" &&
          e.callbackEventId === null &&
          (transmitted ? e.transmittedAt !== null : e.transmittedAt === null && e.lifecycleVersion === N8N_LIFECYCLE_VERSION) &&
          e.triggeredAt < olderThan
      )
      .sort((a, b) => a.triggeredAt.getTime() - b.triggeredAt.getTime())
      .slice(0, Math.max(1, limit));
    for (const e of rows) {
      if (transmitted) {
        e.status = "TIMED_OUT";
        e.timedOutAt = this.now();
      } else {
        e.status = "FAILED";
        e.errorCode = "NOT_SENT";
        e.resultSummary = "The request was never sent.";
        e.completedAt = this.now();
      }
    }
    return rows.map((e) => ({ id: e.id, userId: e.userId, traceId: e.traceId, toolExecutionId: e.toolExecutionId }));
  }

  async listExecutionsForUser(userId: string) {
    return this.executions.filter((e) => e.userId === userId);
  }
  async findExecutionForUser(userId: string, executionId: string) {
    return this.executions.find((e) => e.id === executionId && e.userId === userId) ?? null;
  }
  async findRunByToolExecution(userId: string, toolExecutionId: string) {
    const rows = this.executions.filter((x) => x.userId === userId && x.toolExecutionId === toolExecutionId);
    const e = rows.sort((a, b) => b.triggeredAt.getTime() - a.triggeredAt.getTime())[0];
    return e ? { status: e.status } : null;
  }
  async findRun(userId: string, runId: string) {
    const e = this.executions.find((x) => x.id === runId && x.userId === userId);
    return e ? { status: e.status } : null;
  }
}

/**
 * A3 — n8n.trigger approvals in memory, with the same consume-and-claim rules
 * as the Prisma store. For tests; production wires PrismaApprovalRepository.
 */
export class VolatileN8nApprovals implements N8nApprovalPort {
  readonly journal = new MemoryExecutionJournal();
  private readonly consumer = new MemoryApprovalConsumer(this.journal);
  private readonly bindings = new Map<string, N8nApprovalBinding>();

  /** An approved approval for these parameters, bound to the row as it is now. */
  approve(userId: string, params: Record<string, unknown>, workflow: N8nWorkflowRecord | null): string {
    const record = this.consumer.create({
      userId,
      toolId: "n8n.trigger",
      paramsHash: computeParamsHash(params),
      status: "approved",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    if (workflow) this.bindings.set(record.id, n8nApprovalBinding(workflow));
    return record.id;
  }

  status(id: string): MemoryApprovalRecord["status"] | undefined {
    return this.consumer.get(id)?.status;
  }

  setStatus(id: string, status: MemoryApprovalRecord["status"]): void {
    this.consumer.setStatus(id, status);
  }

  async findByIdForUser(id: string, userId: string) {
    const record = this.consumer.get(id);
    return record && record.userId === userId ? { toolId: record.toolId, binding: this.bindings.get(id) } : null;
  }

  consumeForExecution(input: ApprovalConsumptionInput): Promise<ApprovalConsumptionResult> {
    return this.consumer.consumeForExecution(input);
  }
}

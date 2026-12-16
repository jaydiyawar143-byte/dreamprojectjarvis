// ---------------------------------------------------------------------------
// Integration Reliability Stage 2 — background work meets the switch, and an
// expected refusal is not a success.
//
//   TASKS            a scheduled/queued task that needs a switched-off integration
//                    FAILS with the fixed sentence; its tool is never reached.
//   OUTCOME WORKER   a measurement that needs Meta insights while Meta is off is
//                    RELEASED for a later try. No outcome is finalised, nothing is
//                    invented, and what it records is the fixed sentence only.
//
// REAL: `ToolExecutor`, the composed gate, the strict repository (over a
// row-storing double), `TaskExecutionService`/`TaskService`, `OutcomeWorker`.
// DOUBLES: the tool bodies (spies — "reached the provider" means "its spy ran"),
// the task rows and outcome rows (in memory), the approval store, the audit sink.
//
// The recommendation bridge's handling of `permission_denied` (the status, the
// detail, no lifecycle change) is pinned by `recommendation-bridge.test.ts` in
// @jarvis/tools, and the analysis generator turns any executor refusal into an
// unread source; neither changes in Stage 2.
// ---------------------------------------------------------------------------

import { describe, expect, it, vi } from "vitest";
import {
  JARVIS_TASK_CREATOR,
  OutcomeWorker,
  calculateCanonicalKPIs,
  captureBaselineSnapshot,
  integrationDisabledReason,
  integrationStateUnavailableReason,
  type AuditLogger,
  type IApprovalManager,
  type IPermissionChecker,
  type OutcomeRecord,
  type OutcomeStorePort,
  type Role,
  type TaskStatus,
  type ToolResult,
} from "@jarvis/core";
import { PrismaIntegrationStateRepository, type TaskRecord } from "@jarvis/db";
import { BaseTool, ToolExecutor, ToolRegistry } from "@jarvis/tools";

import { TaskService } from "../src/services/tasks/task-service.js";
import { TaskExecutionService } from "../src/services/tasks/task-execution-service.js";
import { composeToolAccessGates, createIntegrationStateToolGate } from "../src/services/integrations/integration-state-gate.js";
import { countTaskRows } from "./helpers/count-task-rows.js";

const ROLE: Role = "owner";
const state = (enabled: boolean) => JSON.stringify({ enabled, enabledServices: [], lastSuccessfulSyncAt: null });
const KEY = (integration: string) => `integration_state:${integration}`;

function switches() {
  const rows = new Map<string, string>();
  const prisma = {
    userSetting: {
      findUnique: vi.fn(async ({ where }: { where: { userId_key: { userId: string; key: string } } }) => {
        const value = rows.get(`${where.userId_key.userId}|${where.userId_key.key}`);
        return value === undefined ? null : { value };
      }),
    },
  };
  return {
    repo: new PrismaIntegrationStateRepository(prisma as never),
    set: (userId: string, integration: string, value: string) => rows.set(`${userId}|${KEY(integration)}`, value),
  };
}

const allowAll: IPermissionChecker = { hasPermission: () => true };
const noApprovals = { requestApproval: vi.fn(), findApprovalsForTool: vi.fn().mockResolvedValue([]) } as unknown as IApprovalManager;
const audit = (): AuditLogger => ({ log: vi.fn(async () => undefined) }) as unknown as AuditLogger;

/** A tool that records that it ran. Its id is the one under test. */
class SpyTool extends BaseTool {
  public calls = 0;
  constructor(id: string, public body: () => ToolResult | Promise<ToolResult> = () => ({ success: true, data: { ok: true } })) {
    super(id, id, id, "integration", [], false, ["read"], "READ_ONLY");
  }
  async execute(): Promise<ToolResult> {
    this.calls += 1;
    return this.body();
  }
}

function executorWith(sw: ReturnType<typeof switches>, tools: SpyTool[]) {
  const registry = new ToolRegistry();
  for (const tool of tools) registry.register(tool);
  const gate = composeToolAccessGates([{ check: async () => ({ allowed: true as const }) }, createIntegrationStateToolGate({ reader: sw.repo })]);
  return new ToolExecutor(registry, allowAll, noApprovals, audit(), { accessGate: gate });
}

// --- TASKS --------------------------------------------------------------------

function taskStore() {
  const rows = new Map<string, TaskRecord>();
  let seq = 0;
  return {
    rows,
    async create(userId: string, input: { title: string; description?: string | null; createdBy?: string | null }) {
      const now = new Date();
      const row: TaskRecord = {
        id: `task-${++seq}`, userId, title: input.title, description: input.description ?? null, dueAt: null, priority: "NORMAL",
        status: "PENDING", startedAt: null, completedAt: null, error: null, remindedAt: null, scheduledAt: null, claimedAt: null,
        executionId: null, createdBy: input.createdBy ?? null, createdAt: now, updatedAt: now,
      };
      rows.set(row.id, row);
      return row;
    },
    async list(userId: string) { return [...rows.values()].filter((r) => r.userId === userId); },
    async listByStatus(userId: string, status: TaskStatus) { return [...rows.values()].filter((r) => r.userId === userId && r.status === status); },
    async countByStatus(userId: string, options: { createdBy?: string } = {}) { return countTaskRows(rows.values(), userId, options); },
    async findOwned(userId: string, taskId: string) { const row = rows.get(taskId); return row && row.userId === userId ? row : null; },
    async transitionOwned(userId: string, taskId: string, expectedFrom: TaskStatus, to: TaskStatus, options: { error?: string | null } = {}) {
      const row = rows.get(taskId);
      if (!row || row.userId !== userId) return { ok: false as const, reason: "not_found" as const, current: null };
      if (row.status !== expectedFrom) return { ok: false as const, reason: "state_changed" as const, current: row.status };
      row.status = to;
      if (to === "RUNNING") row.startedAt = new Date();
      if (to === "COMPLETED") { row.completedAt = new Date(); row.error = null; }
      if (to === "FAILED") row.error = options.error ?? null;
      return { ok: true as const, task: row };
    },
  };
}

function taskHarness(toolIds: string[]) {
  const sw = switches();
  const tools = toolIds.map((id) => new SpyTool(id));
  const executor = executorWith(sw, tools);
  const store = taskStore();
  const taskService = new TaskService({ tasks: store });
  const execution = new TaskExecutionService({ tasks: taskService, executor, allowedToolIds: new Set(toolIds) });
  const pending = async (userId: string) => {
    const created = await taskService.createTask(userId, { title: "Send the follow-up", createdBy: JARVIS_TASK_CREATOR });
    if (!created.ok) throw new Error("setup failed");
    return created.task;
  };
  const run = async (userId: string, toolId: string) => {
    const task = await pending(userId);
    const outcome = await execution.executeTask(userId, task.id, { toolId, params: {}, role: ROLE });
    return { task, outcome, row: store.rows.get(task.id)! };
  };
  return { sw, tools, run };
}

describe("a task that needs a switched-off integration", () => {
  it("FAILS with the fixed sentence and never reaches the tool", async () => {
    const h = taskHarness(["whatsapp.send"]);
    h.sw.set("alice", "whatsapp", state(false));
    const { row, outcome } = await h.run("alice", "whatsapp.send");

    expect(row.status).toBe("FAILED");
    expect(row.error).toBe(integrationDisabledReason("whatsapp"));
    expect(h.tools[0]!.calls).toBe(0);
    expect(outcome.ok && outcome.execution.status).toBe("permission_denied");
  });

  it("FAILS, naming the unverifiable state, for a corrupt switch", async () => {
    const h = taskHarness(["whatsapp.send"]);
    h.sw.set("alice", "whatsapp", "{broken");
    const { row } = await h.run("alice", "whatsapp.send");
    expect(row.status).toBe("FAILED");
    expect(row.error).toBe(integrationStateUnavailableReason("whatsapp"));
    expect(h.tools[0]!.calls).toBe(0);
  });

  it("COMPLETES when the integration is on, or has no state recorded", async () => {
    const h = taskHarness(["whatsapp.send"]);
    expect((await h.run("alice", "whatsapp.send")).row.status).toBe("COMPLETED");
    h.sw.set("bob", "whatsapp", state(true));
    expect((await h.run("bob", "whatsapp.send")).row.status).toBe("COMPLETED");
    expect(h.tools[0]!.calls).toBe(2);
  });

  it("is per user: Alice's switch does not fail Bob's task", async () => {
    const h = taskHarness(["whatsapp.send"]);
    h.sw.set("alice", "whatsapp", state(false));
    expect((await h.run("alice", "whatsapp.send")).row.status).toBe("FAILED");
    expect((await h.run("bob", "whatsapp.send")).row.status).toBe("COMPLETED");
  });
});

// --- OUTCOME WORKER -----------------------------------------------------------

const DAY = 24 * 60 * 60 * 1000;
const LONG_AGO = new Date(Date.now() - 9 * DAY).toISOString();

function readyOutcome(overrides: Partial<OutcomeRecord> = {}): OutcomeRecord {
  const kpis = calculateCanonicalKPIs({ spend: 200, impressions: 20000, clicks: 400, reach: 16000, conversions: 10, revenue: 500 });
  const baseline = captureBaselineSnapshot(
    {
      accountId: "act_test", level: "CAMPAIGN", entityId: "cmp_123", currency: "USD", timezone: "UTC",
      window: { type: "last_7_days", startDate: "2026-08-08", endDate: "2026-08-14" }, recordCount: 7, kpis, quality: "COMPLETE",
      fetchedAt: LONG_AGO, source: "meta-graph",
    },
    { fetchedAt: LONG_AGO }
  );
  return {
    outcomeId: "outcome_1", recommendationId: "rec_1", executionId: "exec_1", accountId: "act_test", entityType: "CAMPAIGN",
    entityId: "cmp_123", actionType: "PAUSE_CAMPAIGN", objective: "OUTCOME_SALES", primaryMetric: "CPA", baseline,
    measurement: null, comparison: null, outcome: null, confidence: null, dataQuality: null,
    attributionStatus: "ATTRIBUTION_PENDING", confounders: [],
    measurementWindow: {
      stabilizationMs: DAY, measurementMs: 7 * DAY, attributionWindowMs: 7 * DAY, minimumDataDays: 3,
      minimumSpend: 10, minimumConversions: 3, maxDataAgeMs: 2 * DAY,
    },
    measurementState: "READY", measuredAt: null, createdAt: LONG_AGO, userId: "alice",
    ...overrides,
  };
}

function outcomeStore(records: OutcomeRecord[]) {
  const finalize = vi.fn(async () => true);
  const create = vi.fn(async () => undefined);
  const createRevision = vi.fn(async () => undefined);
  const store = {
    outcomes: records,
    finalize,
    create,
    createRevision,
    findDueOutcomes: vi.fn(async () => records.filter((o) => o.measurementState !== "FINALIZED")),
    claimOutcome: vi.fn(async (id: string) => {
      const record = records.find((o) => o.outcomeId === id);
      if (!record || record.measurementState === "COLLECTING") return false;
      record.measurementState = "COLLECTING";
      return true;
    }),
    releaseOutcome: vi.fn(async (id: string, to: OutcomeRecord["measurementState"]) => {
      const record = records.find((o) => o.outcomeId === id);
      if (record) record.measurementState = to;
      return Boolean(record);
    }),
    updateMeasurementState: vi.fn(async () => true),
    findRecentlyFinalized: vi.fn(async () => []),
    getLearningHistory: vi.fn(async () => []),
    getRevisions: vi.fn(async () => ({ items: [], total: 0 })),
    listByAccount: vi.fn(async () => ({ items: [], total: 0 })),
  };
  return store as unknown as OutcomeStorePort & typeof store;
}

describe("the outcome worker while Meta is switched off", () => {
  it("releases the record for a later try, finalises nothing, and records only the fixed sentence", async () => {
    const sw = switches();
    sw.set("alice", "meta", state(false));
    const insights = new SpyTool("meta.insights");
    const store = outcomeStore([readyOutcome()]);
    const worker = new OutcomeWorker(executorWith(sw, [insights]) as never, store);

    const result = await worker.processDue();

    expect(insights.calls).toBe(0);
    expect(result.processedCount).toBe(0);
    expect(result.finalizedCount).toBe(0);
    expect(result.failedCount).toBe(1);
    expect(store.finalize).not.toHaveBeenCalled();
    expect(store.createRevision).not.toHaveBeenCalled();
    expect(store.outcomes[0]!.measurementState).toBe("READY");
    expect(result.errors).toEqual([`Meta insights error for account act_test: ${integrationDisabledReason("meta")}`]);
  });

  it("does the same when the state is corrupt — it never invents a measurement", async () => {
    const sw = switches();
    sw.set("alice", "meta", "[]");
    const insights = new SpyTool("meta.insights");
    const store = outcomeStore([readyOutcome()]);
    const result = await new OutcomeWorker(executorWith(sw, [insights]) as never, store).processDue();
    expect(insights.calls).toBe(0);
    expect(store.finalize).not.toHaveBeenCalled();
    expect(result.errors).toEqual([`Meta insights error for account act_test: ${integrationStateUnavailableReason("meta")}`]);
  });

  it("asks the record's own user: Alice's switch does not stop Bob's measurement from reaching Meta", async () => {
    const sw = switches();
    sw.set("alice", "meta", state(false));
    const insights = new SpyTool("meta.insights", () => ({ success: true, data: { insights: [] } }));
    const store = outcomeStore([readyOutcome({ outcomeId: "a", userId: "alice" }), readyOutcome({ outcomeId: "b", userId: "bob", accountId: "act_bob" })]);
    await new OutcomeWorker(executorWith(sw, [insights]) as never, store).processDue();
    // Alice's group was refused before the tool; Bob's reached it (once).
    expect(insights.calls).toBe(1);
  });
});

// --- LOGGING ------------------------------------------------------------------

describe("the outcome worker's sweep log while an integration is switched off", () => {
  const OFF = `Meta insights error for account act_test: ${integrationDisabledReason("meta")}`;
  const UNVERIFIED = `Meta insights error for account act_test: ${integrationStateUnavailableReason("meta")}`;
  const REAL = "Meta insights error for account act_9: Gateway Timeout";

  async function sweeps(results: Array<{ errors: string[]; failedCount?: number }>) {
    const { ShutdownLifecycle } = await import("@jarvis/core");
    const { startOutcomeWorkerSweep } = await import("../src/services/outcome-worker-scheduler.js");
    const lines: Array<{ level: string; event: string; meta?: Record<string, unknown> }> = [];
    let i = 0;
    const scheduler = startOutcomeWorkerSweep({
      worker: {
        processDue: async () => {
          const next = results[Math.min(i++, results.length - 1)]!;
          return { processedCount: 0, finalizedCount: 0, revisionCount: 0, failedCount: next.failedCount ?? next.errors.length, errors: next.errors };
        },
      },
      lifecycle: new ShutdownLifecycle(),
      intervalMs: 3_600_000,
      log: (level, event, meta) => void lines.push({ level, event, ...(meta ? { meta } : {}) }),
    });
    for (let n = 0; n < results.length; n++) await scheduler.sweep();
    await scheduler.stop();
    return lines;
  }

  it("reports an expected 'switched off' refusal once, at info level, not as a warning every sweep", async () => {
    const lines = await sweeps([{ errors: [OFF] }, { errors: [OFF] }, { errors: [OFF] }]);
    expect(lines.filter((l) => l.level === "warn")).toEqual([]);
    const off = lines.filter((l) => l.event === "outcome_worker_sweep_integration_switched_off");
    expect(off).toHaveLength(1);
    expect(off[0]!.meta).toMatchObject({ integrations: ["meta"], skippedCount: 1 });
  });

  it("reports it again when it clears and returns, so a new episode is visible", async () => {
    const lines = await sweeps([{ errors: [OFF] }, { errors: [] }, { errors: [OFF] }]);
    expect(lines.filter((l) => l.event === "outcome_worker_sweep_integration_switched_off")).toHaveLength(2);
  });

  it("never hides a genuine error: it stays a warning on every sweep, alongside the expected ones", async () => {
    const lines = await sweeps([{ errors: [OFF, REAL] }, { errors: [OFF, REAL] }]);
    const warns = lines.filter((l) => l.event === "outcome_worker_sweep_errors");
    expect(warns).toHaveLength(2);
    for (const warn of warns) expect(warn.meta).toMatchObject({ errorCount: 1, errors: [REAL] });
  });

  it("keeps 'could not be verified' a warning every sweep — a corrupt switch or a failed read is operational", async () => {
    const lines = await sweeps([{ errors: [UNVERIFIED] }, { errors: [UNVERIFIED] }]);
    const warns = lines.filter((l) => l.event === "outcome_worker_sweep_errors");
    expect(warns).toHaveLength(2);
    expect(lines.some((l) => l.event === "outcome_worker_sweep_integration_switched_off")).toBe(false);
  });

  it("does not read an error that merely mentions the sentence as an expected one", async () => {
    const lines = await sweeps([{ errors: [`${integrationDisabledReason("meta")} then the database failed`] }]);
    expect(lines.filter((l) => l.event === "outcome_worker_sweep_errors")).toHaveLength(1);
  });

  it("still logs the sweep's own summary line every time", async () => {
    const lines = await sweeps([{ errors: [OFF] }, { errors: [OFF] }]);
    expect(lines.filter((l) => l.event === "outcome_worker_sweep_completed")).toHaveLength(2);
  });
});

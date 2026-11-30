// ---------------------------------------------------------------------------
// UEE-4.2C — V2.3 RUNNING recovery for a task waiting on an n8n workflow.
//
// An accepted trigger returns `success: true`, and so does its `tool.execute`
// audit row. Recovery used to read that row and COMPLETE the task about 150
// seconds later — before the workflow had reported anything — after which a
// late signed callback could no longer settle it. These tests run the real
// TaskSchedulerService and TaskService (fake task rows, the in-memory run
// store) and pin: a task waiting on a workflow stays RUNNING until the run's own
// record says it finished; no run means UNRESOLVED as before; every other tool
// is recovered exactly as it was. PostgreSQL proves the same races against the
// real database in n8n-task-recovery-uee42c-pg.integration.test.ts.
// ---------------------------------------------------------------------------

import { describe, expect, it, vi } from "vitest";
import { InMemoryN8nRepository } from "@jarvis/tools";
import { TaskSchedulerService } from "../src/services/tasks/task-scheduler-service.js";
import { TaskService } from "../src/services/tasks/task-service.js";

const NOW = new Date("2026-11-20T12:00:00Z");
const MIN = 60_000;
const STALE_START = new Date(NOW.getTime() - 10 * MIN); // well past 30 s + 120 s

interface Row {
  id: string;
  userId: string;
  status: string;
  createdBy: string;
  toolId: string | null;
  executionId: string | null;
  startedAt: Date | null;
  agentId: null;
  error?: string | null;
}

function task(id: string, over: Partial<Row> = {}): Row {
  return { id, userId: "u1", status: "RUNNING", createdBy: "jarvis", toolId: "n8n.trigger", executionId: `exec-${id}`, startedAt: STALE_START, agentId: null, ...over };
}

function run(repo: InMemoryN8nRepository, id: string, status: string, over: Record<string, unknown> = {}) {
  repo.executions.push({
    id,
    userId: "u1",
    workflowId: "wf-1",
    idempotencyKey: `k-${id}`,
    remoteExecutionId: null,
    status,
    payloadHash: "h".repeat(64),
    callbackEventId: null,
    resultSummary: null,
    errorCode: null,
    traceId: "trace",
    triggeredAt: new Date(NOW.getTime() - 60 * MIN),
    completedAt: null,
    transmittedAt: new Date(NOW.getTime() - 60 * MIN),
    timedOutAt: null,
    toolExecutionId: `exec-${id.replace(/^run-/, "")}`,
    lifecycleVersion: 1,
    ...over,
  } as never);
}

function harness(rows: Row[], opts: { runs?: InMemoryN8nRepository | null; audit?: "success" | "failure" | null } = {}) {
  const moves: Array<{ id: string; from: string; to: string }> = [];
  const repo = {
    findStaleRunning: async (createdBy: string, before: Date, limit = 20, after?: Date) =>
      rows
        .filter((r) => r.createdBy === createdBy && r.status === "RUNNING" && r.startedAt && r.startedAt < before && (!after || r.startedAt > after))
        .sort((a, b) => a.startedAt!.getTime() - b.startedAt!.getTime())
        .slice(0, limit),
    findOwned: async (userId: string, id: string) => rows.find((r) => r.userId === userId && r.id === id) ?? null,
    findByExecutionId: async (userId: string, executionId: string) => rows.find((r) => r.userId === userId && r.executionId === executionId) ?? null,
    transitionOwned: async (userId: string, id: string, from: string, to: string, o: { error?: string | null } = {}) => {
      await Promise.resolve();
      const r = rows.find((x) => x.userId === userId && x.id === id);
      if (!r) return { ok: false, reason: "not_found", current: null };
      if (r.status !== from) return { ok: false, reason: "state_changed", current: r.status };
      r.status = to;
      r.error = o.error ?? null;
      moves.push({ id, from, to });
      return { ok: true, task: r };
    },
  };
  const auditLookup = vi.fn(async () => (opts.audit ? { result: opts.audit } : null));
  const taskService = new TaskService({ tasks: repo as never });
  const scheduler = new TaskSchedulerService({
    tasks: repo as never,
    taskService,
    planner: {} as never,
    execution: {} as never,
    audit: { findExecutionOutcome: auditLookup as never },
    ...(opts.runs === null ? {} : { workflowRuns: opts.runs ?? new InMemoryN8nRepository() }),
    now: () => NOW,
  });
  return { scheduler, taskService, rows, moves, auditLookup };
}

const status = (rows: Row[], id: string) => rows.find((r) => r.id === id)!.status;

describe("a task waiting on an n8n run is not settled from the trigger's audit row", () => {
  it.each(["TRIGGERED", "TIMED_OUT"])("a run that is %s: the task stays RUNNING", async (runStatus) => {
    const runs = new InMemoryN8nRepository();
    run(runs, "run-a", runStatus);
    const h = harness([task("a")], { runs, audit: "success" });

    const out = await h.scheduler.recoverStaleRunning();

    expect(out).toEqual([{ taskId: "a", outcome: "skipped" }]);
    expect(status(h.rows, "a")).toBe("RUNNING");
    expect(h.moves).toEqual([]);
  });

  it("never consults the executor's audit row for it — whatever that row says", async () => {
    for (const audit of ["success", "failure"] as const) {
      const runs = new InMemoryN8nRepository();
      run(runs, "run-a", "TRIGGERED");
      const h = harness([task("a")], { runs, audit });
      await h.scheduler.recoverStaleRunning();
      expect(h.auditLookup).not.toHaveBeenCalled();
      expect(status(h.rows, "a")).toBe("RUNNING");
    }
  });

  it("a TIMED_OUT run never turns into a terminal task by age: many sweeps, still RUNNING", async () => {
    const runs = new InMemoryN8nRepository();
    run(runs, "run-a", "TIMED_OUT");
    const h = harness([task("a", { startedAt: new Date(NOW.getTime() - 30 * 24 * 60 * MIN) })], { runs });
    for (let i = 0; i < 5; i++) await h.scheduler.recoverStaleRunning();
    expect(status(h.rows, "a")).toBe("RUNNING");
    expect(h.moves).toEqual([]);
  });

  it("SUCCEEDED completes the task; FAILED fails it with a fixed reason", async () => {
    const runs = new InMemoryN8nRepository();
    run(runs, "run-ok", "SUCCEEDED");
    run(runs, "run-bad", "FAILED");
    const h = harness([task("ok", { startedAt: new Date(STALE_START.getTime() - 1000) }), task("bad")], { runs });

    const out = await h.scheduler.recoverStaleRunning();

    expect(out).toEqual([
      { taskId: "ok", outcome: "reconciled", newStatus: "COMPLETED" },
      { taskId: "bad", outcome: "reconciled", newStatus: "FAILED" },
    ]);
    expect(status(h.rows, "ok")).toBe("COMPLETED");
    expect(status(h.rows, "bad")).toBe("FAILED");
    expect(h.rows.find((r) => r.id === "bad")!.error).toBe("The workflow reported a failure.");
  });

  it("no matching run keeps the existing behaviour: UNRESOLVED — and still not from the audit row", async () => {
    const h = harness([task("a")], { runs: new InMemoryN8nRepository(), audit: "success" });
    const out = await h.scheduler.recoverStaleRunning();
    expect(out).toEqual([{ taskId: "a", outcome: "unresolved", newStatus: "UNRESOLVED" }]);
    expect(status(h.rows, "a")).toBe("UNRESOLVED");
    expect(h.auditLookup).not.toHaveBeenCalled();
  });

  it("no reader (n8n not configured) is treated as no run: UNRESOLVED, never COMPLETED from the audit row", async () => {
    const h = harness([task("a")], { runs: null, audit: "success" });
    expect(await h.scheduler.recoverStaleRunning()).toEqual([{ taskId: "a", outcome: "unresolved", newStatus: "UNRESOLVED" }]);
    expect(h.auditLookup).not.toHaveBeenCalled();
  });

  it("a task with no execution id cannot find a run: UNRESOLVED", async () => {
    const h = harness([task("a", { executionId: null })], { runs: new InMemoryN8nRepository() });
    expect((await h.scheduler.recoverStaleRunning())[0]).toMatchObject({ outcome: "unresolved" });
  });

  it("a read that fails settles nothing: the task is left as it is", async () => {
    const runs = new InMemoryN8nRepository();
    runs.findRunByToolExecution = async () => {
      throw new Error("database down");
    };
    const h = harness([task("a")], { runs });
    expect(await h.scheduler.recoverStaleRunning()).toEqual([{ taskId: "a", outcome: "skipped" }]);
    expect(status(h.rows, "a")).toBe("RUNNING");
  });

  it("a run status it does not know is not confirmation", async () => {
    const runs = new InMemoryN8nRepository();
    run(runs, "run-a", "WEIRD");
    const h = harness([task("a")], { runs });
    expect(await h.scheduler.recoverStaleRunning()).toEqual([{ taskId: "a", outcome: "skipped" }]);
    expect(status(h.rows, "a")).toBe("RUNNING");
  });

  it("every other tool is recovered exactly as before (audit evidence still settles it)", async () => {
    const h = harness([task("w", { toolId: "whatsapp.send" })], { audit: "success" });
    const out = await h.scheduler.recoverStaleRunning();
    expect(out).toEqual([{ taskId: "w", outcome: "reconciled", newStatus: "COMPLETED" }]);
    expect(h.auditLookup).toHaveBeenCalledTimes(1);

    const none = harness([task("w2", { toolId: "whatsapp.send" })], { audit: null });
    expect(await none.scheduler.recoverStaleRunning()).toEqual([{ taskId: "w2", outcome: "unresolved", newStatus: "UNRESOLVED" }]);
  });

  it("a task inside the window is not touched at all", async () => {
    const runs = new InMemoryN8nRepository();
    run(runs, "run-a", "SUCCEEDED");
    const h = harness([task("a", { startedAt: new Date(NOW.getTime() - 60_000) })], { runs });
    expect(await h.scheduler.recoverStaleRunning()).toEqual([]);
  });
});

describe("a valid late callback still settles a task recovery left RUNNING", () => {
  it("TIMED_OUT, then a signed callback: the task completes, once", async () => {
    const runs = new InMemoryN8nRepository();
    run(runs, "run-a", "TIMED_OUT", { timedOutAt: NOW });
    const h = harness([task("a")], { runs });

    await h.scheduler.recoverStaleRunning();
    expect(status(h.rows, "a")).toBe("RUNNING");

    // The late callback arrives: the run settles, then the hook resolves the task.
    const applied = await runs.applyCallback({ eventId: "ev-late", executionId: "run-a", status: "success", remoteExecutionId: null, summary: null, errorMessage: null, timestamp: NOW });
    expect(applied).toMatchObject({ applied: true, reconciledFrom: "TIMED_OUT" });
    expect(await h.taskService.settleRunByExecution("u1", "exec-a", "COMPLETED")).toMatchObject({ ok: true });
    expect(status(h.rows, "a")).toBe("COMPLETED");

    // Nothing left for recovery to do.
    expect(await h.scheduler.recoverStaleRunning()).toEqual([]);
  });

  it("a duplicate callback does not settle the task twice", async () => {
    const h = harness([task("a")], { runs: new InMemoryN8nRepository() });
    const first = await h.taskService.settleRunByExecution("u1", "exec-a", "COMPLETED");
    const second = await h.taskService.settleRunByExecution("u1", "exec-a", "COMPLETED");
    const third = await h.taskService.settleRunByExecution("u1", "exec-a", "FAILED", "late");
    expect(first).toMatchObject({ ok: true });
    expect(second).toBeNull();
    expect(third).toBeNull();
    expect(h.moves).toEqual([{ id: "a", from: "RUNNING", to: "COMPLETED" }]);
  });

  it("recovery and the callback hook racing for a settled run: exactly one transition", async () => {
    for (let i = 0; i < 25; i++) {
      const runs = new InMemoryN8nRepository();
      run(runs, "run-a", "SUCCEEDED");
      const h = harness([task("a")], { runs });
      await Promise.all([h.scheduler.recoverStaleRunning(), h.taskService.settleRunByExecution("u1", "exec-a", "COMPLETED")]);
      expect(h.moves).toHaveLength(1);
      expect(status(h.rows, "a")).toBe("COMPLETED");
    }
  });

  it("a FAILED verdict racing a SUCCEEDED one cannot produce two outcomes", async () => {
    const runs = new InMemoryN8nRepository();
    run(runs, "run-a", "SUCCEEDED");
    const h = harness([task("a")], { runs });
    await Promise.all([h.taskService.settleRunByExecution("u1", "exec-a", "COMPLETED"), h.taskService.settleRunByExecution("u1", "exec-a", "FAILED", "x")]);
    expect(h.moves).toHaveLength(1);
  });
});

describe("tenant isolation", () => {
  it("another account's run with the same executor id confirms nothing for this account's task", async () => {
    const runs = new InMemoryN8nRepository();
    run(runs, "run-a", "SUCCEEDED", { userId: "u2" }); // u2's run, tool_execution_id exec-a
    const h = harness([task("a")], { runs }); // u1's task with executionId exec-a

    const out = await h.scheduler.recoverStaleRunning();

    // u1 has no run of its own: unresolved, never completed by u2's run.
    expect(out).toEqual([{ taskId: "a", outcome: "unresolved", newStatus: "UNRESOLVED" }]);
    expect(status(h.rows, "a")).toBe("UNRESOLVED");
  });

  it("a callback for one account's run cannot settle another account's task", async () => {
    const h = harness([task("a", { userId: "u2" })], { runs: new InMemoryN8nRepository() });
    // The hook is told the RUN's owner (u1); u2's task with the same executor id is not theirs to move.
    expect(await h.taskService.settleRunByExecution("u1", "exec-a", "COMPLETED")).toBeNull();
    expect(status(h.rows, "a")).toBe("RUNNING");
    expect(h.moves).toEqual([]);
  });
});

describe("recovery is not starved by tasks it leaves RUNNING on purpose", () => {
  it("pages past 20 waiting tasks to reach a stale task behind them", async () => {
    const runs = new InMemoryN8nRepository();
    const rows: Row[] = [];
    for (let i = 0; i < 25; i++) {
      run(runs, `run-w${i}`, "TRIGGERED");
      rows.push(task(`w${i}`, { startedAt: new Date(STALE_START.getTime() + i * 1000) }));
    }
    // Younger than all the waiting ones, so a single page of 20 never reaches it.
    rows.push(task("other", { toolId: "whatsapp.send", startedAt: new Date(STALE_START.getTime() + 60_000) }));
    const h = harness(rows, { runs, audit: "success" });

    const out = await h.scheduler.recoverStaleRunning();

    expect(out.filter((o) => o.outcome === "skipped")).toHaveLength(25);
    expect(out.find((o) => o.taskId === "other")).toMatchObject({ outcome: "reconciled", newStatus: "COMPLETED" });
    expect(status(h.rows, "other")).toBe("COMPLETED");
  });

  it("a bounded number of pages per sweep", async () => {
    const runs = new InMemoryN8nRepository();
    const rows: Row[] = [];
    for (let i = 0; i < 150; i++) {
      run(runs, `run-w${i}`, "TRIGGERED");
      rows.push(task(`w${i}`, { startedAt: new Date(STALE_START.getTime() + i * 1000) }));
    }
    const h = harness(rows, { runs });
    const out = await h.scheduler.recoverStaleRunning();
    expect(out.length).toBeLessThanOrEqual(100);
  });
});

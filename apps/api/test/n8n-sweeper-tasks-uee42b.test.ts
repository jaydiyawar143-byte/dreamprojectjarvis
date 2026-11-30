// ---------------------------------------------------------------------------
// UEE-4.2B — the 30-minute sweep, its scheduler, and what a pending workflow
// does to a task. No n8n, no database: the sweep never calls n8n at all.
// ---------------------------------------------------------------------------

import { describe, expect, it, vi } from "vitest";
import type { ToolExecutionResult } from "@jarvis/core";
import { InMemoryN8nRepository } from "@jarvis/tools";
import { N8nExecutionSweep, startN8nExecutionSweep } from "../src/services/n8n-execution-sweeper.js";
import { TaskExecutionService } from "../src/services/tasks/task-execution-service.js";
import { TaskService } from "../src/services/tasks/task-service.js";

const MIN = 60_000;
const NOW = new Date("2026-11-20T12:00:00Z");

function repoWith(rows: Array<{ id: string; ageMin: number; transmitted?: boolean; over?: Record<string, unknown> }>) {
  const repo = new InMemoryN8nRepository();
  repo.now = () => NOW;
  for (const r of rows) {
    repo.executions.push({
      id: r.id,
      userId: "user-1",
      workflowId: "wf-1",
      idempotencyKey: `k-${r.id}`,
      remoteExecutionId: null,
      status: "TRIGGERED",
      payloadHash: "h".repeat(64),
      callbackEventId: null,
      resultSummary: null,
      errorCode: null,
      traceId: `trace-${r.id}`,
      triggeredAt: new Date(NOW.getTime() - r.ageMin * MIN),
      completedAt: null,
      transmittedAt: r.transmitted === false ? null : new Date(NOW.getTime() - r.ageMin * MIN),
      timedOutAt: null,
      toolExecutionId: null,
      lifecycleVersion: 1,
      ...(r.over ?? {}),
    } as never);
  }
  return repo;
}
const status = (repo: InMemoryN8nRepository, id: string) => repo.executions.find((e) => e.id === id)!.status;

describe("the sweep respects the 30-minute threshold", () => {
  it("times out only transmitted runs older than 30 minutes", async () => {
    const repo = repoWith([
      { id: "young", ageMin: 29 },
      { id: "old", ageMin: 31 },
    ]);
    const result = await new N8nExecutionSweep({ repo, now: () => NOW }).sweep();

    expect(result).toMatchObject({ timedOut: 1, notSent: 0 });
    expect(status(repo, "young")).toBe("TRIGGERED");
    expect(status(repo, "old")).toBe("TIMED_OUT");
  });

  it("a run exactly at the boundary is not yet stale", async () => {
    const repo = repoWith([{ id: "edge", ageMin: 30 }]);
    await new N8nExecutionSweep({ repo, now: () => NOW }).sweep();
    expect(status(repo, "edge")).toBe("TRIGGERED");
  });

  it("a never-transmitted stale run is FAILED (not sent), never TIMED_OUT", async () => {
    const repo = repoWith([{ id: "unsent", ageMin: 90, transmitted: false }]);
    const result = await new N8nExecutionSweep({ repo, now: () => NOW }).sweep();
    expect(result).toMatchObject({ timedOut: 0, notSent: 1 });
    expect(repo.executions[0]).toMatchObject({ status: "FAILED", errorCode: "NOT_SENT", transmittedAt: null });
  });

  it("leaves a run that has a callback, and any settled run, exactly as it is", async () => {
    const repo = repoWith([
      { id: "called-back", ageMin: 90, over: { callbackEventId: "ev", status: "TRIGGERED" } },
      { id: "done", ageMin: 90, over: { status: "SUCCEEDED", completedAt: NOW } },
      { id: "failed", ageMin: 90, over: { status: "FAILED" } },
    ]);
    const result = await new N8nExecutionSweep({ repo, now: () => NOW }).sweep();
    expect(result).toMatchObject({ timedOut: 0, notSent: 0 });
    expect(repo.executions.map((e) => e.status)).toEqual(["TRIGGERED", "SUCCEEDED", "FAILED"]);
  });

  it("a callback that landed first keeps the row: the sweep moves nothing", async () => {
    const repo = repoWith([{ id: "race", ageMin: 60 }]);
    // The callback arrives between the sweep's decision and its write.
    const real = repo.markTimedOut.bind(repo);
    repo.markTimedOut = async (olderThan, limit) => {
      await repo.applyCallback({ eventId: "ev-1", executionId: "race", status: "success", remoteExecutionId: null, summary: null, errorMessage: null, timestamp: NOW });
      return real(olderThan, limit);
    };
    const result = await new N8nExecutionSweep({ repo, now: () => NOW }).sweep();
    expect(result.timedOut).toBe(0);
    expect(status(repo, "race")).toBe("SUCCEEDED");
  });

  it("records one audit row per moved run — ids only — and survives an audit failure", async () => {
    const repo = repoWith([
      { id: "a", ageMin: 60 },
      { id: "b", ageMin: 60, transmitted: false },
    ]);
    const entries: Array<Record<string, any>> = [];
    await new N8nExecutionSweep({ repo, now: () => NOW, auditLogger: { log: async (e: never) => void entries.push(e) } }).sweep();
    expect(entries.map((e) => e.action).sort()).toEqual(["n8n.execution.not_sent", "n8n.execution.timed_out"]);
    for (const e of entries) {
      expect(e.toolId).toBe("n8n.trigger");
      expect(Object.keys(e.metadata).sort()).toEqual(["executionId", "staleAfterMs"]);
    }

    const again = repoWith([{ id: "c", ageMin: 60 }]);
    const result = await new N8nExecutionSweep({ repo: again, now: () => NOW, auditLogger: { log: async () => { throw new Error("audit down"); } } }).sweep();
    expect(result.timedOut).toBe(1);
    expect(status(again, "c")).toBe("TIMED_OUT");
  });
});

describe("the sweep is bounded", () => {
  it("moves at most batchLimit × maxBatches runs per sweep and leaves the rest for the next", async () => {
    const repo = repoWith(Array.from({ length: 5 }, (_, i) => ({ id: `r${i}`, ageMin: 100 - i })));
    const sweep = new N8nExecutionSweep({ repo, now: () => NOW, batchLimit: 2, maxBatches: 2 });

    const first = await sweep.sweep();
    expect(first).toMatchObject({ timedOut: 4, batches: 2 });
    expect(repo.executions.filter((e) => e.status === "TIMED_OUT").map((e) => e.id)).toEqual(["r0", "r1", "r2", "r3"]);

    const second = await sweep.sweep();
    expect(second.timedOut).toBe(1);
    expect(status(repo, "r4")).toBe("TIMED_OUT");
  });

  it("stops early once a batch comes back short", async () => {
    const repo = repoWith([{ id: "only", ageMin: 60 }]);
    const result = await new N8nExecutionSweep({ repo, now: () => NOW, batchLimit: 10, maxBatches: 5 }).sweep();
    expect(result.batches).toBe(1);
  });

  it("the threshold comes from the owner's decision unless a test overrides it", async () => {
    const repo = repoWith([{ id: "x", ageMin: 31 }]);
    await new N8nExecutionSweep({ repo, now: () => NOW, staleAfterMs: 60 * MIN }).sweep();
    expect(status(repo, "x")).toBe("TRIGGERED");
  });
});

// ---------------------------------------------------------------------------

function fakeLifecycle() {
  let state = "RUNNING";
  const listeners = new Set<(s: string) => void>();
  return {
    trackExecution: vi.fn(() => ({ complete: vi.fn() })),
    canAcceptNewWork: vi.fn(() => state === "RUNNING"),
    onStateChange: vi.fn((cb: (s: string) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    }),
    drain() {
      state = "DRAINING";
      for (const l of listeners) l(state);
    },
  };
}

describe("the scheduler", () => {
  it("never overlaps: a tick during a sweep joins it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const sweep = vi.fn(async () => {
      await gate;
      return { timedOut: 0, notSent: 0, batches: 1 };
    });
    const lifecycle = fakeLifecycle();
    const scheduler = startN8nExecutionSweep({ sweep: { sweep }, lifecycle: lifecycle as never, intervalMs: 60_000, log: () => undefined });

    const a = scheduler.sweep();
    const b = scheduler.sweep();
    expect(sweep).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([a, b]);
    await scheduler.sweep();
    expect(sweep).toHaveBeenCalledTimes(2);
    await scheduler.stop();
  });

  it("stop waits for a sweep in flight and refuses new ones", async () => {
    let finished = false;
    const sweep = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 30));
      finished = true;
      return { timedOut: 0, notSent: 0, batches: 1 };
    });
    const scheduler = startN8nExecutionSweep({ sweep: { sweep }, lifecycle: fakeLifecycle() as never, intervalMs: 60_000, log: () => undefined });
    await scheduler.stop();
    expect(finished).toBe(true);
    await scheduler.sweep();
    expect(sweep).toHaveBeenCalledTimes(1);
  });

  it("stops its timer and starts nothing once draining begins", async () => {
    const sweep = vi.fn(async () => ({ timedOut: 0, notSent: 0, batches: 1 }));
    const lifecycle = fakeLifecycle();
    const scheduler = startN8nExecutionSweep({ sweep: { sweep }, lifecycle: lifecycle as never, intervalMs: 60_000, log: () => undefined });
    await scheduler.sweep();
    lifecycle.drain();
    const before = sweep.mock.calls.length;
    await scheduler.sweep();
    expect(sweep.mock.calls.length).toBe(before);
    await scheduler.stop();
  });

  it("is off when the interval is 0, and says so", async () => {
    const log = vi.fn();
    const sweep = vi.fn();
    const scheduler = startN8nExecutionSweep({ sweep: { sweep }, lifecycle: fakeLifecycle() as never, intervalMs: 0, log });
    await scheduler.sweep();
    expect(sweep).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("info", "n8n_execution_sweep_disabled", expect.any(Object));
  });

  it("a failing sweep is logged by class name only and never throws", async () => {
    const log = vi.fn();
    const sweep = vi.fn(async () => {
      throw new Error("connection string postgres://u:SECRET@host");
    });
    const scheduler = startN8nExecutionSweep({ sweep: { sweep }, lifecycle: fakeLifecycle() as never, intervalMs: 60_000, log });
    await expect(scheduler.sweep()).resolves.toBeUndefined();
    expect(JSON.stringify(log.mock.calls)).not.toContain("SECRET");
    await scheduler.stop();
  });

  it("logs counts only", async () => {
    const log = vi.fn();
    const repo = repoWith([{ id: "a", ageMin: 60 }]);
    const scheduler = startN8nExecutionSweep({ sweep: new N8nExecutionSweep({ repo, now: () => NOW }), lifecycle: fakeLifecycle() as never, intervalMs: 60_000, log });
    await scheduler.sweep();
    const line = log.mock.calls.find((c) => c[1] === "n8n_execution_sweep_completed");
    expect(line).toBeTruthy();
    expect(Object.keys(line![2]).sort()).toEqual(["batches", "durationMs", "notSent", "timedOut"]);
    await scheduler.stop();
  });
});

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

type Moves = string[];

function taskHarness(executed: ToolExecutionResult, repo?: InMemoryN8nRepository) {
  const moves: Moves = [];
  const running = { id: "task-1", userId: "user-1", status: "RUNNING", title: "t", error: null, executionId: "tool-exec-1" };
  const tasks = {
    getTask: async () => ({ ok: true, task: { ...running, status: "PENDING" } }),
    startTask: async () => {
      moves.push("start");
      return { ok: true, task: running };
    },
    completeTask: async () => {
      moves.push("complete");
      return { ok: true, task: { ...running, status: "COMPLETED" } };
    },
    failTask: async (_u: string, _t: string, error?: string) => {
      moves.push(`fail:${error ?? ""}`);
      return { ok: true, task: { ...running, status: "FAILED", error } };
    },
  };
  const service = new TaskExecutionService({
    tasks: tasks as never,
    executor: { execute: async () => executed } as never,
    allowedToolIds: new Set(["n8n.trigger", "whatsapp.send"]),
    ...(repo ? { workflowRuns: repo } : {}),
  });
  return { service, moves };
}

const exec = (over: Partial<ToolExecutionResult>): ToolExecutionResult =>
  ({ executionId: "tool-exec-1", toolId: "n8n.trigger", status: "completed", startedAt: new Date(), ...over }) as ToolExecutionResult;
const accepted = (runId = "r1") => exec({ result: { success: true, data: { status: "TRIGGERED" }, metadata: { workflowRunId: runId } } });
const request = (toolId = "n8n.trigger") => ({ toolId, params: {}, role: "owner" as const });

describe("a pending n8n trigger cannot complete a task", () => {
  it("an accepted trigger leaves the task RUNNING — neither completed nor failed", async () => {
    const repo = repoWith([{ id: "r1", ageMin: 1 }]);
    const { service, moves } = taskHarness(accepted(), repo);
    const outcome = await service.executeTask("user-1", "task-1", request());

    expect(outcome).toMatchObject({ ok: true, awaiting: true });
    expect(moves).toEqual(["start"]);
    if (outcome.ok) expect(outcome.task.status).toBe("RUNNING");
  });

  it("the same with no reader at all (n8n state unavailable): still not completed", async () => {
    const { service, moves } = taskHarness(accepted());
    const outcome = await service.executeTask("user-1", "task-1", request());
    expect(outcome).toMatchObject({ ok: true, awaiting: true });
    expect(moves).toEqual(["start"]);
  });

  it("an outcome nobody can state (ambiguous failure, timed-out run) stays RUNNING, not FAILED", async () => {
    const unknown = exec({ status: "failed", error: "may have started", result: { success: false, error: "may have started", metadata: { outcome: "unknown", workflowRunId: "r1" } } });
    const { service, moves } = taskHarness(unknown, repoWith([{ id: "r1", ageMin: 1 }]));
    expect(await service.executeTask("user-1", "task-1", request())).toMatchObject({ ok: true, awaiting: true });
    expect(moves).toEqual(["start"]);

    const timedOut = repoWith([{ id: "r1", ageMin: 60 }]);
    await new N8nExecutionSweep({ repo: timedOut, now: () => NOW }).sweep();
    const harness = taskHarness(accepted(), timedOut);
    expect(await harness.service.executeTask("user-1", "task-1", request())).toMatchObject({ awaiting: true });
    expect(harness.moves).toEqual(["start"]);
  });

  it("completes only when the run's own record says SUCCEEDED", async () => {
    const repo = repoWith([{ id: "r1", ageMin: 1, over: { status: "SUCCEEDED" } }]);
    const { service, moves } = taskHarness(accepted(), repo);
    const outcome = await service.executeTask("user-1", "task-1", request());
    expect(moves).toEqual(["start", "complete"]);
    expect(outcome).toMatchObject({ ok: true });
    expect((outcome as { awaiting?: boolean }).awaiting).toBeUndefined();
  });

  it("fails the task when the run's record says FAILED", async () => {
    const repo = repoWith([{ id: "r1", ageMin: 1, over: { status: "FAILED" } }]);
    const { service, moves } = taskHarness(accepted(), repo);
    await service.executeTask("user-1", "task-1", request());
    expect(moves[0]).toBe("start");
    expect(moves[1]).toMatch(/^fail:/);
  });

  it("another account's run id confirms nothing", async () => {
    const repo = repoWith([{ id: "r1", ageMin: 1, over: { status: "SUCCEEDED", userId: "user-2" } }]);
    const { service, moves } = taskHarness(accepted(), repo);
    expect(await service.executeTask("user-1", "task-1", request())).toMatchObject({ awaiting: true });
    expect(moves).toEqual(["start"]);
  });

  it("every other tool is settled exactly as before", async () => {
    const ok = taskHarness(exec({ toolId: "whatsapp.send", result: { success: true, data: {} } }));
    await ok.service.executeTask("user-1", "task-1", request("whatsapp.send"));
    expect(ok.moves).toEqual(["start", "complete"]);

    const approval = taskHarness(exec({ toolId: "n8n.trigger", status: "approval_pending" }));
    await approval.service.executeTask("user-1", "task-1", request());
    expect(approval.moves[1]).toMatch(/^fail:This action needs your approval/);
  });
});

function taskServiceOver(rows: Array<Record<string, any>>) {
  const moved: Array<{ id: string; to: string }> = [];
  const repo = {
    findByExecutionId: async (userId: string, executionId: string) => rows.find((r) => r.userId === userId && r.executionId === executionId) ?? null,
    findOwned: async (userId: string, id: string) => rows.find((r) => r.userId === userId && r.id === id) ?? null,
    transitionOwned: async (userId: string, id: string, from: string, to: string) => {
      const row = rows.find((r) => r.userId === userId && r.id === id);
      if (!row || row.status !== from) return { ok: false, reason: "state_changed", current: row?.status ?? null };
      row.status = to;
      moved.push({ id, to });
      return { ok: true, task: row };
    },
  };
  return { service: new TaskService({ tasks: repo as never }), moved, rows };
}

describe("a confirmed callback resolves the pending task", () => {
  const running = () => ({ id: "t1", userId: "user-1", status: "RUNNING", executionId: "tool-exec-1", agentId: null });

  it("SUCCEEDED completes it; FAILED fails it", async () => {
    const a = taskServiceOver([running()]);
    expect(await a.service.settleRunByExecution("user-1", "tool-exec-1", "COMPLETED")).toMatchObject({ ok: true });
    expect(a.moved).toEqual([{ id: "t1", to: "COMPLETED" }]);

    const b = taskServiceOver([running()]);
    await b.service.settleRunByExecution("user-1", "tool-exec-1", "FAILED", "The workflow reported a failure.");
    expect(b.moved).toEqual([{ id: "t1", to: "FAILED" }]);
  });

  it("a task that is not RUNNING is left alone, and so is one that belongs to someone else", async () => {
    const done = taskServiceOver([{ ...running(), status: "COMPLETED" }]);
    expect(await done.service.settleRunByExecution("user-1", "tool-exec-1", "FAILED")).toBeNull();
    expect(done.moved).toEqual([]);

    const other = taskServiceOver([{ ...running(), userId: "user-2" }]);
    expect(await other.service.settleRunByExecution("user-1", "tool-exec-1", "COMPLETED")).toBeNull();
    expect(other.moved).toEqual([]);
  });

  it("an unknown execution id moves nothing, and a repository without the lookup is a no-op", async () => {
    const t = taskServiceOver([running()]);
    expect(await t.service.settleRunByExecution("user-1", "nope", "COMPLETED")).toBeNull();
    const bare = new TaskService({ tasks: {} as never });
    expect(await bare.settleRunByExecution("user-1", "x", "COMPLETED")).toBeNull();
  });

  it("a second settlement cannot move a task that already moved", async () => {
    const t = taskServiceOver([running()]);
    await t.service.settleRunByExecution("user-1", "tool-exec-1", "COMPLETED");
    expect(await t.service.settleRunByExecution("user-1", "tool-exec-1", "FAILED")).toBeNull();
    expect(t.moved).toHaveLength(1);
  });
});

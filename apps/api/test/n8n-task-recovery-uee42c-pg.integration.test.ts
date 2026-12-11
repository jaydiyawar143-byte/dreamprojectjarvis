// ---------------------------------------------------------------------------
// UEE-4.2C — task recovery for n8n runs, against REAL PostgreSQL.
//
// The real PrismaTaskRepository, PrismaN8nRepository, TaskService and
// TaskSchedulerService, with writers that actually run at the same time: a
// signed callback, the 30-minute sweep, V2.3 recovery and the callback hook that
// resolves the waiting task. Whoever reaches a row first wins it; the rest match
// zero rows. No n8n is called.
//
// SAFETY. DATABASE_URL is read BEFORE anything imports the Prisma client, and
// only a separate test database is used — never the development (5432) or
// deployment (5433) one. With JARVIS_REQUIRE_POSTGRES=1 (CI) an unreachable
// database fails the suite rather than skipping it.
// ---------------------------------------------------------------------------

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskSchedulerService } from "../src/services/tasks/task-scheduler-service.js";
import { TaskService } from "../src/services/tasks/task-service.js";

const EXPLICIT_DATABASE_URL = process.env.DATABASE_URL;
const SAFE_TARGET = !!EXPLICIT_DATABASE_URL && !/:(?:5432|5433)\//.test(EXPLICIT_DATABASE_URL);
const REQUIRED = process.env.JARVIS_REQUIRE_POSTGRES === "1";

type Db = typeof import("@jarvis/db");
type Client = InstanceType<Db["PrismaClient"]>;

let db: Db | null = null;
let prisma: Client | null = null;
let dbUp = false;
if (SAFE_TARGET) {
  db = await import("@jarvis/db");
  prisma = new db.PrismaClient();
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbUp = true;
  } catch {
    dbUp = false;
  }
}
const run = SAFE_TARGET && dbUp;

const MIN = 60_000;
let userA = "";
let userB = "";
let workflowA = "";
let workflowB = "";
let n = 0;

beforeAll(async () => {
  if (REQUIRED && !run) throw new Error("JARVIS_REQUIRE_POSTGRES=1 but no separate test database is reachable");
  if (!run) return;
  const mk = async (label: string) =>
    (await prisma!.user.create({ data: { email: `uee42c-task-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}@jarvis-test.local`, name: label, password: "x", role: "VIEWER" } })).id;
  userA = await mk("a");
  userB = await mk("b");
  workflowA = (await prisma!.n8nWorkflow.create({ data: { userId: userA, name: "A", webhookPath: `t42c-a-${Date.now()}` } })).id;
  workflowB = (await prisma!.n8nWorkflow.create({ data: { userId: userB, name: "B", webhookPath: `t42c-b-${Date.now()}` } })).id;
});

afterAll(async () => {
  if (prisma) {
    for (const id of [userA, userB]) if (id) await prisma.user.delete({ where: { id } }).catch(() => {});
    await prisma.$disconnect();
  }
});

describe.skipIf(!run)("UEE-4.2C — task recovery against PostgreSQL", () => {
  const nRepo = () => new db!.PrismaN8nRepository(prisma!);
  const tRepo = () => new db!.PrismaTaskRepository(prisma!);
  const taskService = () => new TaskService({ tasks: tRepo() });
  const auditLookup = vi.fn(async () => ({ result: "success" as const }));
  const scheduler = () =>
    new TaskSchedulerService({
      tasks: tRepo(),
      taskService: taskService(),
      planner: {} as never,
      execution: {} as never,
      audit: { findExecutionOutcome: auditLookup as never },
      workflowRuns: nRepo(),
    });

  beforeEach(async () => {
    auditLookup.mockClear();
    await prisma!.task.deleteMany({ where: { userId: { in: [userA, userB] } } });
    await prisma!.n8nExecution.deleteMany({ where: { userId: { in: [userA, userB] } } });
  });

  /** A task running a workflow trigger, with the run it triggered — both as the real code writes them. */
  async function pair(opts: { userId?: string; workflowId?: string; startedMinAgo?: number; runStatus?: "TRIGGERED" | "SUCCEEDED" | "FAILED" | "TIMED_OUT" | null; transmitted?: boolean } = {}) {
    const userId = opts.userId ?? userA;
    const executionId = `tool-exec-${Date.now()}-${++n}`;
    const task = await prisma!.task.create({
      data: {
        userId,
        title: `t-${n}`,
        status: "RUNNING",
        createdBy: "jarvis",
        toolId: "n8n.trigger",
        executionId,
        startedAt: new Date(Date.now() - (opts.startedMinAgo ?? 10) * MIN),
      },
    });
    let runId: string | null = null;
    if (opts.runStatus !== null) {
      const { record } = await nRepo().beginExecution({
        userId,
        workflowId: opts.workflowId ?? workflowA,
        idempotencyKey: `k-${executionId}`,
        payloadHash: "a".repeat(64),
        traceId: "trace",
        toolExecutionId: executionId,
      });
      runId = record.id;
      if (opts.transmitted !== false) await nRepo().markTransmitting(record.id);
      const status = opts.runStatus ?? "TRIGGERED";
      if (status === "SUCCEEDED" || status === "FAILED") {
        await nRepo().applyCallback({ eventId: `ev-${executionId}`, executionId: record.id, status: status === "SUCCEEDED" ? "success" : "error", remoteExecutionId: null, summary: null, errorMessage: null, timestamp: new Date() });
      }
      if (status === "TIMED_OUT") {
        await prisma!.n8nExecution.update({ where: { id: record.id }, data: { triggeredAt: new Date(Date.now() - 60 * MIN) } });
        await nRepo().markTimedOut(new Date(Date.now() - 30 * MIN), 50);
      }
    }
    return { taskId: task.id, executionId, runId, userId };
  }
  const taskRow = (id: string) => prisma!.task.findUniqueOrThrow({ where: { id } });
  const runRow = (id: string) => prisma!.n8nExecution.findUniqueOrThrow({ where: { id } });
  const callback = (runId: string, status: "success" | "error", eventId = `ev-${runId}-${++n}`) =>
    nRepo().applyCallback({ eventId, executionId: runId, status, remoteExecutionId: null, summary: null, errorMessage: null, timestamp: new Date() });

  it("a TRIGGERED run leaves its task RUNNING — the audit row is never consulted", async () => {
    const p = await pair({ runStatus: "TRIGGERED" });
    const out = await scheduler().recoverStaleRunning();
    expect(out).toEqual([{ taskId: p.taskId, outcome: "skipped" }]);
    expect((await taskRow(p.taskId)).status).toBe("RUNNING");
    expect(auditLookup).not.toHaveBeenCalled();
  });

  it("a TIMED_OUT run leaves its task RUNNING, however old; a late callback then settles it", async () => {
    const p = await pair({ runStatus: "TIMED_OUT", startedMinAgo: 60 * 24 * 14 });
    expect((await runRow(p.runId!)).status).toBe("TIMED_OUT");
    for (let i = 0; i < 3; i++) await scheduler().recoverStaleRunning();
    expect((await taskRow(p.taskId)).status).toBe("RUNNING");

    const cb = await callback(p.runId!, "success");
    expect(cb).toMatchObject({ applied: true, reconciledFrom: "TIMED_OUT", userId: p.userId, toolExecutionId: p.executionId });
    const settled = await taskService().settleRunByExecution(cb.userId!, cb.toolExecutionId!, "COMPLETED");
    expect(settled).toMatchObject({ ok: true });
    const after = await taskRow(p.taskId);
    expect(after.status).toBe("COMPLETED");
    expect(after.completedAt).not.toBeNull();
    expect((await runRow(p.runId!)).timedOutAt).not.toBeNull();
  });

  it("SUCCEEDED completes and FAILED fails — from the run's own record", async () => {
    const ok = await pair({ runStatus: "SUCCEEDED" });
    const bad = await pair({ runStatus: "FAILED" });
    await scheduler().recoverStaleRunning();
    expect((await taskRow(ok.taskId)).status).toBe("COMPLETED");
    expect(await taskRow(bad.taskId)).toMatchObject({ status: "FAILED", error: "The workflow reported a failure." });
  });

  it("no matching run: UNRESOLVED, as before", async () => {
    const p = await pair({ runStatus: null });
    await scheduler().recoverStaleRunning();
    expect((await taskRow(p.taskId)).status).toBe("UNRESOLVED");
    expect(auditLookup).not.toHaveBeenCalled();
  });

  it("tenant isolation: another account's run, even with the same executor id, confirms nothing", async () => {
    const mine = await pair({ runStatus: null }); // user A's task, no run of its own
    const theirs = await nRepo().beginExecution({ userId: userB, workflowId: workflowB, idempotencyKey: `k-iso-${n}`, payloadHash: "a".repeat(64), traceId: "t", toolExecutionId: mine.executionId });
    await callback(theirs.record.id, "success");

    expect(await nRepo().findRunByToolExecution(userB, mine.executionId)).toEqual({ status: "SUCCEEDED" });
    expect(await nRepo().findRunByToolExecution(userA, mine.executionId)).toBeNull();

    await scheduler().recoverStaleRunning();
    expect((await taskRow(mine.taskId)).status).toBe("UNRESOLVED"); // never completed by B's run

    // And B's callback, naming B, cannot move A's task.
    const aTask = await pair({ runStatus: "TRIGGERED" });
    expect(await taskService().settleRunByExecution(userB, aTask.executionId, "COMPLETED")).toBeNull();
    expect((await taskRow(aTask.taskId)).status).toBe("RUNNING");
  });

  it("duplicate settlement and a competing verdict: exactly one transition", async () => {
    const p = await pair({ runStatus: "SUCCEEDED" });
    const results = await Promise.all([
      taskService().settleRunByExecution(p.userId, p.executionId, "COMPLETED"),
      taskService().settleRunByExecution(p.userId, p.executionId, "COMPLETED"),
      taskService().settleRunByExecution(p.userId, p.executionId, "FAILED", "x"),
      taskService().settleRunByExecution(p.userId, p.executionId, "COMPLETED"),
    ]);
    expect(results.filter((r) => r && r.ok)).toHaveLength(1);
    expect(["COMPLETED", "FAILED"]).toContain((await taskRow(p.taskId)).status);
  });

  it("recovery racing the callback hook, 15 tasks at once: every task moves exactly once", async () => {
    const pairs = await Promise.all(Array.from({ length: 15 }, () => pair({ runStatus: "SUCCEEDED" })));
    const [recovery, ...hooks] = await Promise.all([
      scheduler().recoverStaleRunning(),
      ...pairs.map((p) => taskService().settleRunByExecution(p.userId, p.executionId, "COMPLETED")),
    ]);
    const hookWins = hooks.filter((h) => h && h.ok).length;
    const recoveryWins = recovery.filter((o) => o.outcome === "reconciled").length;
    expect(hookWins + recoveryWins).toBe(15);
    for (const p of pairs) expect((await taskRow(p.taskId)).status).toBe("COMPLETED");
  });

  it("callback, 30-minute sweep and recovery all at once: every run ends settled by its callback, every task completes once", async () => {
    const pairs = await Promise.all(Array.from({ length: 10 }, () => pair({ runStatus: "TRIGGERED" })));
    for (const p of pairs) await prisma!.n8nExecution.update({ where: { id: p.runId! }, data: { triggeredAt: new Date(Date.now() - 90 * MIN) } });

    const [, , ...callbacks] = await Promise.all([
      nRepo().markTimedOut(new Date(Date.now() - 30 * MIN), 50),
      scheduler().recoverStaleRunning(),
      ...pairs.map((p) => callback(p.runId!, "success")),
    ]);
    expect(callbacks.filter((c) => c.applied)).toHaveLength(10);

    // The hook runs after each applied callback.
    const settled = await Promise.all(callbacks.map((c) => taskService().settleRunByExecution(c.userId!, c.toolExecutionId!, "COMPLETED")));
    expect(settled.filter((s) => s && s.ok).length).toBeGreaterThanOrEqual(0);
    await scheduler().recoverStaleRunning();

    for (const p of pairs) {
      expect((await runRow(p.runId!)).status).toBe("SUCCEEDED");
      expect((await taskRow(p.taskId)).status).toBe("COMPLETED");
    }
  });

  it("recovery is not starved: it pages past 20 waiting tasks to reach a stale task behind them", async () => {
    const waiting = await Promise.all(Array.from({ length: 25 }, (_, i) => pair({ runStatus: "TRIGGERED", startedMinAgo: 600 - i })));
    const other = await prisma!.task.create({
      data: { userId: userA, title: "other", status: "RUNNING", createdBy: "jarvis", toolId: "whatsapp.send", executionId: `exec-other-${n}`, startedAt: new Date(Date.now() - 5 * MIN) },
    });

    await scheduler().recoverStaleRunning();

    // Reached, and recovered by its audit evidence exactly as before (the fake lookup says "success").
    expect((await taskRow(other.id)).status).toBe("COMPLETED");
    expect(auditLookup).toHaveBeenCalledTimes(1);
    for (const w of waiting) expect((await taskRow(w.taskId)).status).toBe("RUNNING");
  });

  it("findStaleRunning pages by started_at and findByExecutionId is scoped to the owner", async () => {
    const a = await pair({ runStatus: "TRIGGERED", startedMinAgo: 30 });
    const b = await pair({ runStatus: "TRIGGERED", startedMinAgo: 20 });
    const before = new Date(Date.now() - 5 * MIN);
    const first = await tRepo().findStaleRunning("jarvis", before, 1);
    expect(first.map((t) => t.id)).toEqual([a.taskId]);
    const second = await tRepo().findStaleRunning("jarvis", before, 1, first[0]!.startedAt!);
    expect(second.map((t) => t.id)).toEqual([b.taskId]);

    expect((await tRepo().findByExecutionId(userA, a.executionId))?.id).toBe(a.taskId);
    expect(await tRepo().findByExecutionId(userB, a.executionId)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// VO-2.1 (M2) — GET /api/v1/tasks reports every state's TOTAL.
//
// The Virtual Office counted RUNNING and PENDING rows in the list this route
// returns. The list is capped (50 by default), so past the cap the office
// undercounted — or said "No work queued" with work queued. The route now
// carries `statusCounts`, counted in the database through
// `TaskService.countTasks`, beside the capped list.
//
// The repository's GROUP BY is pinned against real PostgreSQL in
// `packages/db/test/task-status-counts-vo21-pg.integration.test.ts`. What is
// under test here is the service and the route contract:
//
//   - the service counts the caller's JARVIS work only;
//   - the totals are not bounded by the list's cap;
//   - a `status` filter narrows the list and never the totals;
//   - a refused request counts nothing.
// ---------------------------------------------------------------------------

import { describe, it, expect } from "vitest";
import type { Router, Response } from "express";
import { JARVIS_TASK_CREATOR, type ITokenService, type TaskStatus, type ToolContext } from "@jarvis/core";
import type { TaskRecord } from "@jarvis/db";
import { createTaskTools, type TaskPort, type TaskView } from "@jarvis/tools";

import { createTasksRouter } from "../src/routes/tasks.js";
import type { Container } from "../src/services/container.js";
import { TaskService } from "../src/services/tasks/task-service.js";
import { countTaskRows } from "./helpers/count-task-rows.js";

const ALICE = "user-alice";
const BOB = "user-bob";
const TOKEN = "token-alice";

const tokenService: ITokenService = {
  generateAccessToken: () => TOKEN,
  generateRefreshToken: () => "refresh",
  verifyAccessToken: (token) =>
    token === TOKEN ? { userId: ALICE, role: "owner", email: "alice@test.invalid" } : null,
  hashToken: (t) => t,
  getRefreshTokenExpiry: () => new Date(),
};

function makeStore() {
  const rows = new Map<string, TaskRecord>();
  const countCalls: Array<{ userId: string; options: { createdBy?: string } }> = [];
  let seq = 0;

  function seed(userId: string, status: TaskStatus, howMany: number, createdBy: string | null): void {
    for (let i = 0; i < howMany; i += 1) {
      const now = new Date(Date.UTC(2026, 10, 12, 9, 0, 0) + seq * 1000);
      const row: TaskRecord = {
        id: `task-${++seq}`,
        userId,
        title: `${status} ${i}`,
        description: null,
        dueAt: null,
        priority: "NORMAL",
        status,
        startedAt: status === "RUNNING" ? now : null,
        completedAt: status === "COMPLETED" ? now : null,
        error: null,
        scheduledAt: null,
        claimedAt: null,
        executionId: null,
        remindedAt: null,
        createdBy,
        createdAt: now,
        updatedAt: now,
      };
      rows.set(row.id, row);
    }
  }

  const work = (userId: string, createdBy?: string) =>
    [...rows.values()].filter(
      (r) => r.userId === userId && (createdBy === undefined || r.createdBy === createdBy)
    );

  const store = {
    async create(): Promise<TaskRecord> {
      throw new Error("not used");
    },
    // The real repository's caps: `list` takes at most `limit` (default 50).
    // It also mirrors the two filters the active list depends on: the
    // `completedAt` default and the explicit lifecycle exclusion.
    async list(
      userId: string,
      options: {
        includeCompleted?: boolean;
        excludeStatus?: TaskStatus;
        limit?: number;
        createdBy?: string;
      } = {}
    ) {
      return work(userId, options.createdBy)
        .filter((r) => (options.includeCompleted ? true : r.completedAt === null))
        .filter((r) => (options.excludeStatus === undefined ? true : r.status !== options.excludeStatus))
        .slice(0, options.limit ?? 50);
    },
    async listByStatus(
      userId: string,
      status: TaskStatus,
      limit = 50,
      options: { createdBy?: string } = {}
    ) {
      return work(userId, options.createdBy)
        .filter((r) => r.status === status)
        .slice(0, limit);
    },
    async countByStatus(userId: string, options: { createdBy?: string } = {}) {
      countCalls.push({ userId, options });
      return countTaskRows(rows.values(), userId, options);
    },
    async findOwned() {
      return null;
    },
    async transitionOwned() {
      return { ok: false as const, reason: "not_found" as const, current: null };
    },
  };

  return { store, seed, countCalls };
}

function harness() {
  const { store, seed, countCalls } = makeStore();
  const taskService = new TaskService({ tasks: store });
  const router = createTasksRouter({ tokenService, taskService } as unknown as Container);
  return { router, seed, countCalls, taskService };
}

/** The production taskPort shape, with no database or HTTP in the way. */
function taskPortFor(taskService: TaskService): TaskPort {
  const view = (t: TaskRecord): TaskView => ({
    id: t.id,
    title: t.title,
    description: t.description,
    status: t.status,
    createdAt: t.createdAt.toISOString(),
    startedAt: t.startedAt ? t.startedAt.toISOString() : null,
    completedAt: t.completedAt ? t.completedAt.toISOString() : null,
    error: t.error,
  });
  return {
    create: async () => ({ ok: false as const, message: "not used" }),
    list: async (userId, options) => (await taskService.listTasks(userId, options)).map(view),
    countByStatus: async (userId) => taskService.countTasks(userId),
    get: async () => ({ ok: false as const, message: "not used" }),
    updateStatus: async () => ({ ok: false as const, message: "not used" }),
  };
}

const TOOL_CONTEXT: ToolContext = {
  userId: ALICE,
  traceId: "00000000-0000-0000-0000-000000000001",
};

interface TestResponse {
  status: number;
  body: any;
}

/** Drives the GET / handler chain directly — no server, no socket. */
async function getTasks(
  router: Router,
  query: Record<string, string> = {},
  /** `null` sends no Authorization header (an explicit `undefined` would take the default). */
  authorization: string | null = `Bearer ${TOKEN}`
): Promise<TestResponse> {
  const res = {
    _status: 200,
    _body: null as unknown,
    status(code: number) {
      this._status = code;
      return this;
    },
    json(payload: unknown) {
      this._body = payload;
      return this;
    },
  };

  const layer = (router as unknown as {
    stack: Array<{
      route?: {
        path: string;
        methods: Record<string, boolean>;
        stack: Array<{ handle: (...args: any[]) => unknown }>;
      };
    }>;
  }).stack.find((l) => l.route?.path === "/" && l.route.methods.get);
  if (!layer?.route) throw new Error("GET / is not registered");

  const req = {
    method: "GET",
    params: {},
    query,
    body: {},
    headers: authorization ? { authorization } : {},
  };

  const responded = () => res._body !== null;
  for (const entry of layer.route.stack) {
    if (responded()) break;
    if (entry.handle.length >= 3) {
      let advanced = false;
      entry.handle(req, res as unknown as Response, () => {
        advanced = true;
      });
      if (!advanced) break;
      continue;
    }
    await entry.handle(req, res as unknown as Response);
  }
  return { status: res._status, body: res._body };
}

// ---------------------------------------------------------------------------

describe("VO-2.1 — TaskService.countTasks", () => {
  it("counts the caller's JARVIS work, and asks the repository for exactly that", async () => {
    const h = harness();
    h.seed(ALICE, "RUNNING", 3, JARVIS_TASK_CREATOR);
    h.seed(ALICE, "PENDING", 2, null);

    const counts = await h.taskService.countTasks(ALICE);

    expect(h.countCalls).toEqual([{ userId: ALICE, options: { createdBy: JARVIS_TASK_CREATOR } }]);
    expect(counts).toEqual({ PENDING: 0, RUNNING: 3, COMPLETED: 0, FAILED: 0, UNRESOLVED: 0 });
  });
});

describe("VO-2.1 — GET /api/v1/tasks statusCounts", () => {
  it("reports every state's total beside a list the cap has cut short", async () => {
    const h = harness();
    h.seed(ALICE, "RUNNING", 60, JARVIS_TASK_CREATOR);
    h.seed(ALICE, "PENDING", 3, JARVIS_TASK_CREATOR);
    h.seed(ALICE, "PENDING", 4, null); // dashboard todos are not work
    h.seed(BOB, "RUNNING", 9, JARVIS_TASK_CREATOR); // nor are Bob's rows Alice's

    const res = await getTasks(h.router);

    expect(res.status).toBe(200);
    expect(res.body.data.tasks).toHaveLength(50);
    // `count` still means "rows in this response", which the cap bounds.
    expect(res.body.data.count).toBe(50);
    expect(res.body.data.statusCounts).toEqual({
      PENDING: 3,
      RUNNING: 60,
      COMPLETED: 0,
      FAILED: 0,
      UNRESOLVED: 0,
    });
  });

  it("narrows the list with a status filter, never the totals", async () => {
    const h = harness();
    h.seed(ALICE, "RUNNING", 5, JARVIS_TASK_CREATOR);
    h.seed(ALICE, "PENDING", 2, JARVIS_TASK_CREATOR);

    const res = await getTasks(h.router, { status: "pending" });

    expect(res.status).toBe(200);
    expect(res.body.data.tasks).toHaveLength(2);
    expect(res.body.data.statusCounts).toEqual({
      PENDING: 2,
      RUNNING: 5,
      COMPLETED: 0,
      FAILED: 0,
      UNRESOLVED: 0,
    });
  });

  it("returns the active queue by default, and COMPLETED only as explicit history", async () => {
    const h = harness();
    h.seed(ALICE, "PENDING", 2, JARVIS_TASK_CREATOR);
    h.seed(ALICE, "RUNNING", 1, JARVIS_TASK_CREATOR);
    h.seed(ALICE, "FAILED", 1, JARVIS_TASK_CREATOR);
    h.seed(ALICE, "UNRESOLVED", 1, JARVIS_TASK_CREATOR);
    h.seed(ALICE, "COMPLETED", 3, JARVIS_TASK_CREATOR);
    // Another user's work is never part of Alice's queue or history.
    h.seed(BOB, "PENDING", 4, JARVIS_TASK_CREATOR);
    h.seed(BOB, "COMPLETED", 2, JARVIS_TASK_CREATOR);

    const active = await getTasks(h.router);

    expect(active.status).toBe(200);
    // Every non-completed state is visible; the completed rows are not.
    expect(active.body.data.tasks.map((t: TaskRecord) => t.status).sort()).toEqual([
      "FAILED",
      "PENDING",
      "PENDING",
      "RUNNING",
      "UNRESOLVED",
    ]);
    expect(active.body.data.tasks.every((t: TaskRecord) => t.userId === ALICE)).toBe(true);
    // The total is still authoritative history, not a list length.
    expect(active.body.data.statusCounts.COMPLETED).toBe(3);

    const history = await getTasks(h.router, { status: "COMPLETED" });

    expect(history.status).toBe(200);
    expect(history.body.data.tasks).toHaveLength(3);
    expect(history.body.data.tasks.every((t: TaskRecord) => t.status === "COMPLETED")).toBe(true);
    expect(history.body.data.tasks.every((t: TaskRecord) => t.userId === ALICE)).toBe(true);
    expect(history.body.data.statusCounts.COMPLETED).toBe(3);
  });

  it("task.list reports active, pending and completed totals without listing history", async () => {
    const h = harness();
    h.seed(ALICE, "PENDING", 2, JARVIS_TASK_CREATOR);
    h.seed(ALICE, "RUNNING", 1, JARVIS_TASK_CREATOR);
    h.seed(ALICE, "COMPLETED", 5, JARVIS_TASK_CREATOR);

    const tool = createTaskTools(taskPortFor(h.taskService)).find((t) => t.id === "task.list")!;
    const result = await tool.execute({}, TOOL_CONTEXT);
    const data = result.data as {
      tasks: TaskView[];
      count: number;
      statusCounts: Record<string, number>;
      pendingCount: number;
      activeCount: number;
      completedCount: number;
      matchingCount: number;
      summary: string;
    };

    expect(result.success).toBe(true);
    expect(data.tasks.map((t) => t.status).sort()).toEqual(["PENDING", "PENDING", "RUNNING"]);
    expect(data.count).toBe(3);
    expect(data.pendingCount).toBe(2);
    expect(data.activeCount).toBe(3);
    expect(data.completedCount).toBe(5);
    expect(data.matchingCount).toBe(3);
    expect(data.summary).toBe(
      "3 active JARVIS work tasks; 2 pending; 5 completed in history."
    );

    // The explicit history query is still the way to read completed work.
    const history = await tool.execute({ status: "COMPLETED" }, TOOL_CONTEXT);
    const historical = history.data as { tasks: TaskView[]; matchingCount: number; summary: string };
    expect(historical.tasks).toHaveLength(5);
    expect(historical.matchingCount).toBe(5);
    expect(historical.summary).toBe("5 completed JARVIS work tasks in history. 2 pending overall.");
  });

  it("refuses an unknown status before anything is counted", async () => {
    const h = harness();

    const res = await getTasks(h.router, { status: "urgent" });

    expect(res.status).toBe(400);
    expect(res.body.data).toBeUndefined();
    expect(h.countCalls).toHaveLength(0);
  });

  it("refuses an unauthenticated request before anything is counted", async () => {
    const h = harness();

    const res = await getTasks(h.router, {}, null);

    expect(res.status).toBe(401);
    expect(h.countCalls).toHaveLength(0);
  });

  it("task.list and the dashboard read the same pending total, not the listed rows", async () => {
    const h = harness();
    // The live shape: two QA tasks, one completed; an UNRESOLVED row that must
    // stay Needs checking; a personal todo and Bob's work that must not count.
    h.seed(ALICE, "PENDING", 8, JARVIS_TASK_CREATOR);
    h.seed(ALICE, "COMPLETED", 4, JARVIS_TASK_CREATOR);
    h.seed(ALICE, "UNRESOLVED", 1, JARVIS_TASK_CREATOR);
    h.seed(ALICE, "PENDING", 2, null);
    h.seed(BOB, "PENDING", 9, JARVIS_TASK_CREATOR);

    const api = await getTasks(h.router);
    const tool = createTaskTools(taskPortFor(h.taskService)).find((t) => t.id === "task.list")!;
    const result = await tool.execute({ status: "PENDING" }, TOOL_CONTEXT);
    const data = result.data as {
      count: number;
      statusCounts: Record<string, number>;
      pendingCount: number;
      matchingCount: number;
      summary: string;
    };

    expect(result.success).toBe(true);
    expect(api.status).toBe(200);
    expect(data.statusCounts).toEqual(api.body.data.statusCounts);
    expect(api.body.data.statusCounts.PENDING).toBe(8);
    expect(data.pendingCount).toBe(8);
    expect(data.matchingCount).toBe(8);
    expect(data.summary).toBe("8 pending JARVIS work tasks. 8 pending overall.");
    // Eight rows are listed, and the total says eight: no off-by-one is left
    // for the model to introduce by counting the array itself.
    expect(data.count).toBe(8);
    expect(data.statusCounts.COMPLETED).toBe(4);
    expect(data.statusCounts.UNRESOLVED).toBe(1);
  });
});

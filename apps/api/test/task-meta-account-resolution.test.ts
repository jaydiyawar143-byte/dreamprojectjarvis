// ---------------------------------------------------------------------------
// A planned or scheduled Meta read needs no account id from anyone.
//
// THE DEFECT. "Check the top 5 campaigns tomorrow at 10 AM" was understood
// correctly — tomorrow, 10:00, "Check the top 5 campaigns" — and then could
// not be planned. `meta.campaigns` declared `accountId` REQUIRED and told the
// model to take it "from your system context"; the task planner has no such
// context and is told never to guess a value, so it refused, and the task was
// saved without a schedule: "I cannot carry it out yet".
//
// Nothing was ever meant to hand the planner an account id. The server knows
// which ad account a user has connected, and `meta.insights` already asked it.
// `meta.campaigns`, `meta.adsets` and `meta.ads` now do the same (the tool
// layer's own test is packages/tools: meta-read-account-resolution.test.ts).
//
// These follow that through the task engine with the real planner, task,
// scheduler and execution services, the real ToolExecutor and the real Meta
// tools over the tools package's mock provider. The doubles are the planner's
// model and the task store.
//
// THE MODEL DOUBLE plans a campaign listing, takes the count from "top N" in
// the task text it is SHOWN, and — as the tool's description now tells it —
// supplies no account id. So a count in the executed call can only have come
// through the task text, and an account in it can only have come from the
// server.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from "vitest";
import { detectWorkRequest, schedulableToolIds } from "@jarvis/agents";
import {
  MetaGetAccountsTool,
  MetaGetAdSetsTool,
  MetaGetAdsTool,
  MetaGetCampaignsTool,
  MetaGetInsightsTool,
  ToolExecutor,
  ToolRegistry,
  createMockMetaProvider,
  type MetaAccountAuthorizer,
} from "@jarvis/tools";
import type {
  AICompletionRequest,
  AICompletionResponse,
  AuditLogger,
  IAIProvider,
  IApprovalManager,
  Role,
  TaskStatus,
} from "@jarvis/core";
import { JARVIS_TASK_CREATOR } from "@jarvis/core";
import type { TaskRecord } from "@jarvis/db";
import { TaskService } from "../src/services/tasks/task-service.js";
import { TaskPlannerService } from "../src/services/tasks/task-planner-service.js";
import { TaskExecutionService } from "../src/services/tasks/task-execution-service.js";
import { TaskConversationService } from "../src/services/tasks/task-conversation-service.js";
import { TaskSchedulerService } from "../src/services/tasks/task-scheduler-service.js";

const ALICE = "user-alice";
const BOB = "user-bob";
/** Signed in, with no Meta account connected. */
const CAROL = "user-carol";
const ROLE: Role = "owner";

/** Which ad accounts each user is authorized for — the server's knowledge, not the model's. */
const CONNECTED: Record<string, string[]> = {
  [ALICE]: ["act_111111111"],
  [BOB]: ["act_222222222"],
  [CAROL]: [],
};

/** 14:30 IST on 22 Sep 2026, so 10:00 today has passed and "at 10" means tomorrow. */
const T0 = new Date("2026-09-22T09:00:00.000Z");
const TOMORROW_10_IST = "2026-09-23T04:30:00.000Z";

function makeStore() {
  const rows = new Map<string, TaskRecord>();
  let seq = 0;
  return {
    rows,
    async create(userId: string, input: { title: string; description?: string | null; createdBy?: string | null }) {
      const now = new Date();
      const row: TaskRecord = {
        id: `task-${++seq}`, userId, title: input.title,
        description: input.description ?? null, dueAt: null, priority: "NORMAL",
        status: "PENDING", startedAt: null, completedAt: null, error: null,
        remindedAt: null, scheduledAt: null, claimedAt: null, executionId: null,
        createdBy: input.createdBy ?? null, createdAt: now, updatedAt: now,
      };
      rows.set(row.id, row);
      return row;
    },
    async list(userId: string) {
      return [...rows.values()].filter((r) => r.userId === userId);
    },
    async listByStatus(userId: string, status: TaskStatus) {
      return [...rows.values()].filter((r) => r.userId === userId && r.status === status);
    },
    async findOwned(userId: string, taskId: string) {
      const r = rows.get(taskId);
      return r && r.userId === userId ? r : null;
    },
    async transitionOwned(
      userId: string, taskId: string, expectedFrom: TaskStatus, to: TaskStatus,
      options: { error?: string | null; executionId?: string } = {}
    ) {
      const r = rows.get(taskId);
      if (!r || r.userId !== userId) return { ok: false as const, reason: "not_found" as const, current: null };
      if (r.status !== expectedFrom) return { ok: false as const, reason: "state_changed" as const, current: r.status };
      r.status = to;
      if (options.executionId !== undefined) r.executionId = options.executionId;
      if (to === "RUNNING") r.startedAt = new Date();
      if (to === "COMPLETED") { r.completedAt = new Date(); r.error = null; }
      if (to === "FAILED") r.error = options.error ?? null;
      return { ok: true as const, task: r };
    },
    async setScheduleOwned(userId: string, taskId: string, createdBy: string, scheduledAt: Date | null) {
      const r = rows.get(taskId);
      if (!r || r.userId !== userId || r.createdBy !== createdBy || r.status !== "PENDING") return null;
      r.scheduledAt = scheduledAt;
      return r;
    },
    async findStaleRunning() { return []; },
    async findOrphanedClaims() { return []; },
    async recoverClaim() { return false; },
    async findDueScheduled(createdBy: string, now: Date, limit = 20) {
      return [...rows.values()]
        .filter((r) => r.createdBy === createdBy && r.status === "PENDING" && r.scheduledAt !== null &&
          r.scheduledAt.getTime() <= now.getTime() && r.claimedAt === null)
        .slice(0, limit);
    },
    async claimSchedule(taskId: string, createdBy: string, claimedAt: Date = new Date()) {
      const r = rows.get(taskId);
      if (!r || r.createdBy !== createdBy || r.status !== "PENDING" || r.scheduledAt === null || r.claimedAt !== null) return false;
      r.claimedAt = claimedAt;
      return true;
    },
  };
}

function plannerModel(): IAIProvider & { seen: AICompletionRequest[] } {
  const seen: AICompletionRequest[] = [];
  return {
    seen,
    id: "planner-double", name: "Planner double", defaultModel: "double",
    async complete(request: AICompletionRequest): Promise<AICompletionResponse> {
      seen.push(request);
      const title = String(request.messages.at(-1)!.content).split("\n")[1] ?? "";
      const top = /top\s+(\d+)/i.exec(title);
      return {
        message: {
          role: "assistant",
          content: JSON.stringify({
            executable: true,
            toolId: "meta.campaigns",
            params: top ? { limit: Number(top[1]) } : {},
            reason: "Listing the campaigns answers this.",
          }),
        },
        finishReason: "stop",
        model: "double",
      };
    },
    async listModels() { return ["double"]; },
    async isAvailable() { return true; },
  };
}

function harness() {
  const store = makeStore();
  const tasks = new TaskService({ tasks: store });

  const provider = createMockMetaProvider();
  const getCampaigns = vi.spyOn(provider, "getCampaigns");
  const authorizer: MetaAccountAuthorizer = {
    getAuthorizedAccountIds: async (userId) => CONNECTED[userId] ?? [],
    isAuthorized: async (userId, accountId) => (CONNECTED[userId] ?? []).includes(accountId),
  };

  const registry = new ToolRegistry();
  for (const tool of [
    new MetaGetAccountsTool(provider, authorizer),
    new MetaGetCampaignsTool(provider, authorizer),
    new MetaGetAdSetsTool(provider, authorizer),
    new MetaGetAdsTool(provider, authorizer),
    new MetaGetInsightsTool(provider, authorizer),
  ]) {
    registry.register(tool);
  }

  // The same allowlist the container gives the planner and the executor.
  const allowedToolIds = schedulableToolIds();
  const model = plannerModel();

  const executor = new ToolExecutor(
    registry,
    { hasPermission: () => true },
    {
      requestApproval: vi.fn().mockResolvedValue({ id: "approval-1", status: "pending" }),
      findApprovalsForTool: vi.fn().mockResolvedValue([]),
    } as unknown as IApprovalManager,
    { log: vi.fn() } as unknown as AuditLogger
  );
  const execute = vi.spyOn(executor, "execute");

  const planner = new TaskPlannerService({ provider: model, registry, allowedToolIds });
  const execution = new TaskExecutionService({ tasks, executor, allowedToolIds });
  const clock = { now: new Date(T0) };
  const scheduler = new TaskSchedulerService({
    tasks: store, taskService: tasks, planner, execution, now: () => clock.now,
  });
  const conversation = new TaskConversationService({ tasks, planner, execution, scheduler });

  /** A chat turn, as the route makes it: detect, then hand the goal and time to the service. */
  async function say(userId: string, message: string) {
    const detected = detectWorkRequest(message, clock.now);
    if (detected.type !== "SCHEDULE" && detected.type !== "EXECUTE") {
      throw new Error(`expected a work request, got ${detected.type}`);
    }
    const result = await conversation.handle({
      userId,
      role: ROLE,
      goal: detected.goal,
      planOnly: false,
      ...(detected.type === "SCHEDULE" ? { scheduledAt: detected.at } : {}),
    });
    if (!result) throw new Error("the work path handed the turn back");
    return { detected, result, task: store.rows.get(result.taskId)! };
  }

  /** Everything the planner's model has been sent, as one string. */
  const shownToPlanner = () => JSON.stringify(model.seen.map((r) => r.messages));

  return { store, model, scheduler, clock, getCampaigns, execute, say, shownToPlanner };
}

// ---------------------------------------------------------------------------

describe("a Meta read is planned without an account id in the task", () => {
  it('"Check the top 5 campaigns tomorrow at 10 AM" becomes a runnable, scheduled meta.campaigns task', async () => {
    const h = harness();

    const { detected, result, task } = await h.say(ALICE, "Check the top 5 campaigns tomorrow at 10 AM");

    // Understood exactly as before…
    expect(detected.type).toBe("SCHEDULE");
    expect(detected.goal).toBe("Check the top 5 campaigns");

    // …and now it can be planned: it used to stop here with "I cannot carry
    // it out yet", because the plan had no account id and one was required.
    expect(result.plan).toMatchObject({ executable: true, toolId: "meta.campaigns" });
    expect(result.scheduledAt).toBe(TOMORROW_10_IST);
    expect(result.message).toMatch(/I will run meta\.campaigns then\. Nothing has run yet\./);

    expect(task.title).toBe("Check the top 5 campaigns");
    expect(task.scheduledAt?.toISOString()).toBe(TOMORROW_10_IST);
    expect(task.status).toBe("PENDING");
    expect(h.getCampaigns).not.toHaveBeenCalled();
  });

  it("the planner is shown no account id, and is told it need not supply one", async () => {
    const h = harness();
    await h.say(ALICE, "Check the top 5 campaigns tomorrow at 10 AM");

    const [system, user] = h.model.seen[0]!.messages;

    // The task text is the user's words — no account written into it.
    expect(user!.content).toBe("Task title:\nCheck the top 5 campaigns\n\nTask description:\nCheck the top 5 campaigns");
    // And no account id reaches the planner by any other route.
    expect(h.shownToPlanner()).not.toMatch(/act_\d/);

    const marker = "Available tools:";
    const prompt = String(system!.content);
    const catalogue = JSON.parse(prompt.slice(prompt.indexOf(marker) + marker.length)) as Array<{
      toolId: string;
      parameters: Array<{ name: string; required: boolean }>;
    }>;
    for (const toolId of ["meta.campaigns", "meta.adsets", "meta.ads", "meta.insights"]) {
      const account = catalogue.find((t) => t.toolId === toolId)!.parameters.find((p) => p.name === "accountId")!;
      expect(account.required, toolId).toBe(false);
    }
  });

  it('"Check the top 50 campaigns at 10" is planned with limit 50, and the account is resolved when it runs', async () => {
    const h = harness();

    const { detected, result, task } = await h.say(ALICE, "Check the top 50 campaigns at 10");

    expect(detected.goal).toBe("Check the top 50 campaigns");
    expect(result.plan).toMatchObject({ executable: true, toolId: "meta.campaigns" });
    expect(task.scheduledAt?.toISOString()).toBe(TOMORROW_10_IST);

    h.clock.now = new Date(new Date(TOMORROW_10_IST).getTime() + 60_000);
    const outcomes = await h.scheduler.runDue();

    expect(outcomes).toEqual([{ taskId: task.id, outcome: "executed", detail: "completed" }]);
    expect(h.store.rows.get(task.id)!.status).toBe("COMPLETED");

    // limit 50 came through the task text; the account came from the server.
    expect(h.execute.mock.calls.at(-1)![0]).toMatchObject({
      toolId: "meta.campaigns",
      params: { limit: 50 },
      userId: ALICE,
    });
    expect(h.getCampaigns).toHaveBeenCalledTimes(1);
    expect(h.getCampaigns.mock.calls[0]![0]).toBe("act_111111111");
    expect(h.getCampaigns.mock.calls[0]![1]).toMatchObject({ limit: 50 });
  });

  it("run immediately, it resolves the caller's account in the same way", async () => {
    const h = harness();

    const { detected, task } = await h.say(BOB, "Check the top 5 campaigns");

    expect(detected.type).toBe("EXECUTE");
    expect(task.status).toBe("COMPLETED");
    expect(task.scheduledAt).toBeNull();
    expect(h.getCampaigns.mock.calls[0]![0]).toBe("act_222222222");
    expect(h.getCampaigns.mock.calls[0]![1]).toMatchObject({ limit: 5 });
  });
});

// ---------------------------------------------------------------------------

describe("a scheduled Meta read runs as its owner, on its owner's account", () => {
  it("the sweep re-plans each task and executes it with the owning user's authorized account", async () => {
    const h = harness();
    const alice = await h.say(ALICE, "Check the top 5 campaigns tomorrow at 10 AM");
    const bob = await h.say(BOB, "Check the top 50 campaigns tomorrow at 10 AM");
    const plannedAtScheduling = h.model.seen.length;

    h.clock.now = new Date(new Date(TOMORROW_10_IST).getTime() + 60_000);
    const outcomes = await h.scheduler.runDue();

    expect(outcomes).toEqual([
      { taskId: alice.task.id, outcome: "executed", detail: "completed" },
      { taskId: bob.task.id, outcome: "executed", detail: "completed" },
    ]);

    // Planned again at run time, from the stored task — and still with no
    // account id anywhere in what the planner is shown.
    expect(h.model.seen.length).toBe(plannedAtScheduling + 2);
    expect(h.shownToPlanner()).not.toMatch(/act_\d/);

    // Each run carries its OWNER's identity, and that is what picks the account.
    const runs = h.execute.mock.calls.map(([request]) => [request.userId, request.params]);
    expect(runs).toEqual([
      [ALICE, { limit: 5 }],
      [BOB, { limit: 50 }],
    ]);
    expect(h.getCampaigns.mock.calls.map((call) => [call[0], (call[1] as { limit: number }).limit])).toEqual([
      ["act_111111111", 5],
      ["act_222222222", 50],
    ]);
  });

  it("a user with no connected account is not run against anyone else's", async () => {
    const h = harness();
    await h.say(ALICE, "Check the top 5 campaigns tomorrow at 10 AM");
    const carol = await h.say(CAROL, "Check the top 5 campaigns tomorrow at 10 AM");

    h.clock.now = new Date(new Date(TOMORROW_10_IST).getTime() + 60_000);
    await h.scheduler.runDue();

    const task = h.store.rows.get(carol.task.id)!;
    expect(task.status).toBe("FAILED");
    expect(task.error).toMatch(/No Meta ad account is connected/);

    // Only Alice's run reached the provider, and only for Alice's account.
    expect(h.getCampaigns.mock.calls.map((call) => call[0])).toEqual(["act_111111111"]);
    expect(task.createdBy).toBe(JARVIS_TASK_CREATOR);
  });
});

// ---------------------------------------------------------------------------
// TaskConversationService — Task Planner V1.1.
//
// The conversational entry point to work:
//
//   "check digitalonebox.com"  ->  plan -> task -> execute -> a sentence
//   "...plan banao, execute mat karo"  ->  plan -> task -> a sentence
//   nothing here can do it     ->  plan -> (no task) -> back to the assistant
//
// It owns the SEQUENCE and nothing else. Detection is a pure function in
// @jarvis/agents, the task is TaskService's, the plan is TaskPlannerService's,
// the run is TaskExecutionService's, and every safety check belongs to the
// ToolExecutor underneath those. This file adds no authority of its own — if
// it were deleted, nothing about what JARVIS may do would change, only how a
// user reaches it.
//
// WHY IT LIVES BESIDE THE CHAT ROUTE RATHER THAN IN THE ORCHESTRATOR. The
// orchestrator decides which agent answers a turn and which tools that agent
// may propose. This decides something earlier and narrower: whether the turn
// is a request to perform work at all. Putting it in the route, beside the
// CONFIRM / REJECT / MODIFY branches that already sit there for pending
// actions, keeps general chat orchestration untouched — a message that is not
// work never reaches this file.
//
// NOTHING RUNS ON A MAYBE. `detectWorkRequest` returns EXECUTE only for an
// unambiguous imperative; anything questioning, explanatory or hedged falls
// through to the existing path.
// ---------------------------------------------------------------------------

import {
  JARVIS_TASK_CREATOR,
  formatTradingResult,
  N8N_TRIGGER_TOOL_ID,
  maskIdentifiersInText,
  reportApprovedExecution,
  type InputMode,
  type RiskLevel,
  type Role,
  type ToolExecutionResult,
} from "@jarvis/core";
import { sanitizeToolResult } from "@jarvis/tools";
import type { TaskService } from "./task-service.js";
import type { TaskPlannerService } from "./task-planner-service.js";
import type { TaskExecutionService } from "./task-execution-service.js";
import type { TaskSchedulerService } from "./task-scheduler-service.js";

export interface WorkTurnInput {
  userId: string;
  role: Role;
  /** The user's message, already established to be a work request. */
  goal: string;
  /** True when the user explicitly asked NOT to execute. */
  planOnly: boolean;
  /**
   * Scheduler V1 — an explicit future instant. When present the task is
   * recorded and scheduled, and NOTHING runs now.
   */
  scheduledAt?: Date;
  traceId?: string;
  conversationId?: string;
  ipAddress?: string;
  /**
   * Phase 18.3A — the turn's server-established input mode, carried to the
   * executor for work that runs now: a spoken request never spends an
   * approval or starts what speech may not. (Tools speech may not start are
   * not task tools at all, so a scheduled run — which outlives the turn —
   * cannot reach them either.)
   */
  inputMode?: InputMode;
}

export interface WorkTurnResult {
  /** The sentence to show the user. Never contains provider or tool internals. */
  message: string;
  taskId: string;
  /** Present when a plan was produced, executable or not. */
  plan?: { executable: boolean; toolId?: string; reason: string };
  /**
   * Present only when something actually ran. `executionId` is the id the task
   * row and the `tool.execute` audit row carry, so the reply can be correlated.
   */
  execution?: { toolId: string; status: string; executionId?: string };
  /**
   * Present only for a CONFIRMED success of a READ_ONLY tool: what it returned,
   * secret-redacted and identifier-masked. Never the tool's metadata.
   */
  result?: { toolId: string; data: unknown };
  /** Present when the task was scheduled instead of run. */
  scheduledAt?: string;
}

export interface TaskConversationDeps {
  tasks: TaskService;
  planner: TaskPlannerService;
  execution: TaskExecutionService;
  /** Scheduler V1. Absent on a deployment without scheduling. */
  scheduler?: TaskSchedulerService;
  /**
   * VO-3.1 — the same agent assignment the execution service records at a
   * run's start, used here for SCHEDULED work: the task is assigned when the
   * schedule is recorded, so the office can show it queued at that agent's
   * desk. Plan-only work is not assigned — nothing is committed to run.
   */
  assignAgent?: (toolId: string) => string | null;
  /**
   * The registry's declared risk for a tool id. Only a READ_ONLY tool's result
   * is shown in the reply. Absent, or an unknown id: no result is shown, which
   * is how this service behaved before.
   */
  toolRisk?: (toolId: string) => RiskLevel | undefined;
}

const MAX_TITLE = 200;
/** How much of a result the reply may carry. Longer results are cut, and say so. */
const MAX_RESULT_TEXT = 4000;

/**
 * Masks identifiers in a JSON value, leaf by leaf. Never over the serialized
 * text: a masked number is not a JSON number, so the text would not parse back.
 */
function maskJsonValue(value: unknown): unknown {
  if (typeof value === "string") return maskIdentifiersInText(value);
  if (typeof value === "number") {
    const text = String(value);
    const masked = maskIdentifiersInText(text);
    return masked === text ? value : masked;
  }
  if (Array.isArray(value)) return value.map(maskJsonValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [maskIdentifiersInText(key), maskJsonValue(inner)])
    );
  }
  return value;
}

/**
 * What a confirmed read returned, made safe to show: secrets redacted
 * (`sanitizeToolResult`), identifiers masked, and the text bounded. Only the
 * tool's `data` is read; its metadata never reaches the reply.
 */
function shownReadResult(execution: ToolExecutionResult): { data: unknown; text: string } | null {
  const data = execution.result?.data;
  if (data === undefined || data === null) return null;
  const sanitized = sanitizeToolResult({ success: true, data });
  if (!sanitized.result.success) return null;
  const safeData = maskJsonValue(JSON.parse(JSON.stringify(sanitized.result.data)));
  const full = JSON.stringify(safeData, null, 2);
  const text = full.length > MAX_RESULT_TEXT ? `${full.slice(0, MAX_RESULT_TEXT)}\n[...truncated]` : full;
  return { data: safeData, text };
}

export class TaskConversationService {
  constructor(private readonly deps: TaskConversationDeps) {}

  /**
   * Plan the work, record it, and — unless the user said not to — run it.
   *
   * Returns NULL when this is not work after all: nothing here can carry it
   * out and the user named no time. The caller then sends the turn to the
   * assistant, which — unlike the planner — can see the conversation.
   *
   * WHY THE PLAN COMES FIRST. The task used to be created first and always, so
   * a turn the planner could do nothing with — "Summarize our conversation" —
   * left a PENDING task nobody could run and the answer "I cannot carry it out
   * yet". A task is a record of WORK; with no executable action there is none
   * to record, and the user's words are in the conversation either way.
   *
   * A TURN WITH AN EXPLICIT TIME IS NEVER HANDED BACK. The assistant answers
   * now, and the one thing a stated time must never become is "run it now" —
   * so that turn is still recorded and still answered here, as it always was.
   */
  async handle(input: WorkTurnInput): Promise<WorkTurnResult | null> {
    const title = input.goal.slice(0, MAX_TITLE);

    const plan = await this.deps.planner.planTask({
      userId: input.userId,
      title,
      description: input.goal,
      ...(input.traceId ? { traceId: input.traceId } : {}),
    });

    if (!plan.executable && !input.scheduledAt) return null;

    // A3 — typed words never run a workflow, even one already approved on the
    // Approvals page. Asked for now, the assistant takes it and makes a card;
    // asked for later, it is refused, since nobody would be there to press it.
    if (plan.executable && plan.toolId === N8N_TRIGGER_TOOL_ID && !input.planOnly) {
      if (!input.scheduledAt) return null;
      return {
        message: "A workflow run cannot be scheduled from chat: it runs only when you press Confirm on its card. Nothing was scheduled or run.",
        taskId: "",
      };
    }

    const created = await this.deps.tasks.createTask(input.userId, {
      title,
      description: input.goal,
      // The same stamp the `task.create` tool and POST /api/v1/tasks use, so
      // this task is JARVIS work and stays out of the todo surfaces.
      createdBy: JARVIS_TASK_CREATOR,
    });

    if (!created.ok) {
      return {
        message: "I could not record that as a task, so I have not started anything.",
        taskId: "",
      };
    }

    const task = created.task;

    if (!plan.executable) {
      // A scheduled turn no action fits. The task stays PENDING — a record of
      // something asked for and not done, which is the truthful state.
      return {
        message: `I have saved this as a task, but I cannot carry it out yet: ${plan.reason}`,
        taskId: task.id,
        plan: { executable: false, reason: plan.reason },
      };
    }

    if (input.scheduledAt && this.deps.scheduler) {
      // Scheduler V1 — record it for later and run NOTHING now.
      //
      // The plan above was a FEASIBILITY check, not a commitment: it is not
      // persisted, and the scheduler re-plans from the task at run time. Doing
      // it here anyway is what lets the answer be "I can, and I will at 10"
      // rather than "scheduled" followed by a failure tomorrow — the user
      // finds out now, while they can still rephrase.
      const scheduled = await this.deps.scheduler.scheduleTask(
        input.userId,
        task.id,
        input.scheduledAt,
        this.deps.assignAgent ? { agentId: this.deps.assignAgent(plan.toolId) } : {}
      );

      if (!scheduled.ok) {
        return {
          message: `I could not schedule that: ${scheduled.message}`,
          taskId: task.id,
          plan: { executable: true, toolId: plan.toolId, reason: plan.reason },
        };
      }

      return {
        // The resolved absolute time is stated back deliberately. There is no
        // user-timezone system in this application, so "10 AM" was read in the
        // server's zone — saying which instant that became is what makes a
        // mismatch visible now instead of at 10 AM.
        message:
          `Scheduled for ${scheduled.task.scheduledAt?.toLocaleString() ?? "the requested time"}. ` +
          `I will run ${plan.toolId} then. Nothing has run yet.`,
        taskId: task.id,
        plan: { executable: true, toolId: plan.toolId, reason: plan.reason },
        ...(scheduled.task.scheduledAt
          ? { scheduledAt: scheduled.task.scheduledAt.toISOString() }
          : {}),
      };
    }

    if (input.planOnly) {
      // Explicitly asked to plan and not run. Nothing is claimed, nothing is
      // executed, and the task is left PENDING so it can be run later.
      return {
        message:
          `Here is the plan for "${task.title}": run ${plan.toolId}. ${plan.reason} ` +
          "I have not executed it, as you asked. The task is saved and pending.",
        taskId: task.id,
        plan: { executable: true, toolId: plan.toolId, reason: plan.reason },
      };
    }

    // The only path that runs anything — and it runs through the same service
    // the REST endpoint uses, so ownership, the allowlist, the permission
    // check and the approval gate all apply unchanged.
    const outcome = await this.deps.execution.executeTask(input.userId, task.id, {
      toolId: plan.toolId,
      params: plan.params,
      role: input.role,
      ...(input.traceId ? { traceId: input.traceId } : {}),
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.ipAddress ? { ipAddress: input.ipAddress } : {}),
      ...(input.inputMode ? { inputMode: input.inputMode } : {}),
    });

    if (!outcome.ok) {
      return {
        message: `I planned this as ${plan.toolId}, but could not run it: ${outcome.message}`,
        taskId: task.id,
        plan: { executable: true, toolId: plan.toolId, reason: plan.reason },
      };
    }

    // UEE-4.2B — a workflow trigger that was accepted and has not confirmed it
    // finished: the task is still RUNNING, and nothing here says it is done.
    if (outcome.awaiting) {
      return {
        message: `I started ${plan.toolId} for "${task.title}". It was accepted, but it has not confirmed that it finished, so I have not marked the task done.`,
        taskId: task.id,
        plan: { executable: true, toolId: plan.toolId, reason: plan.reason },
        execution: { toolId: plan.toolId, status: outcome.execution.status },
      };
    }

    // The task's own status is the authority on whether the work succeeded —
    // the executor may have refused it for permission or approval, which is a
    // FAILED task and a message that says why.
    const succeeded = outcome.task.status === "COMPLETED";
    const execution = {
      toolId: plan.toolId,
      status: outcome.execution.status,
      executionId: outcome.execution.executionId,
    };
    const planView = { executable: true, toolId: plan.toolId, reason: plan.reason };

    // What happened, from the executor's own result — the same helper the
    // confirmation routes use. The risk is the registry's, never the model's.
    const risk = this.deps.toolRisk?.(plan.toolId);
    const report = reportApprovedExecution(outcome.execution, { id: plan.toolId, ...(risk ? { risk } : {}) });

    if (succeeded) {
      // A confirmed read: show what it returned. Anything else (a write, an
      // unknown risk, no data) keeps the one-line answer.
      const shown = risk === "READ_ONLY" && report.verified ? shownReadResult(outcome.execution) : null;
      return {
        message: shown
          ? `Done — I ran ${plan.toolId} for "${task.title}". It returned:\n${formatTradingResult(shown.data) ?? shown.text}`
          : `Done — I ran ${plan.toolId} for "${task.title}".`,
        taskId: task.id,
        plan: planView,
        execution,
        ...(shown ? { result: { toolId: plan.toolId, data: shown.data } } : {}),
      };
    }

    // Not done. An outcome nobody can state, or one still open, is neither a
    // success nor a plain failure, and is said as such.
    if (report.state === "uncertain") {
      return {
        message: `I ran ${plan.toolId} for "${task.title}", but I cannot tell whether it completed, so I have not reported it as done. Check before trying again.`,
        taskId: task.id,
        plan: planView,
        execution,
      };
    }
    if (report.state === "pending") {
      return {
        message: `I started ${plan.toolId} for "${task.title}", but it has not confirmed that it finished, so I have not reported it as done.`,
        taskId: task.id,
        plan: planView,
        execution,
      };
    }

    return {
      message: `I tried to run ${plan.toolId} for "${task.title}", but it did not complete: ${
        outcome.task.error ?? "no reason was recorded"
      }`,
      taskId: task.id,
      plan: planView,
      execution,
    };
  }
}

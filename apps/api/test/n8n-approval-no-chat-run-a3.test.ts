// ---------------------------------------------------------------------------
// A3 round 4 — the other ways typed words could have reached a workflow run:
// the chat's work path, a scheduled run planned from a task's words, a turn
// with nowhere to put a card, and the memory screen replacing a waiting run.
// Collaborators are in memory and record what they were asked to run. No
// network, no database.
// ---------------------------------------------------------------------------

import express from "express";
import type { AddressInfo } from "node:net";
import { describe, it, expect } from "vitest";
import { AgentRegistry, AutomationAgent, Orchestrator } from "@jarvis/agents";
import type { AICompletionResponse, IAIProvider, SessionContext } from "@jarvis/core";
import { createMemoryRouter } from "../src/routes/memory.js";
import { TaskConversationService } from "../src/services/tasks/task-conversation-service.js";
import { TaskSchedulerService } from "../src/services/tasks/task-scheduler-service.js";

const plan = (toolId: string) => ({ planTask: async () => ({ executable: true, toolId, params: { workflowId: "wf-1" }, reason: "r" }) });

function workPath(toolId: string) {
  const ran: string[] = [];
  const created: string[] = [];
  const scheduled: string[] = [];
  const service = new TaskConversationService({
    tasks: { createTask: async () => { created.push("t"); return { ok: true, task: { id: "t1", title: "x" } }; } } as never,
    planner: plan(toolId) as never,
    execution: { executeTask: async () => { ran.push(toolId); return { ok: false, message: "stub" }; } } as never,
    scheduler: { scheduleTask: async () => { scheduled.push(toolId); return { ok: true, task: { scheduledAt: new Date() } }; } } as never,
  });
  const handle = (over: Record<string, unknown> = {}) => service.handle({ userId: "u", role: "owner" as never, goal: "run the invoices workflow", conversationId: "c", planOnly: false, ...over });
  return { handle, ran, created, scheduled };
}

describe("the chat's work path never runs a workflow", () => {
  it("hands a run asked for now back to the assistant, recording and running nothing", async () => {
    const w = workPath("n8n.trigger");
    expect(await w.handle()).toBeNull();
    expect([w.ran, w.created, w.scheduled]).toEqual([[], [], []]);
  });

  it("refuses to schedule one from chat", async () => {
    const w = workPath("n8n.trigger");
    const result = await w.handle({ scheduledAt: new Date(Date.now() + 60_000) });
    expect(result!.message).toContain("Nothing was scheduled or run.");
    expect([w.ran, w.created, w.scheduled]).toEqual([[], [], []]);
  });

  it("still plans one without running it, and runs other work as before", async () => {
    const planned = workPath("n8n.trigger");
    expect((await planned.handle({ planOnly: true }))!.message).toContain("not executed");
    expect(planned.ran).toEqual([]);
    const other = workPath("system.status");
    await other.handle();
    expect(other.ran).toEqual(["system.status"]);
  });
});

describe("a scheduled run never triggers a workflow", () => {
  async function due(toolId: string) {
    const ran: string[] = [];
    const failed: string[] = [];
    const task = { id: "t1", userId: "u", title: "x", description: null, scheduledAt: new Date(0) };
    const scheduler = new TaskSchedulerService({
      tasks: { findDueScheduled: async () => [task], claimSchedule: async () => true } as never,
      taskService: {
        getTask: async () => ({ ok: false }),
        announce: () => undefined,
        startTask: async () => ({ ok: true }),
        failTask: async (_u: string, _t: string, reason: string) => { failed.push(reason); },
      } as never,
      planner: plan(toolId) as never,
      execution: { executeTask: async () => { ran.push(toolId); return { ok: true, execution: { executionId: "e", status: "completed" } }; } } as never,
    });
    return { outcomes: await scheduler.runDue(), ran, failed };
  }

  it("fails the task with the reason and executes nothing", async () => {
    const { outcomes, ran, failed } = await due("n8n.trigger");
    expect(ran).toEqual([]);
    expect(outcomes[0]).toMatchObject({ outcome: "execution_refused" });
    expect(failed[0]).toContain("cannot trigger a workflow");
  });

  it("runs other scheduled work as before", async () => {
    expect((await due("system.status")).ran).toEqual(["system.status"]);
  });
});

describe("a turn that can make no card runs no workflow", () => {
  it("does not call the executor when there is no conversation to hold the card", async () => {
    let turn = 0;
    const model: IAIProvider = {
      id: "m", name: "m", defaultModel: "m",
      complete: async (): Promise<AICompletionResponse> =>
        turn++ === 0
          ? { message: { role: "assistant", content: "", toolCalls: [{ id: "c", name: "n8n-trigger", arguments: { workflowId: "wf-1" } }] }, finishReason: "tool_calls", model: "m" }
          : { message: { role: "assistant", content: "Done." }, finishReason: "stop", model: "m" },
      listModels: async () => ["m"],
      isAvailable: async () => true,
    };
    const executed: string[] = [];
    const agents = new AgentRegistry({ requirePolicy: true });
    agents.register(new AutomationAgent({ provider: model }));
    const tool = { id: "n8n.trigger", name: "Trigger", description: "d", category: "integration", parameters: [], requiresApproval: true, requiredPermissions: [], risk: "EXTERNAL_SIDE_EFFECT", version: "1", validate: () => true, execute: async () => ({ success: true }) };
    const orchestrator = new Orchestrator(
      agents,
      { execute: async (r: { toolId: string }) => { executed.push(r.toolId); return {} as never; } } as never,
      { log: async () => undefined } as never,
      {
        toolRegistry: { get: () => tool, getAll: () => [tool] },
        pendingActionService: { createPendingAction: async () => { throw new Error("unused"); }, getActivePendingAction: async () => null },
        // Even an approval gate that would let it through does not reach the executor.
        toolApprovalService: { checkPreExecution: async () => ({ allowed: true }) },
      } as never
    );
    const context = { auth: { userId: "u", role: "owner", email: "u@test.local" }, traceId: "00000000-0000-4000-8000-0000000000a4", agentId: "automation-agent" } as SessionContext;
    await orchestrator.process({ message: "Run the invoices workflow now", agentId: "automation-agent" } as never, context);
    expect(executed).toEqual([]);
  });
});

describe("the memory screen never replaces a waiting run", () => {
  it("refuses, leaving the run waiting", async () => {
    const rejected: string[] = [];
    const app = express();
    app.use(express.json());
    app.use(
      "/memories",
      createMemoryRouter({
        tokenService: { verifyAccessToken: () => ({ userId: "u", role: "owner", email: "u@test.local" }) } as never,
        memoryManagement: { views: async () => [{ id: "m1", content: "x" }] } as never,
        projects: { list: async () => [] } as never,
        conversationRepo: { findOrCreateTitled: async () => ({ id: "screen" }) } as never,
        pendingActionService: {
          getActivePendingAction: async () => ({ id: "ap-1", toolId: "n8n.trigger" }),
          rejectPendingAction: async () => { rejected.push("x"); return { success: true, message: "" }; },
          createPendingAction: async () => { throw new Error("must not be reached"); },
        } as never,
      })
    );
    const server = app.listen(0);
    try {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/memories/m1/forget`, {
        method: "POST", headers: { authorization: "Bearer t", "content-type": "application/json" }, body: "{}",
      });
      expect(response.status).toBe(409);
      expect(rejected).toEqual([]);
    } finally {
      server.close();
    }
  });
});

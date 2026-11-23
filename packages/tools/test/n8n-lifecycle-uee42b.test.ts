// ---------------------------------------------------------------------------
// UEE-4.2B — the n8n trigger tool and its run lifecycle.
//
// The tool runs against the in-memory repository, which obeys the same
// conditional-write rules as the Prisma one (the database's own race behaviour is
// proved against PostgreSQL in packages/db). No network, no n8n.
// ---------------------------------------------------------------------------

import { describe, it, expect } from "vitest";
import type { N8nCallbackEvent, N8nTriggerResult, ToolContext } from "@jarvis/core";
import { outcomeFromToolExecution, capabilityRefForTool, type ToolExecutionResult } from "@jarvis/core";
import { N8nTriggerWorkflowTool } from "../src/tools/n8n-tools.js";
import { InMemoryN8nRepository, MockN8nProvider, mockKeyDeriver } from "../src/tools/n8n-mock.js";
import type { N8nTriggerProvider, N8nTriggerOptions } from "../src/tools/n8n-tools.js";

const MIN = 60_000;
const ctx = (over: Partial<ToolContext> = {}): ToolContext =>
  ({ userId: "user-1", traceId: "trace-1", role: "member", ...over }) as unknown as ToolContext;

function repoWithWorkflow() {
  const repo = new InMemoryN8nRepository();
  repo.workflows = [
    { id: "wf-1", userId: "user-1", name: "Daily report", webhookPath: "daily-report", isActive: true, createdAt: new Date() },
  ];
  return repo;
}

function make(provider: N8nTriggerProvider = new MockN8nProvider(), repo = repoWithWorkflow()) {
  return { tool: new N8nTriggerWorkflowTool(provider, repo, mockKeyDeriver), provider, repo };
}

const classified = (over: Record<string, unknown>) => Object.assign(new Error(String(over.message ?? "failed")), { classified: over });
const AMBIGUOUS = classified({ code: "TOOL_TIMEOUT", retryable: false, sideEffectPossible: true, message: "n8n request timed out" });
const REJECTED = classified({ code: "INVALID_REQUEST", retryable: false, sideEffectPossible: false, message: "workflow not found or not active" });

/** The outcome the platform would report for this result, with the run's recorded status. */
function outcomeOf(result: Awaited<ReturnType<N8nTriggerWorkflowTool["execute"]>>, runStatus?: string) {
  const execution = {
    executionId: "e",
    toolId: "n8n.trigger",
    status: result.success ? "completed" : "failed",
    result,
    startedAt: new Date(),
  } as ToolExecutionResult;
  return outcomeFromToolExecution(execution, capabilityRefForTool({ id: "n8n.trigger", risk: "EXTERNAL_SIDE_EFFECT" }), runStatus ? { workflowRun: { status: runStatus } } : {});
}

describe("a successful webhook response", () => {
  it("records the request as transmitted BEFORE it is dispatched, then reports TRIGGERED", async () => {
    const order: string[] = [];
    const repo = repoWithWorkflow();
    const original = repo.markTransmitting.bind(repo);
    repo.markTransmitting = async (id) => {
      order.push("mark");
      return original(id);
    };
    const provider: N8nTriggerProvider = {
      async triggerWorkflow(_p, _b, _c, options) {
        await options?.beforeSend?.();
        order.push("send");
        return { remoteExecutionId: "remote-1", responseSummary: "ok" };
      },
    };
    const { tool } = make(provider, repo);

    const result = await tool.execute({ workflowId: "wf-1" }, ctx({ executionId: "tool-exec-9" }));

    expect(order).toEqual(["mark", "send"]);
    expect(result.success).toBe(true);
    expect((result.data as { status: string }).status).toBe("TRIGGERED");
    expect(repo.executions[0]).toMatchObject({ status: "TRIGGERED", remoteExecutionId: "remote-1", toolExecutionId: "tool-exec-9" });
    expect(repo.executions[0]!.transmittedAt).not.toBeNull();
    // The run is findable by the report and the task, and the result says which run it is.
    expect(result.metadata).toMatchObject({ workflowRunId: repo.executions[0]!.id });
  });

  it("an accepted trigger is PENDING, never completed", async () => {
    const { tool, repo } = make();
    const result = await tool.execute({ workflowId: "wf-1" }, ctx());
    expect(outcomeOf(result, repo.executions[0]!.status)).toMatchObject({ status: "pending", reason: "awaiting_confirmation" });
    expect(outcomeOf(result)).toMatchObject({ status: "pending" });
  });
});

describe("a failure after the request may have left is uncertain", () => {
  it("an ambiguous transport failure reports outcome:unknown and leaves the run TRIGGERED and transmitted", async () => {
    const { tool, repo } = make(new MockN8nProvider({ throwOnTrigger: AMBIGUOUS }));
    const result = await tool.execute({ workflowId: "wf-1" }, ctx());

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/may have started/i);
    expect(result.metadata).toMatchObject({ outcome: "unknown", workflowRunId: repo.executions[0]!.id });
    expect(repo.executions[0]).toMatchObject({ status: "TRIGGERED", completedAt: null });
    expect(repo.executions[0]!.transmittedAt).not.toBeNull();
    expect(outcomeOf(result, "TRIGGERED")).toMatchObject({ status: "uncertain", sideEffect: "possible", retryable: false });
  });

  it("an error the transport did not classify, after the send was recorded, is read the same way", async () => {
    const { tool, repo } = make(new MockN8nProvider({ throwOnTrigger: new Error("socket exploded") }));
    const result = await tool.execute({ workflowId: "wf-1" }, ctx());
    expect(result.metadata).toMatchObject({ outcome: "unknown" });
    expect(repo.executions[0]!.status).toBe("TRIGGERED");
  });
});

describe("a failure before the request left is provably not sent", () => {
  it("leaves transmitted_at NULL and records FAILED, with no unknown outcome", async () => {
    const { tool, repo, provider } = make(new MockN8nProvider({ throwBeforeSend: new Error("Aborted") }));
    const result = await tool.execute({ workflowId: "wf-1" }, ctx());

    expect(result.success).toBe(false);
    expect(result.metadata).not.toHaveProperty("outcome");
    expect(repo.executions[0]).toMatchObject({ status: "FAILED", transmittedAt: null });
    expect((provider as MockN8nProvider).triggered).toHaveLength(0);
  });

  it("sends nothing when 'about to send' cannot be recorded", async () => {
    const repo = repoWithWorkflow();
    repo.markTransmitting = async () => {
      throw new Error("database unavailable");
    };
    const { tool, provider } = make(new MockN8nProvider(), repo);

    const result = await tool.execute({ workflowId: "wf-1" }, ctx());

    expect(result.success).toBe(false);
    expect((provider as MockN8nProvider).triggered).toHaveLength(0);
    expect(repo.executions[0]).toMatchObject({ status: "FAILED", transmittedAt: null });
  });

  it("sends nothing when the run is no longer eligible to be sent", async () => {
    const repo = repoWithWorkflow();
    repo.markTransmitting = async () => false;
    const { tool, provider } = make(new MockN8nProvider(), repo);
    await tool.execute({ workflowId: "wf-1" }, ctx());
    expect((provider as MockN8nProvider).triggered).toHaveLength(0);
  });
});

describe("retry is allowed only when the previous attempt was provably never sent", () => {
  it("a not-sent failure is retried as a NEW attempt; the first is kept", async () => {
    const repo = repoWithWorkflow();
    const failing = new MockN8nProvider({ throwBeforeSend: new Error("Aborted") });
    await new N8nTriggerWorkflowTool(failing, repo, mockKeyDeriver).execute({ workflowId: "wf-1" }, ctx());
    expect(repo.executions).toHaveLength(1);

    const working = new MockN8nProvider();
    const retried = await new N8nTriggerWorkflowTool(working, repo, mockKeyDeriver).execute({ workflowId: "wf-1" }, ctx());

    expect(retried.success).toBe(true);
    expect(working.triggered).toHaveLength(1);
    expect(repo.executions).toHaveLength(2);
    expect(repo.executions[0]).toMatchObject({ status: "FAILED", transmittedAt: null });
    expect(repo.executions[0]!.idempotencyKey).toContain(":retired:");
    expect(repo.executions[1]).toMatchObject({ status: "TRIGGERED" });
    expect(repo.executions[1]!.id).not.toBe(repo.executions[0]!.id);
  });

  it("a rejection after the request left (a 404, a 401) is NOT retried", async () => {
    const repo = repoWithWorkflow();
    const rejecting = new MockN8nProvider({ throwOnTrigger: REJECTED });
    const first = await new N8nTriggerWorkflowTool(rejecting, repo, mockKeyDeriver).execute({ workflowId: "wf-1" }, ctx());
    expect(repo.executions[0]).toMatchObject({ status: "FAILED" });
    expect(repo.executions[0]!.transmittedAt).not.toBeNull();
    expect(first.success).toBe(false);

    const next = new MockN8nProvider();
    const replay = await new N8nTriggerWorkflowTool(next, repo, mockKeyDeriver).execute({ workflowId: "wf-1" }, ctx());

    expect(next.triggered).toHaveLength(0);
    expect(replay.success).toBe(false);
    expect(replay.error).toMatch(/not sent again/i);
    expect(repo.executions).toHaveLength(1);
  });

  it("an ambiguous failure is NOT retried: the replay is pending and nothing is sent", async () => {
    const repo = repoWithWorkflow();
    await new N8nTriggerWorkflowTool(new MockN8nProvider({ throwOnTrigger: AMBIGUOUS }), repo, mockKeyDeriver).execute({ workflowId: "wf-1" }, ctx());
    const next = new MockN8nProvider();

    const replay = await new N8nTriggerWorkflowTool(next, repo, mockKeyDeriver).execute({ workflowId: "wf-1" }, ctx());

    expect(next.triggered).toHaveLength(0);
    expect(replay.success).toBe(true);
    expect((replay.data as { status: string; idempotent: boolean })).toMatchObject({ status: "TRIGGERED", idempotent: true });
    expect(outcomeOf(replay, "TRIGGERED")).toMatchObject({ status: "pending" });
    expect(repo.executions).toHaveLength(1);
  });
});

describe("replays never resend", () => {
  it("a TRIGGERED run: pending, not a fresh success, and nothing is sent", async () => {
    const { tool, repo, provider } = make();
    await tool.execute({ workflowId: "wf-1" }, ctx());
    const replay = await tool.execute({ workflowId: "wf-1" }, ctx());

    expect((provider as MockN8nProvider).triggered).toHaveLength(1);
    expect(replay.success).toBe(true);
    expect((replay.data as { message: string }).message).toMatch(/awaiting confirmation/);
    expect(outcomeOf(replay, repo.executions[0]!.status)).toMatchObject({ status: "pending" });
  });

  it("a SUCCEEDED run: confirmed success, nothing is sent", async () => {
    const { tool, repo, provider } = make();
    await tool.execute({ workflowId: "wf-1" }, ctx());
    await repo.applyCallback({ eventId: "ev-1", executionId: repo.executions[0]!.id, status: "success", remoteExecutionId: null, summary: "done", errorMessage: null, timestamp: new Date() });

    const replay = await tool.execute({ workflowId: "wf-1" }, ctx());

    expect((provider as MockN8nProvider).triggered).toHaveLength(1);
    expect(replay.success).toBe(true);
    expect((replay.data as { status: string }).status).toBe("SUCCEEDED");
    expect(outcomeOf(replay, "SUCCEEDED")).toMatchObject({ status: "succeeded" });
  });

  it("a TIMED_OUT run: uncertain, never a success, nothing is sent", async () => {
    const { tool, repo, provider } = make();
    await tool.execute({ workflowId: "wf-1" }, ctx());
    repo.executions[0]!.triggeredAt = new Date(Date.now() - 45 * MIN);
    await repo.markTimedOut(new Date(Date.now() - 30 * MIN), 10);
    expect(repo.executions[0]!.status).toBe("TIMED_OUT");

    const replay = await tool.execute({ workflowId: "wf-1" }, ctx());

    expect((provider as MockN8nProvider).triggered).toHaveLength(1);
    expect(replay.success).toBe(false);
    expect(replay.metadata).toMatchObject({ outcome: "unknown" });
    expect(outcomeOf(replay, "TIMED_OUT")).toMatchObject({ status: "uncertain" });
  });

  it("a different payload is a different trigger", async () => {
    const { tool, provider } = make();
    await tool.execute({ workflowId: "wf-1", payload: { a: 1 } }, ctx());
    await tool.execute({ workflowId: "wf-1", payload: { a: 2 } }, ctx());
    expect((provider as MockN8nProvider).triggered).toHaveLength(2);
  });
});

describe("the webhook response against a callback that arrived first", () => {
  /** n8n answers the webhook only after the workflow's last node ran, so its callback lands first. */
  class CallbackFirstProvider implements N8nTriggerProvider {
    constructor(private readonly repo: InMemoryN8nRepository, private readonly verdict: "success" | "error") {}
    async triggerWorkflow(_path: string, _body: Record<string, unknown>, correlation: { executionId: string }, options?: N8nTriggerOptions): Promise<N8nTriggerResult> {
      await options?.beforeSend?.();
      const event: N8nCallbackEvent = {
        eventId: "ev-first",
        executionId: correlation.executionId,
        status: this.verdict,
        remoteExecutionId: "remote-from-callback",
        summary: "from the callback",
        errorMessage: null,
        timestamp: new Date(),
      };
      await this.repo.applyCallback(event);
      return { remoteExecutionId: "remote-from-webhook", responseSummary: "from the webhook response" };
    }
  }

  it("keeps the callback's SUCCEEDED, its summary and its remote id", async () => {
    const repo = repoWithWorkflow();
    const tool = new N8nTriggerWorkflowTool(new CallbackFirstProvider(repo, "success"), repo, mockKeyDeriver);

    const result = await tool.execute({ workflowId: "wf-1" }, ctx());

    expect(result.success).toBe(true);
    expect(repo.executions[0]).toMatchObject({ status: "SUCCEEDED", resultSummary: "from the callback", remoteExecutionId: "remote-from-callback" });
    expect(outcomeOf(result, repo.executions[0]!.status)).toMatchObject({ status: "succeeded" });
  });

  it("keeps the callback's FAILED: the report says the workflow failed, not that it was accepted", async () => {
    const repo = repoWithWorkflow();
    const tool = new N8nTriggerWorkflowTool(new CallbackFirstProvider(repo, "error"), repo, mockKeyDeriver);
    const result = await tool.execute({ workflowId: "wf-1" }, ctx());
    expect(repo.executions[0]!.status).toBe("FAILED");
    expect(outcomeOf(result, "FAILED")).toMatchObject({ status: "failed" });
  });

  it("markFailed cannot overwrite a callback-confirmed success", async () => {
    const { tool, repo } = make();
    await tool.execute({ workflowId: "wf-1" }, ctx());
    const id = repo.executions[0]!.id;
    await repo.applyCallback({ eventId: "ev-2", executionId: id, status: "success", remoteExecutionId: null, summary: "ok", errorMessage: null, timestamp: new Date() });

    expect(await repo.markFailed(id, "INTERNAL_ERROR", "a late failure")).toBe(false);
    expect(repo.executions[0]!.status).toBe("SUCCEEDED");
  });
});

describe("what the result carries", () => {
  it("never carries the webhook path, a credential or the payload hash", async () => {
    const { tool } = make();
    const result = await tool.execute({ workflowId: "wf-1", payload: { secret: "x" } }, ctx());
    const text = JSON.stringify(result);
    expect(text).not.toContain("daily-report");
    expect(text).not.toMatch(/apiKey|callbackSecret|payloadHash/i);
  });

  it("another user's workflow is refused, and nothing is claimed", async () => {
    const { tool, repo } = make();
    const result = await tool.execute({ workflowId: "wf-1" }, ctx({ userId: "user-2" }));
    expect(result.success).toBe(false);
    expect(repo.executions).toHaveLength(0);
  });
});

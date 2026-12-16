// ---------------------------------------------------------------------------
// P0 — a chat turn has a bounded prelude, a bounded whole, and a caller's
// signal that actually stops it.
//
// Before this, the orchestrator awaited agent selection, agent initialisation
// and three retrievals before it asked a model anything, with no bound on any
// of them. A stalled retriever therefore produced no answer AND no error, which
// is the one outcome a person cannot act on. These tests pin the three
// behaviours that fix introduced, and the distinction between a deadline that
// belongs to the server and a cancellation that belongs to the caller.
// ---------------------------------------------------------------------------

import { describe, it, expect } from "vitest";
import type {
  AICompletionResponse,
  AuditLogger,
  IAIProvider,
  IToolExecutor,
  OrchestrationDiagnostics,
  SessionContext,
} from "@jarvis/core";

import { Orchestrator } from "../src/orchestrator.js";
import { AgentRegistry } from "../src/registry.js";
import { ConversationalAssistant } from "../src/agents/conversational-assistant.js";

/** An answer, so a failed prelude is distinguishable from a failed model. */
function answeringProvider() {
  let calls = 0;
  const provider: IAIProvider = {
    id: "scripted",
    name: "Scripted",
    defaultModel: "scripted-model",
    async complete(): Promise<AICompletionResponse> {
      calls += 1;
      return {
        message: { role: "assistant", content: "answered" },
        finishReason: "stop",
        model: "scripted-model",
      };
    },
    async listModels() {
      return [];
    },
    async isAvailable() {
      return true;
    },
  };
  return { provider, calls: () => calls };
}

function auditLogger() {
  const entries: Array<Record<string, unknown>> = [];
  const logger = {
    async log(entry: Record<string, unknown>) {
      entries.push(entry);
    },
    async query() {
      return entries;
    },
  } as unknown as AuditLogger;
  return { logger, entries };
}

/** A prelude dependency that never answers — the case the bound exists for. */
function stalledSkillProvider() {
  let calls = 0;
  return {
    provider: {
      async forAgent() {
        calls += 1;
        return new Promise<never>(() => {});
      },
    },
    calls: () => calls,
  };
}

function build(
  options: {
    preludeTimeoutMs?: number;
    defaultTimeoutMs?: number;
    skill?: ReturnType<typeof stalledSkillProvider>;
    diagnostics?: OrchestrationDiagnostics;
  } = {}
) {
  const general = answeringProvider();
  const registry = new AgentRegistry({ requirePolicy: true });
  registry.register(new ConversationalAssistant({ provider: general.provider }));

  const audit = auditLogger();
  const executor = {
    async execute(): Promise<never> {
      throw new Error("no tool may run in this test");
    },
  } as unknown as IToolExecutor;

  const orchestrator = new Orchestrator(registry, executor, audit.logger, {
    ...(options.preludeTimeoutMs !== undefined
      ? { preludeTimeoutMs: options.preludeTimeoutMs }
      : {}),
    ...(options.defaultTimeoutMs !== undefined
      ? { defaultTimeoutMs: options.defaultTimeoutMs }
      : {}),
    ...(options.skill ? { skillContext: options.skill.provider } : {}),
    ...(options.diagnostics ? { diagnostics: options.diagnostics } : {}),
  });

  return { orchestrator, general, audit };
}

function session(): SessionContext {
  return {
    auth: { userId: "user-p0", role: "member", email: "p0@example.com" },
    conversationId: "conv-p0",
    traceId: "00000000-0000-0000-0000-000000000070",
  };
}

describe("P0 — bounded chat turns", () => {
  it("a slow prelude degrades to an answer without retrieved context, and says so", async () => {
    const skill = stalledSkillProvider();
    const timedOut: Array<{ traceId: string; timeoutMs: number }> = [];

    const { orchestrator, general, audit } = build({
      preludeTimeoutMs: 250,
      defaultTimeoutMs: 5_000,
      skill,
      diagnostics: {
        preludeTimedOut(input) {
          timedOut.push(input);
        },
      },
    });

    const response = await orchestrator.process({ message: "hello" }, session());

    // Retrieval was NOT removed to make the turn fast: it was bounded, and the
    // turn continued with what the other two produced.
    expect(response.success).toBe(true);
    expect(response.data?.message).toBe("answered");
    expect(general.calls()).toBe(1);
    expect(skill.calls()).toBe(1);
    expect(timedOut).toEqual([
      { traceId: "00000000-0000-0000-0000-000000000070", conversationId: "conv-p0", timeoutMs: 250 },
    ]);
    // A degraded prelude is not a turn failure.
    expect(audit.entries.some((entry) => entry.result === "failure")).toBe(false);
  });

  it("a caller's signal stops the turn at its next checkpoint, not at the end of the answer", async () => {
    const skill = stalledSkillProvider();
    const { orchestrator, general, audit } = build({
      preludeTimeoutMs: 5_000,
      defaultTimeoutMs: 5_000,
      skill,
    });

    const controller = new AbortController();
    const turn = orchestrator.process({ message: "hello" }, session(), {
      signal: controller.signal,
    });

    // The turn is inside the stalled prelude; the caller stops it.
    setTimeout(() => controller.abort(), 10);

    await expect(turn).rejects.toMatchObject({ name: "AbortError" });

    // Cancellation is not a failure: no model call, no failure audit row.
    expect(general.calls()).toBe(0);
    expect(audit.entries.some((entry) => entry.result === "failure")).toBe(false);
  });

  it("the turn deadline is a CHAT_TIMEOUT answer, distinct from a cancellation", async () => {
    const skill = stalledSkillProvider();
    const failed: Array<{ errorClass: string; stage: string; aborted: boolean }> = [];

    const { orchestrator, general } = build({
      // The prelude consumes the whole turn, so the next checkpoint sees the
      // turn's own deadline expired.
      defaultTimeoutMs: 1_000,
      preludeTimeoutMs: 1_000,
      skill,
      diagnostics: {
        turnFailed(input) {
          failed.push({ errorClass: input.errorClass, stage: input.stage, aborted: input.aborted });
        },
      },
    });

    const response = await orchestrator.process({ message: "hello" }, session());

    // An answer, not a rejection: the server's deadline is reported as a typed
    // failure a client can retry, unlike a caller's abort.
    expect(response.success).toBe(false);
    expect(response.error?.code).toBe("CHAT_TIMEOUT");
    expect(general.calls()).toBe(0);
    expect(failed).toEqual([{ errorClass: "CHAT_TIMEOUT", stage: "prelude", aborted: false }]);
  });

  it("nothing continues in the background after a caller cancels", async () => {
    const skill = stalledSkillProvider();
    const { orchestrator, general, audit } = build({
      preludeTimeoutMs: 5_000,
      defaultTimeoutMs: 5_000,
      skill,
    });

    const controller = new AbortController();
    controller.abort(); // already cancelled before the turn starts
    await expect(
      orchestrator.process({ message: "hello" }, session(), { signal: controller.signal })
    ).rejects.toMatchObject({ name: "AbortError" });

    // A turn that was stopped before selection never selects, initialises or
    // retrieves; and nothing starts after a beat either.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(skill.calls()).toBe(0);
    expect(general.calls()).toBe(0);
    expect(audit.entries).toHaveLength(0);
  });
});

// n8n Phase B.2 — what is checked again between the approval and the send. The
// transport fake keeps the real one's contract: `beforeSend` is awaited
// immediately before dispatch, and if it throws nothing leaves.
import { describe, expect, it, vi } from "vitest";
import { type N8nTriggerOptions } from "../src/tools/n8n-tools.js";
import { preApprovedN8nTool } from "./helpers/preapproved-n8n.js";

const workflow = { id: "wf-1", userId: "u1", name: "W", webhookPath: "hook", isActive: true, createdAt: new Date(0) };

function setup(over: { canExecute?: () => Promise<boolean>; check?: () => Promise<any>; recheck?: () => Promise<any>; during?: () => void } = {}) {
  const sent: unknown[] = [];
  const provider = {
    triggerWorkflow: vi.fn(async (_path: string, payload: unknown, _correlation: unknown, options?: N8nTriggerOptions) => {
      over.during?.();
      try {
        await options?.beforeSend?.();
      } catch {
        throw Object.assign(new Error("n8n request was not sent"), { classified: { code: "INTERNAL_ERROR", sideEffectPossible: false } });
      }
      sent.push(payload);
      return { remoteExecutionId: null, responseSummary: null };
    }),
  };
  const repo = {
    findWorkflowForUser: vi.fn(async () => workflow),
    listRunKeys: async () => [],
    beginExecution: vi.fn(async () => ({ record: { id: "run-1", status: "TRIGGERED" }, created: true })),
    markTransmitting: vi.fn(async () => true),
    markTriggered: vi.fn(async () => true),
    markFailed: vi.fn(async () => true),
  };
  const ok = async () => ({ ok: true as const });
  const tool = preApprovedN8nTool(
    provider,
    repo as never,
    { hashPayload: () => "h", buildIdempotencyKey: () => "k" },
    undefined,
    { canExecute: over.canExecute ?? (async () => true) },
    { check: over.check ?? ok, recheck: over.recheck ?? ok }
  );
  const run = () => tool.execute({ workflowId: "wf-1", payload: { a: 1 } }, { userId: "u1", traceId: "t" } as never);
  return { run, sent, repo, provider };
}

describe("the final authorization boundary", () => {
  it("sends once when the permission and the workflow hold at both points", async () => {
    const { run, sent, repo } = setup();
    expect((await run()).success).toBe(true);
    expect(sent).toHaveLength(1);
    expect(repo.markTransmitting).toHaveBeenCalledTimes(1);
  });

  it("sends nothing when the grant is revoked after the first check, and records the run as never sent", async () => {
    let allowed = true;
    const { run, sent, repo } = setup({ canExecute: async () => allowed, during: () => (allowed = false) });
    const result = await run();
    expect(result.success).toBe(false);
    expect(result.error).toContain("not allowed to run");
    expect(result.error).toContain("Nothing was sent");
    expect(result.metadata?.outcome).not.toBe("unknown");
    expect(sent).toEqual([]);
    // Never marked as transmitted, so it is a retryable never-sent run.
    expect(repo.markTransmitting).not.toHaveBeenCalled();
    expect(repo.markFailed).toHaveBeenCalledWith("run-1", "INTERNAL_ERROR", expect.stringContaining("Nothing was sent"));
  });

  it("sends nothing when the permission cannot be read at the last moment", async () => {
    let calls = 0;
    const { run, sent } = setup({
      canExecute: async () => {
        if (++calls > 1) throw new Error("database SECRET");
        return true;
      },
    });
    const result = await run();
    expect(result.success).toBe(false);
    expect(result.error).not.toContain("SECRET");
    expect(sent).toEqual([]);
  });

  it("claims nothing when the workflow fails the first check", async () => {
    const { run, sent, repo, provider } = setup({ check: async () => ({ ok: false, reason: "This workflow changed in n8n." }) });
    expect((await run()).error).toBe("This workflow changed in n8n. Nothing was sent.");
    expect(repo.beginExecution).not.toHaveBeenCalled();
    expect(provider.triggerWorkflow).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it("sends nothing when the workflow stops being eligible before dispatch", async () => {
    const { run, sent } = setup({ recheck: async () => ({ ok: false, reason: "This workflow belongs to another connection." }) });
    expect((await run()).error).toBe("This workflow belongs to another connection. Nothing was sent.");
    expect(sent).toEqual([]);
  });

  it("refuses when the workflow check itself fails, saying nothing of why", async () => {
    const { run, repo } = setup({ check: async () => Promise.reject(new Error("SECRET")) });
    const result = await run();
    expect(result.success).toBe(false);
    expect(result.error).not.toContain("SECRET");
    expect(repo.beginExecution).not.toHaveBeenCalled();
  });
});

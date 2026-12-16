// ---------------------------------------------------------------------------
// n8n remediation, Phase A — the execution id cannot be lost by a production
// caller, and cannot settle a task it does not belong to.
//
//   1. STRUCTURE. The executor is byte-pinned, so the execution id reaches a tool
//      through two adapters. If a second ToolExecutor were ever constructed in
//      the API, or the container's one were not wrapped in both, a production
//      caller could bypass them and every run it started would store no id. This
//      pins that there is exactly one construction and that it is wrapped.
//   2. SETTLEMENT. A signed callback settles the task whose run carries the
//      callback's execution id, scoped to the run's owner, while RUNNING. An
//      orchestrator batch shares one id across its actions; no task is started
//      under a batch id (the task engine names its own, one per run), so a
//      callback for a chat batch moves no task, and one task's id moves only it.
// ---------------------------------------------------------------------------

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TaskService } from "../src/services/tasks/task-service.js";

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : path.endsWith(".ts") ? [path] : [];
  });
}

describe("the container is the only place a ToolExecutor is built, and it is wrapped", () => {
  const root = new URL("../src", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
  const constructions = sourceFiles(root).filter((file) => /new ToolExecutor\(/.test(readFileSync(file, "utf8")));

  it("builds exactly one executor in the API", () => {
    expect(constructions.map((f) => f.split("\\").join("/").split("/src/")[1])).toEqual(["services/container.ts"]);
  });

  it("wraps it in withToolExecutionId, over a registry wrapped in exposeToolExecutionId", () => {
    const source = readFileSync(constructions[0]!, "utf8");
    expect(source).toMatch(/withToolExecutionId\(\s*new ToolExecutor\(\s*exposeToolExecutionId\(/);
    expect(source.match(/new ToolExecutor\(/g)).toHaveLength(1);
  });

  it("hands that one executor to every service that executes tools", () => {
    const source = readFileSync(constructions[0]!, "utf8");
    expect(source).not.toMatch(/executor: new ToolExecutor/);
    expect(source).toMatch(/executor: toolExecutor/);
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
  return { service: new TaskService({ tasks: repo as never }), moved };
}

describe("settling by execution id", () => {
  const rows = () => [
    { id: "task-1", userId: "user-1", status: "RUNNING", executionId: "run-own-1", agentId: null },
    { id: "task-2", userId: "user-1", status: "RUNNING", executionId: "run-own-2", agentId: null },
    { id: "task-3", userId: "user-2", status: "RUNNING", executionId: "run-own-1", agentId: null },
  ];

  it("completes the one task that owns the id, and no other", async () => {
    const t = taskServiceOver(rows());
    await t.service.settleRunByExecution("user-1", "run-own-1", "COMPLETED");
    expect(t.moved).toEqual([{ id: "task-1", to: "COMPLETED" }]);
  });

  it("a chat batch's id belongs to no task, so a callback for it moves none", async () => {
    const t = taskServiceOver(rows());
    expect(await t.service.settleRunByExecution("user-1", "batch-shared-by-two-actions", "COMPLETED")).toBeNull();
    expect(t.moved).toEqual([]);
  });

  it("is scoped to the run's owner: the same id under another account is not touched", async () => {
    const t = taskServiceOver(rows());
    await t.service.settleRunByExecution("user-1", "run-own-1", "FAILED", "The workflow reported a failure.");
    expect(t.moved.map((m) => m.id)).toEqual(["task-1"]);
  });

  it("never moves a task that is not RUNNING", async () => {
    const t = taskServiceOver([{ id: "task-9", userId: "user-1", status: "COMPLETED", executionId: "run-own-9", agentId: null }]);
    expect(await t.service.settleRunByExecution("user-1", "run-own-9", "FAILED")).toBeNull();
    expect(t.moved).toEqual([]);
  });
});

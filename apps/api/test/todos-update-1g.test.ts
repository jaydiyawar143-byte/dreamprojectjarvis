// ---------------------------------------------------------------------------
// The to-do port's `update`, over the repository's owner-scoped `updateOwned`.
//
// The fake repository reproduces the guarantees of the real one that matter
// here — the user id is part of the match, JARVIS's own work is excluded when
// asked, and a ticked or unticked RUNNING task does not match — so the whole
// chain (tool -> port -> repository) is exercised, including the refusals.
// ---------------------------------------------------------------------------

import { describe, expect, it } from "vitest";
import { TasksUpdateTool, createAmbientTools } from "@jarvis/tools";
import { createTodosPort } from "../src/services/ambient-adapter.js";

type Row = {
  id: string;
  userId: string;
  title: string;
  description: string | null;
  dueAt: Date | null;
  priority: string;
  status: string;
  completedAt: Date | null;
  createdBy: string | null;
};

function fakeRepository(seed: Row[]) {
  const rows = seed.map((r) => ({ ...r }));
  const updates: Array<{ userId: string; taskId: string; input: Record<string, unknown>; options: unknown }> = [];
  return {
    rows,
    updates,
    failUpdate: false,
    async create() {
      throw new Error("unused");
    },
    async findOwned(userId: string, taskId: string) {
      return rows.find((r) => r.id === taskId && r.userId === userId) ?? null;
    },
    async updateOwned(
      userId: string,
      taskId: string,
      input: { title?: string; description?: string | null; dueAt?: Date | null; priority?: "LOW" | "NORMAL" | "HIGH"; completed?: boolean },
      options: { excludeCreatedBy?: string } = {}
    ) {
      updates.push({ userId, taskId, input: { ...input }, options });
      if (this.failUpdate) throw new Error("connect ECONNREFUSED 10.0.0.5:5432 postgres://user:pw@db");
      const row = rows.find(
        (r) =>
          r.id === taskId &&
          r.userId === userId &&
          (options.excludeCreatedBy === undefined || r.createdBy !== options.excludeCreatedBy) &&
          (input.completed === undefined || r.status !== "RUNNING")
      );
      if (!row) return null;
      if (input.title !== undefined) row.title = input.title;
      if (input.description !== undefined) row.description = input.description;
      if (input.dueAt !== undefined) row.dueAt = input.dueAt;
      if (input.priority !== undefined) row.priority = input.priority;
      if (input.completed !== undefined) {
        row.completedAt = input.completed ? new Date() : null;
        row.status = input.completed ? "COMPLETED" : "PENDING";
      }
      return row;
    },
  };
}

const todo = (over: Partial<Row> = {}): Row => ({
  id: "cmww0krdv000bys7cy1dksq4p",
  userId: "u1",
  title: "Finalize the seven social media draft captions",
  description: null,
  dueAt: null,
  priority: "HIGH",
  status: "PENDING",
  completedAt: null,
  createdBy: null,
  ...over,
});

const ctx = (userId = "u1") => ({ userId, traceId: "t" }) as never;

describe("createTodosPort.update", () => {
  it("passes only the given fields, and maps done to the repository's `completed`", async () => {
    const repo = fakeRepository([todo()]);
    const result = await createTodosPort(repo).update!("u1", "cmww0krdv000bys7cy1dksq4p", { done: true });

    expect(result).toEqual({ ok: true });
    expect(repo.updates[0]!.input).toEqual({ completed: true });
    expect(repo.rows[0]).toMatchObject({ status: "COMPLETED", title: "Finalize the seven social media draft captions", priority: "HIGH" });
  });

  it("converts the due date to a Date, and null clears it", async () => {
    const repo = fakeRepository([todo({ dueAt: new Date("2026-12-01T00:00:00.000Z") })]);
    const port = createTodosPort(repo);
    await port.update!("u1", "cmww0krdv000bys7cy1dksq4p", { dueAt: "2026-12-10T03:30:00.000Z" });
    expect(repo.rows[0]!.dueAt).toEqual(new Date("2026-12-10T03:30:00.000Z"));
    await port.update!("u1", "cmww0krdv000bys7cy1dksq4p", { dueAt: null });
    expect(repo.rows[0]!.dueAt).toBeNull();
  });

  it("always asks the repository to exclude JARVIS's own work", async () => {
    const repo = fakeRepository([todo()]);
    await createTodosPort(repo).update!("u1", "cmww0krdv000bys7cy1dksq4p", { title: "x" });
    expect(repo.updates[0]!.options).toEqual({ excludeCreatedBy: "jarvis" });
  });

  it("answers NOT_FOUND for another user's task, a missing one and JARVIS's own work alike", async () => {
    const repo = fakeRepository([todo({ userId: "u2" }), todo({ id: "work-1", createdBy: "jarvis" })]);
    const port = createTodosPort(repo);

    const theirs = await port.update!("u1", "cmww0krdv000bys7cy1dksq4p", { done: true });
    const missing = await port.update!("u1", "nope", { done: true });
    const work = await port.update!("u1", "work-1", { done: true });

    expect(theirs).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(missing).toEqual(theirs);
    expect(work).toEqual(theirs);
    expect(repo.rows.every((r) => r.status === "PENDING")).toBe(true);
  });

  it("does not tick or untick a RUNNING task", async () => {
    const repo = fakeRepository([todo({ status: "RUNNING" })]);
    const result = await createTodosPort(repo).update!("u1", "cmww0krdv000bys7cy1dksq4p", { done: true });
    expect(result).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(repo.rows[0]!.status).toBe("RUNNING");
  });

  it("a failing store is FAILED, and its words are not passed on", async () => {
    const repo = fakeRepository([todo()]);
    repo.failUpdate = true;
    const result = await createTodosPort(repo).update!("u1", "cmww0krdv000bys7cy1dksq4p", { done: true });
    expect(result).toMatchObject({ ok: false, code: "FAILED" });
    expect(JSON.stringify(result)).not.toContain("postgres://");
  });

  it("offers no update where the repository cannot", () => {
    const { updateOwned: _omitted, ...withoutUpdate } = fakeRepository([]);
    expect(createTodosPort(withoutUpdate as never).update).toBeUndefined();
  });
});

describe("tasks.update over the real port", () => {
  it("completes the task, reads it back, and leaves a second account's task alone", async () => {
    const repo = fakeRepository([todo(), todo({ id: "theirs", userId: "u2", title: "Their task" })]);
    const tool = new TasksUpdateTool(createTodosPort(repo) as never);

    const done = await tool.execute({ taskId: "cmww0krdv000bys7cy1dksq4p", done: true }, ctx());
    expect(done.success).toBe(true);
    expect((done.data as { verified: boolean; task: { status: string; done: boolean } }).task).toMatchObject({ status: "COMPLETED", done: true });
    expect((done.data as { verified: boolean }).verified).toBe(true);

    const stolen = await tool.execute({ taskId: "theirs", done: true, title: "hijacked" }, ctx());
    expect(stolen.success).toBe(false);
    expect(repo.rows.find((r) => r.id === "theirs")).toMatchObject({ title: "Their task", status: "PENDING", completedAt: null });
  });

  it("refuses to complete JARVIS's own work from the to-do surface", async () => {
    const repo = fakeRepository([todo({ id: "work-1", createdBy: "jarvis" })]);
    const result = await new TasksUpdateTool(createTodosPort(repo) as never).execute({ taskId: "work-1", done: true }, ctx());
    expect(result.success).toBe(false);
    expect(repo.rows[0]!.status).toBe("PENDING");
  });

  it("reports a failed write as a failure, not a success", async () => {
    const repo = fakeRepository([todo()]);
    repo.failUpdate = true;
    const result = await new TasksUpdateTool(createTodosPort(repo) as never).execute({ taskId: "cmww0krdv000bys7cy1dksq4p", done: true }, ctx());
    expect(result.success).toBe(false);
    expect(JSON.stringify(result)).not.toContain("postgres://");
  });
});

describe("registration", () => {
  const noop = {} as never;
  const tasks = { list: async () => ({ data: [], source: "x" }) } as never;

  it("tasks.create, tasks.update and tasks.list are all registered when the repository can update", () => {
    const ids = createAmbientTools(noop, noop, noop, noop, noop, tasks, createTodosPort(fakeRepository([]))).map((t) => t.id);
    expect(ids).toEqual(expect.arrayContaining(["tasks.list", "tasks.create", "tasks.update"]));
  });

  it("the container wires the repository, not a stub", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("../src/services/container.ts", import.meta.url), "utf8");
    expect(source).toContain("createTodosPort(todoRepository)");
    expect(source).toContain("const todoRepository = new PrismaTaskRepository(prisma)");
  });
});

// ---------------------------------------------------------------------------
// The to-do port behind `tasks.create`.
//
// It must write the row the Tasks widget shows (created_by NULL, so `tasks.list`
// — which excludes JARVIS's own work — can see it), carry the priority into the
// real `priority` column, and read the row back only for its owner.
// ---------------------------------------------------------------------------

import { describe, expect, it } from "vitest";
import { TasksCreateTool, createAmbientTools } from "@jarvis/tools";
import { createTodosPort, createTasksPort } from "../src/services/ambient-adapter.js";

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

function fakeRepository() {
  const rows: Row[] = [];
  const calls: Array<{ op: string; userId: string; input?: unknown }> = [];
  let n = 0;
  return {
    rows,
    calls,
    async create(userId: string, input: { title: string; description?: string | null; dueAt?: Date | null; priority?: "LOW" | "NORMAL" | "HIGH"; createdBy?: string | null }) {
      calls.push({ op: "create", userId, input });
      const row: Row = {
        id: `row-${++n}`,
        userId,
        title: input.title,
        description: input.description ?? null,
        dueAt: input.dueAt ?? null,
        priority: input.priority ?? "NORMAL",
        status: "PENDING",
        completedAt: null,
        createdBy: input.createdBy ?? null,
      };
      rows.push(row);
      return row;
    },
    async findOwned(userId: string, taskId: string) {
      calls.push({ op: "findOwned", userId });
      return rows.find((r) => r.id === taskId && r.userId === userId) ?? null;
    },
    async list(userId: string, options: { excludeCreatedBy?: string }) {
      return rows.filter((r) => r.userId === userId && (options.excludeCreatedBy === undefined || r.createdBy !== options.excludeCreatedBy));
    },
  };
}

describe("createTodosPort", () => {
  it("writes the priority to the priority field, as the user's own to-do (created_by NULL)", async () => {
    const repo = fakeRepository();
    const result = await createTodosPort(repo).create("u1", { title: "Pay rent", description: null, priority: "HIGH", dueAt: null });

    expect(result).toEqual({ ok: true, id: "row-1" });
    expect(repo.rows[0]).toMatchObject({ title: "Pay rent", priority: "HIGH", status: "PENDING", createdBy: null, userId: "u1" });
  });

  it("converts the due date to a Date", async () => {
    const repo = fakeRepository();
    await createTodosPort(repo).create("u1", { title: "x", description: null, priority: "NORMAL", dueAt: "2026-12-01T03:30:00.000Z" });
    expect(repo.rows[0]!.dueAt).toEqual(new Date("2026-12-01T03:30:00.000Z"));
  });

  it("reads a row back only for its owner", async () => {
    const repo = fakeRepository();
    const port = createTodosPort(repo);
    const created = await port.create("u1", { title: "mine", description: null, priority: "HIGH", dueAt: null });
    if (!created.ok) throw new Error("setup");

    expect(await port.get("u1", created.id)).toMatchObject({ id: created.id, title: "mine", priority: "HIGH", status: "PENDING", done: false });
    expect(await port.get("u2", created.id)).toBeNull();
    expect(repo.calls.filter((c) => c.op === "findOwned").map((c) => c.userId)).toEqual(["u1", "u2"]);
  });

  it("a failing store is a refusal that does not leak the database's words", async () => {
    const repo = fakeRepository();
    repo.create = async () => {
      throw new Error("connect ECONNREFUSED 10.0.0.5:5432 postgres://user:pw@db");
    };
    const result = await createTodosPort(repo).create("u1", { title: "x", description: null, priority: "NORMAL", dueAt: null });
    expect(result).toEqual({ ok: false, reason: "The to-do could not be saved. Nothing was created." });
  });

  it("what tasks.create stores is what tasks.list then shows", async () => {
    const repo = fakeRepository();
    const tool = new TasksCreateTool(createTodosPort(repo));
    await tool.execute({ title: "Call the printer", priority: "HIGH" }, { userId: "u1" } as never);

    // `tasks.list` excludes JARVIS's own work; a to-do must not be excluded with it.
    const listed = await createTasksPort({ list: async (userId, options) => repo.list(userId, options).then((rows) => rows.map((r) => ({ ...r }))) }).list("u1", { includeCompleted: false });
    expect(listed.data!.map((t) => ({ title: t.title, priority: t.priority }))).toEqual([{ title: "Call the printer", priority: "HIGH" }]);
  });
});

describe("registration", () => {
  const noop = {} as never;

  it("registers tasks.create only where a to-do port exists", () => {
    const without = createAmbientTools(noop, noop, noop, noop, noop, { list: async () => ({ data: [], source: "x" }) } as never);
    expect(without.map((t) => t.id)).not.toContain("tasks.create");

    const withPort = createAmbientTools(noop, noop, noop, noop, noop, { list: async () => ({ data: [], source: "x" }) } as never, createTodosPort(fakeRepository()));
    expect(withPort.map((t) => t.id)).toContain("tasks.create");
    expect(withPort.map((t) => t.id)).toContain("tasks.list");
  });
});

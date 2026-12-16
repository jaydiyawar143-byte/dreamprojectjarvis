// ---------------------------------------------------------------------------
// tasks.update — complete, reopen or edit a to-do on the user's own list.
//
// The port here mimics what the real store guarantees: every read and write is
// scoped to the user in the query, and a row that is not the caller's answers
// exactly as a row that does not exist. The cases are the ones the feature must
// get right: the right fields change and no others, another account's task is
// untouched, and a change that cannot be confirmed by reading it back is never
// reported as done.
// ---------------------------------------------------------------------------

import { describe, expect, it } from "vitest";
import { TasksUpdateTool, createAmbientTools, type TodoChanges, type TodoPort, type TodoView } from "../src/tools/ambient-tools.js";

type Row = TodoView & { userId: string; createdBy: string | null };

interface Behaviour {
  /** `update` reports a database failure. */
  failUpdate?: boolean | "throw";
  /** `get` returns null after the update has been applied. */
  loseReadBack?: boolean;
  /** The store applies something other than what was asked. */
  mismatch?: (row: Row) => void;
  /** `get` itself throws. */
  failGet?: boolean;
}

function store(initial: Row[], behaviour: Behaviour = {}) {
  const rows = initial.map((r) => ({ ...r }));
  const writes: Array<{ userId: string; id: string; changes: TodoChanges }> = [];
  let applied = false;
  const port: TodoPort & Required<Pick<TodoPort, "update">> = {
    async create() {
      return { ok: false, reason: "unused" };
    },
    async get(userId, id) {
      if (behaviour.failGet) throw new Error("db down");
      if (applied && behaviour.loseReadBack) return null;
      const row = rows.find((r) => r.id === id && r.userId === userId);
      if (!row) return null;
      const { userId: _u, createdBy: _c, ...view } = row;
      return { ...view };
    },
    async update(userId, id, changes) {
      writes.push({ userId, id, changes: { ...changes } });
      if (behaviour.failUpdate === "throw") throw new Error("postgres://secret@host unreachable");
      if (behaviour.failUpdate) return { ok: false, code: "FAILED", reason: "The to-do could not be updated. Nothing was confirmed as changed." };
      const row = rows.find((r) => r.id === id && r.userId === userId && r.createdBy !== "jarvis");
      if (!row) return { ok: false, code: "NOT_FOUND", reason: "No such to-do." };
      if (changes.title !== undefined) row.title = changes.title;
      if (changes.description !== undefined) row.description = changes.description;
      if (changes.priority !== undefined) row.priority = changes.priority;
      if (changes.dueAt !== undefined) row.dueAt = changes.dueAt;
      if (changes.done !== undefined) {
        row.done = changes.done;
        row.status = changes.done ? "COMPLETED" : "PENDING";
      }
      behaviour.mismatch?.(row);
      applied = true;
      return { ok: true };
    },
  };
  return { port, rows, writes };
}

const todo = (over: Partial<Row> = {}): Row => ({
  id: "task-a",
  userId: "user-1",
  createdBy: null,
  title: "Finalize the seven social media draft captions",
  description: "Seven captions for the December posts",
  priority: "HIGH",
  status: "PENDING",
  dueAt: "2026-12-05T04:30:00.000Z",
  done: false,
  ...over,
});

const ctx = (userId = "user-1") => ({ userId, traceId: "t" }) as never;
const codeOf = (r: { metadata?: Record<string, unknown> }) => r.metadata?.code;

describe("tasks.update — what it is", () => {
  it("is a LOW_IMPACT own-store write with no approval, and takes no user id", () => {
    const tool = new TasksUpdateTool(store([]).port);
    expect(tool.id).toBe("tasks.update");
    expect(tool.risk).toBe("LOW_IMPACT");
    expect(tool.requiresApproval).toBe(false);
    expect(tool.requiredPermissions).toEqual(["read", "write"]);
    expect(tool.parameters.map((p) => p.name)).toEqual(["taskId", "done", "title", "description", "priority", "dueAt"]);
    expect(tool.parameters.find((p) => p.name === "taskId")!.required).toBe(true);
    expect(tool.description).toMatch(/NOT for work JARVIS itself carries out \(task\.updateStatus\)/);
    expect(tool.description).toMatch(/never use the title as the id/);
  });
});

describe("tasks.update — changing a to-do", () => {
  it("1. completes an existing task, and returns what was read back", async () => {
    const { port, rows } = store([todo()]);
    const result = await new TasksUpdateTool(port).execute({ taskId: "task-a", done: true }, ctx());

    expect(result.success).toBe(true);
    const data = result.data as { verified: boolean; updated: string[]; task: TodoView };
    expect(data.verified).toBe(true);
    expect(data.updated).toEqual(["done"]);
    expect(data.task).toMatchObject({ id: "task-a", done: true, status: "COMPLETED" });
    expect(rows[0]!.done).toBe(true);
  });

  it("2. reopens a completed task", async () => {
    const { port } = store([todo({ done: true, status: "COMPLETED" })]);
    const result = await new TasksUpdateTool(port).execute({ taskId: "task-a", done: false }, ctx());

    expect(result.success).toBe(true);
    expect((result.data as { task: TodoView }).task).toMatchObject({ done: false, status: "PENDING" });
  });

  it("3. updates the title and description", async () => {
    const { port } = store([todo()]);
    const result = await new TasksUpdateTool(port).execute({ taskId: "task-a", title: "  Final captions  ", description: "Done by Friday" }, ctx());

    expect(result.success).toBe(true);
    expect((result.data as { task: TodoView }).task).toMatchObject({ title: "Final captions", description: "Done by Friday" });
  });

  it("clears a description only when given an empty string", async () => {
    const { port } = store([todo()]);
    const result = await new TasksUpdateTool(port).execute({ taskId: "task-a", description: "" }, ctx());
    expect((result.data as { task: TodoView }).task.description).toBeNull();
  });

  it("4. updates the priority, in any case", async () => {
    const { port } = store([todo({ priority: "HIGH" })]);
    const result = await new TasksUpdateTool(port).execute({ taskId: "task-a", priority: "low" }, ctx());

    expect(result.success).toBe(true);
    expect((result.data as { task: TodoView }).task.priority).toBe("LOW");
  });

  it("5. updates the due date, and clears it with an empty string", async () => {
    const { port, writes } = store([todo()]);
    const tool = new TasksUpdateTool(port);

    const moved = await tool.execute({ taskId: "task-a", dueAt: "2026-12-10T09:00:00+05:30" }, ctx());
    expect(moved.success).toBe(true);
    expect((moved.data as { task: TodoView }).task.dueAt).toBe("2026-12-10T03:30:00.000Z");
    expect(writes[0]!.changes.dueAt).toBe("2026-12-10T03:30:00.000Z");

    const cleared = await tool.execute({ taskId: "task-a", dueAt: "" }, ctx());
    expect(cleared.success).toBe(true);
    expect((cleared.data as { task: TodoView }).task.dueAt).toBeNull();
  });

  it("changes several fields in one call", async () => {
    const { port } = store([todo()]);
    const result = await new TasksUpdateTool(port).execute({ taskId: "task-a", done: true, priority: "NORMAL", title: "Captions finalized" }, ctx());
    expect(result.success).toBe(true);
    expect((result.data as { updated: string[] }).updated.sort()).toEqual(["done", "priority", "title"]);
  });

  it("11. leaves every field that was not given exactly as it was", async () => {
    const original = todo();
    const { port, rows, writes } = store([original]);
    await new TasksUpdateTool(port).execute({ taskId: "task-a", done: true }, ctx());

    expect(writes[0]!.changes).toEqual({ done: true }); // nothing else was even sent
    expect(rows[0]).toMatchObject({
      title: original.title,
      description: original.description,
      priority: original.priority,
      dueAt: original.dueAt,
    });
  });

  it("treats a null as 'not sent', never as 'clear it'", async () => {
    const { port, rows, writes } = store([todo()]);
    await new TasksUpdateTool(port).execute({ taskId: "task-a", done: true, dueAt: null, description: null, priority: null, title: null }, ctx());

    expect(writes[0]!.changes).toEqual({ done: true });
    expect(rows[0]!.dueAt).not.toBeNull();
    expect(rows[0]!.description).not.toBeNull();
  });
});

describe("tasks.update — input it refuses", () => {
  it("6. rejects an invalid priority and writes nothing", async () => {
    const { port, writes } = store([todo()]);
    const result = await new TasksUpdateTool(port).execute({ taskId: "task-a", priority: "URGENT" }, ctx());

    expect(result.success).toBe(false);
    expect(codeOf(result)).toBe("INVALID_INPUT");
    expect(result.error).toMatch(/LOW, NORMAL or HIGH/);
    expect(writes).toHaveLength(0);
  });

  it("7. rejects a missing task id, and an id that is really a title", async () => {
    const { port, writes } = store([todo()]);
    const tool = new TasksUpdateTool(port);

    for (const params of [{ done: true }, { taskId: "", done: true }, { taskId: "   ", done: true }, { taskId: 42, done: true }]) {
      const result = await tool.execute(params, ctx());
      expect(result.success, JSON.stringify(params)).toBe(false);
      expect(codeOf(result)).toBe("INVALID_INPUT");
    }
    const title = await tool.execute({ taskId: "Finalize the seven social media draft captions", done: true }, ctx());
    expect(title.success).toBe(false);
    expect(title.error).toMatch(/not a valid to-do id/);
    expect(writes).toHaveLength(0);
  });

  it("12. rejects an empty update, including one made only of nulls", async () => {
    const { port, writes } = store([todo()]);
    const tool = new TasksUpdateTool(port);

    for (const params of [{ taskId: "task-a" }, { taskId: "task-a", title: null, done: null }]) {
      const result = await tool.execute(params, ctx());
      expect(result.success).toBe(false);
      expect(codeOf(result)).toBe("INVALID_INPUT");
      expect(result.error).toMatch(/Nothing to update/);
    }
    expect(writes).toHaveLength(0);
  });

  it.each([
    [{ done: "yes" }, /done must be true/],
    [{ title: "" }, /cannot be empty/],
    [{ title: "x".repeat(201) }, /at most 200/],
    [{ description: 7 }, /must be text/],
    [{ dueAt: "2026-12-01T09:00:00" }, /with an offset/],
    [{ dueAt: "tomorrow" }, /with an offset/],
    [{ dueAt: 12345 }, /ISO 8601/],
  ])("rejects an invalid field value %j", async (extra, message) => {
    const { port, writes } = store([todo()]);
    const result = await new TasksUpdateTool(port).execute({ taskId: "task-a", ...extra }, ctx());
    expect(result.success).toBe(false);
    expect(codeOf(result)).toBe("INVALID_INPUT");
    expect(result.error).toMatch(message);
    expect(writes).toHaveLength(0);
  });
});

describe("tasks.update — ownership", () => {
  it("8. a task that does not exist is NOT_FOUND, and nothing is written", async () => {
    const { port, writes } = store([todo()]);
    const result = await new TasksUpdateTool(port).execute({ taskId: "no-such-task", done: true }, ctx());

    expect(result.success).toBe(false);
    expect(codeOf(result)).toBe("NOT_FOUND");
    expect(writes).toHaveLength(0);
  });

  it("9. another user's task is refused with the SAME answer as a task that does not exist", async () => {
    const { port, writes } = store([todo({ userId: "user-2" })]);
    const tool = new TasksUpdateTool(port);

    const theirs = await tool.execute({ taskId: "task-a", done: true }, ctx("user-1"));
    const missing = await tool.execute({ taskId: "task-zzz", done: true }, ctx("user-1"));

    expect(theirs.success).toBe(false);
    expect(codeOf(theirs)).toBe("NOT_FOUND");
    expect(theirs.error).toBe(missing.error);
    expect(writes).toHaveLength(0); // refused before any write was attempted
  });

  it("10. another user's task is left unchanged", async () => {
    const { port, rows } = store([todo({ userId: "user-2" })]);
    await new TasksUpdateTool(port).execute({ taskId: "task-a", done: true, title: "hijacked", priority: "LOW" }, ctx("user-1"));

    expect(rows[0]).toMatchObject({ title: "Finalize the seven social media draft captions", priority: "HIGH", done: false, status: "PENDING" });
  });

  it("always acts for the authenticated caller, whatever a model puts in the parameters", async () => {
    const { port, writes } = store([todo({ userId: "user-2" }), todo({ id: "task-b", userId: "session-user" })]);
    const tool = new TasksUpdateTool(port);

    // Naming the owner of task-a changes nothing: the caller is the session's.
    const stolen = await tool.execute({ taskId: "task-a", done: true, userId: "user-2", owner: "user-2" }, ctx("session-user"));
    expect(stolen.success).toBe(false);

    const own = await tool.execute({ taskId: "task-b", done: true, userId: "user-2" }, ctx("session-user"));
    expect(own.success).toBe(true);
    expect(writes.every((w) => w.userId === "session-user")).toBe(true);
  });

  it("requires an authenticated caller", async () => {
    const { port, writes } = store([todo()]);
    for (const userId of ["", "   ", undefined]) {
      const result = await new TasksUpdateTool(port).execute({ taskId: "task-a", done: true }, { userId, traceId: "t" } as never);
      expect(result.success).toBe(false);
      expect(codeOf(result)).toBe("UNAUTHENTICATED");
    }
    expect(writes).toHaveLength(0);
  });

  it("will not change JARVIS's own work, which the store reports as not found", async () => {
    const { port, rows } = store([todo({ createdBy: "jarvis" })]);
    const result = await new TasksUpdateTool(port).execute({ taskId: "task-a", done: true }, ctx());

    expect(result.success).toBe(false);
    expect(codeOf(result)).toBe("NOT_FOUND");
    expect(rows[0]!.done).toBe(false);
  });
});

describe("tasks.update — failure and verification", () => {
  it("13. a database update failure is UPDATE_FAILED, not a success, and the database's words are not shown", async () => {
    for (const failUpdate of [true, "throw"] as const) {
      const { port } = store([todo()], { failUpdate });
      const result = await new TasksUpdateTool(port).execute({ taskId: "task-a", done: true }, ctx());

      expect(result.success).toBe(false);
      expect(codeOf(result)).toBe("UPDATE_FAILED");
      expect(JSON.stringify(result)).not.toContain("postgres://");
      expect((result as { data?: unknown }).data).toBeUndefined();
    }
  });

  it("a lookup that fails before the write is UPDATE_FAILED and writes nothing", async () => {
    const { port, writes } = store([todo()], { failGet: true });
    const result = await new TasksUpdateTool(port).execute({ taskId: "task-a", done: true }, ctx());
    expect(result.success).toBe(false);
    expect(codeOf(result)).toBe("UPDATE_FAILED");
    expect(writes).toHaveLength(0);
  });

  it("14. a read-back that cannot find the task is NOT_VERIFIED — never reported as done", async () => {
    const { port } = store([todo()], { loseReadBack: true });
    const result = await new TasksUpdateTool(port).execute({ taskId: "task-a", done: true }, ctx());

    expect(result.success).toBe(false);
    expect(codeOf(result)).toBe("NOT_VERIFIED");
    expect(result.error).toMatch(/did not confirm/);
    expect(result.error).toMatch(/Do not tell the user it was changed/);
  });

  it("15. a read-back that does not match the request is NOT_VERIFIED, and says what is stored", async () => {
    const { port } = store([todo()], { mismatch: (row) => (row.priority = "NORMAL") });
    const result = await new TasksUpdateTool(port).execute({ taskId: "task-a", priority: "LOW" }, ctx());

    expect(result.success).toBe(false);
    expect(codeOf(result)).toBe("NOT_VERIFIED");
    expect(result.error).toMatch(/priority/);
    expect(result.error).toMatch(/priority NORMAL/);
  });

  it("a field that changed although nobody asked is NOT_VERIFIED too", async () => {
    const { port } = store([todo()], { mismatch: (row) => (row.title = "Something else") });
    const result = await new TasksUpdateTool(port).execute({ taskId: "task-a", done: true }, ctx());

    expect(result.success).toBe(false);
    expect(codeOf(result)).toBe("NOT_VERIFIED");
    expect(result.error).toMatch(/title \(not requested\)/);
  });

  it("completing is not confirmed unless the status says completed as well as the flag", async () => {
    const { port } = store([todo()], { mismatch: (row) => (row.status = "PENDING") });
    const result = await new TasksUpdateTool(port).execute({ taskId: "task-a", done: true }, ctx());
    expect(result.success).toBe(false);
    expect(codeOf(result)).toBe("NOT_VERIFIED");
  });
});

describe("registration", () => {
  const noop = {} as never;
  const tasks = { list: async () => ({ data: [], source: "x" }) } as never;

  it("registers tasks.update only where the port can update", () => {
    const { port } = store([]);
    const { update: _omitted, ...readWriteOnly } = port;

    const ids = (todos?: TodoPort) => createAmbientTools(noop, noop, noop, noop, noop, tasks, todos).map((t) => t.id);
    expect(ids()).not.toContain("tasks.update");
    expect(ids(readWriteOnly as TodoPort)).toContain("tasks.create");
    expect(ids(readWriteOnly as TodoPort)).not.toContain("tasks.update");
    expect(ids(port)).toEqual(expect.arrayContaining(["tasks.list", "tasks.create", "tasks.update"]));
  });
});

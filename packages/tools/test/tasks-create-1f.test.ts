// ---------------------------------------------------------------------------
// tasks.create — a to-do on the user's own list.
//
// THE DEFECT. Asked for three HIGH-priority tasks, the model called
// `marketing.content.update` three times — with `status: "HIGH"`, and with task
// titles as `contentId` — because no tool it held could create a to-do. These
// tests pin the tool that now can: the priority goes in the priority field,
// the result is what was READ BACK from the store, a failure is never a
// success, and nothing here can name another user or a content item.
// ---------------------------------------------------------------------------

import { describe, expect, it } from "vitest";
import { TasksCreateTool, type TodoPort, type TodoView } from "../src/tools/ambient-tools.js";
import { MarketingContentUpdateTool } from "../src/tools/marketing-tools.js";

type Row = TodoView & { userId: string };

function memoryPort(options: { failCreate?: boolean; loseRows?: boolean; corruptPriority?: boolean } = {}) {
  const rows: Row[] = [];
  const created: Array<{ userId: string; input: Record<string, unknown> }> = [];
  let n = 0;
  const port: TodoPort = {
    async create(userId, input) {
      created.push({ userId, input: { ...input } });
      if (options.failCreate) return { ok: false, reason: "The to-do could not be saved. Nothing was created." };
      const id = `task-${++n}`;
      rows.push({
        id,
        userId,
        title: input.title,
        description: input.description,
        priority: options.corruptPriority ? "NORMAL" : input.priority,
        status: "PENDING",
        dueAt: input.dueAt,
        done: false,
      });
      return { ok: true, id };
    },
    async get(userId, id) {
      if (options.loseRows) return null;
      const row = rows.find((r) => r.id === id && r.userId === userId);
      if (!row) return null;
      const { userId: _owner, ...view } = row;
      return view;
    },
  };
  return { port, rows, created };
}

const ctx = (userId = "user-1") => ({ userId, traceId: "t" }) as never;

describe("tasks.create", () => {
  it("is a LOW_IMPACT own-store write with no approval, and takes no user id or content id", () => {
    const tool = new TasksCreateTool(memoryPort().port);
    expect(tool.id).toBe("tasks.create");
    expect(tool.risk).toBe("LOW_IMPACT");
    expect(tool.requiresApproval).toBe(false);
    expect(tool.requiredPermissions).toEqual(["read", "write"]);
    const names = tool.parameters.map((p) => p.name);
    expect(names).toEqual(["title", "description", "priority", "dueAt"]);
    expect(names).not.toContain("userId");
    expect(names).not.toContain("contentId");
  });

  it("maps HIGH to the priority field and returns the stored id, priority and status", async () => {
    const { port, rows } = memoryPort();
    const result = await new TasksCreateTool(port).execute({ title: "Write Instagram captions", priority: "HIGH" }, ctx());

    expect(result.success).toBe(true);
    const data = result.data as { verified: boolean; task: TodoView };
    expect(data.verified).toBe(true);
    expect(data.task).toMatchObject({ id: "task-1", title: "Write Instagram captions", priority: "HIGH", status: "PENDING" });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.priority).toBe("HIGH");
  });

  it("accepts the priority in any case, and defaults to NORMAL when none is given", async () => {
    const { port, created } = memoryPort();
    const tool = new TasksCreateTool(port);
    await tool.execute({ title: "a", priority: "high" }, ctx());
    await tool.execute({ title: "b" }, ctx());
    expect(created.map((c) => c.input.priority)).toEqual(["HIGH", "NORMAL"]);
  });

  it("refuses a priority that is not LOW, NORMAL or HIGH instead of storing something else", async () => {
    const { port, created } = memoryPort();
    const result = await new TasksCreateTool(port).execute({ title: "a", priority: "URGENT" }, ctx());
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/LOW, NORMAL or HIGH/);
    expect(created).toHaveLength(0);
  });

  it("never lets a task title become a content id, or a priority become a status", async () => {
    const { port, created } = memoryPort();
    // The shape of the observed failure, sent to the right tool.
    await new TasksCreateTool(port).execute(
      { title: "Write Instagram captions", contentId: "Write Instagram captions", status: "HIGH", priority: "HIGH" },
      ctx()
    );
    expect(Object.keys(created[0]!.input).sort()).toEqual(["description", "dueAt", "priority", "title"]);
    expect(created[0]!.input).toMatchObject({ title: "Write Instagram captions", priority: "HIGH" });
  });

  it("always acts for the authenticated caller, whatever a model puts in the parameters", async () => {
    const { port, created, rows } = memoryPort();
    await new TasksCreateTool(port).execute({ title: "a", userId: "attacker", owner: "attacker" }, ctx("session-user"));
    expect(created[0]!.userId).toBe("session-user");
    expect(rows[0]!.userId).toBe("session-user");
  });

  it("a failed creation is a failure: no task, no success", async () => {
    const { port } = memoryPort({ failCreate: true });
    const result = await new TasksCreateTool(port).execute({ title: "a", priority: "HIGH" }, ctx());
    expect(result.success).toBe(false);
    expect(result.data).toBeUndefined();
    expect(result.error).toMatch(/Nothing was created/);
  });

  it("a port that throws is a failure, and its message is not shown", async () => {
    const port: TodoPort = {
      async create() {
        throw new Error("connection string postgres://user:pw@host");
      },
      async get() {
        return null;
      },
    };
    const result = await new TasksCreateTool(port).execute({ title: "a" }, ctx());
    expect(result.success).toBe(false);
    expect(JSON.stringify(result)).not.toContain("postgres://");
  });

  it("does not call a write confirmed when the read-back does not find it", async () => {
    const { port } = memoryPort({ loseRows: true });
    const result = await new TasksCreateTool(port).execute({ title: "a", priority: "HIGH" }, ctx());
    const data = result.data as { verified: boolean; taskId: string; note: string };
    expect(data.verified).toBe(false);
    expect(data.taskId).toBe("task-1");
    expect(data.note).toMatch(/could not be verified|did not confirm/);
    expect((result.data as Record<string, unknown>).task).toBeUndefined();
  });

  it("reports what is STORED when it differs from what was asked", async () => {
    const { port } = memoryPort({ corruptPriority: true });
    const result = await new TasksCreateTool(port).execute({ title: "a", priority: "HIGH" }, ctx());
    const data = result.data as { verified: boolean; task: TodoView; note: string };
    expect(data.verified).toBe(false);
    expect(data.task.priority).toBe("NORMAL");
    expect(data.note).toMatch(/Report what is stored/);
  });

  it("rejects a title that is empty or too long, and a due date without an offset", async () => {
    const { port, created } = memoryPort();
    const tool = new TasksCreateTool(port);
    expect((await tool.execute({ title: "   " }, ctx())).success).toBe(false);
    expect((await tool.execute({ title: "x".repeat(201) }, ctx())).success).toBe(false);
    expect((await tool.execute({ title: "a", dueAt: "2026-12-01T09:00:00" }, ctx())).success).toBe(false);
    expect((await tool.execute({ title: "a", dueAt: "tomorrow" }, ctx())).success).toBe(false);
    expect(created).toHaveLength(0);
    expect((await tool.execute({ title: "a", dueAt: "2026-12-01T09:00:00+05:30" }, ctx())).success).toBe(true);
    expect(created[0]!.input.dueAt).toBe("2026-12-01T03:30:00.000Z");
  });

  it("has NO duplicate prevention, and says so: the same title twice stores two to-dos", async () => {
    const { port, rows } = memoryPort();
    const tool = new TasksCreateTool(port);
    const first = await tool.execute({ title: "Pay rent", priority: "HIGH" }, ctx());
    const second = await tool.execute({ title: "Pay rent", priority: "HIGH" }, ctx());
    expect(first.success && second.success).toBe(true);
    expect(rows.map((r) => r.id)).toEqual(["task-1", "task-2"]);
    expect(tool.description).toMatch(/no duplicate check/i);
  });

  it("points a model at the right tool in each direction", () => {
    const tool = new TasksCreateTool(memoryPort().port);
    expect(tool.description).toMatch(/NOT for work JARVIS itself should carry out \(task\.create\)/);
    expect(tool.description).toMatch(/title is never a content id/);

    const update = new MarketingContentUpdateTool({} as never);
    expect(update.description).toMatch(/NOT for tasks, to-dos or reminders \(use tasks\.create/);
    expect(update.description).toMatch(/never a title/);
    expect(update.parameters.find((p) => p.name === "status")!.description).toMatch(/Never a priority such as HIGH/);
  });
});

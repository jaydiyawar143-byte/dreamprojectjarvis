// ---------------------------------------------------------------------------
// A3 rounds 3 and 4 — a waiting n8n run is exclusive in its conversation. The
// real PrismaApprovalRepository over a stubbed client whose "advisory lock" is
// held to the end of the transaction that took it, as PostgreSQL's is. This
// proves the repository asks for the lock and looks only under it. It is NOT a
// PostgreSQL test: the lock itself is stood in for.
// ---------------------------------------------------------------------------

import { describe, it, expect } from "vitest";
import { N8nApprovalAlreadyWaitingError, computeParamsHash } from "@jarvis/core";
import { PrismaApprovalRepository } from "../src/repositories/approval-repository.js";

type Row = Record<string, any>;

function stub() {
  const rows: Row[] = [];
  const locks = new Map<string, Promise<void>>();
  const statements: string[] = [];
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

  const isWaiting = (row: Row, where: Row) =>
    row.conversationId === where.conversationId &&
    row.userId === where.userId &&
    (where.toolId === undefined || row.toolId === where.toolId) &&
    row.expiresAt > where.expiresAt.gt &&
    (row.status === "PENDING" || (row.status === "APPROVED" && row.tenantId && row.decidedById && row.decidedById !== where.userId));

  const approval = {
    create: async ({ data }: { data: Row }) => {
      await tick();
      statements.push("insert");
      const row = { id: `a${rows.length + 1}`, createdAt: new Date(), resolvedAt: null, decidedById: null, ...data };
      rows.push(row);
      return row;
    },
    count: async ({ where }: { where: Row }) => {
      await tick();
      statements.push("count");
      return rows.filter((row) => isWaiting(row, where)).length;
    },
  };
  const prisma = {
    n8nWorkflow: { findFirst: async () => null },
    approval,
    $transaction: async <T>(work: (tx: unknown) => Promise<T>): Promise<T> => {
      const held: Array<() => void> = [];
      const tx = {
        approval,
        $executeRaw: async (strings: TemplateStringsArray, key: string) => {
          expect(strings.join("?")).toContain("pg_advisory_xact_lock");
          const before = locks.get(key) ?? Promise.resolve();
          let release!: () => void;
          locks.set(key, before.then(() => new Promise<void>((resolve) => (release = resolve))));
          await before;
          await tick();
          statements.push(`lock ${key}`);
          held.push(() => release());
          return 1;
        },
      };
      try {
        return await work(tx);
      } finally {
        held.forEach((release) => release());
      }
    },
  };
  return { repo: new PrismaApprovalRepository(prisma as never), rows, statements };
}

const request = (over: Row = {}) => ({
  userId: "u",
  conversationId: "c1",
  toolId: "n8n.trigger",
  action: "n8n.trigger",
  params: { workflowId: "wf-1" },
  paramsHash: computeParamsHash({ workflowId: "wf-1" }),
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  ...over,
});

describe("A3 — one waiting n8n run per conversation", () => {
  it("creates exactly one of many requested at once, and refuses the rest", async () => {
    const { repo, rows } = stub();
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => repo.create(request())));

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const result of results) {
      if (result.status === "rejected") expect(result.reason).toBeInstanceOf(N8nApprovalAlreadyWaitingError);
    }
    expect(rows).toHaveLength(1);
  });

  it("looks and inserts only under the conversation's lock", async () => {
    const { repo, statements } = stub();
    await repo.create(request());
    expect(statements).toEqual(["lock approval-conversation:u:c1", "count", "count", "insert"]);
    statements.length = 0;
    // Every approval of a conversation takes the same lock, so none can slip in.
    await repo.create(request({ conversationId: "c2", toolId: "whatsapp.send" }));
    expect(statements).toEqual(["lock approval-conversation:u:c2", "count", "insert"]);
  });

  it("refuses a second while the first waits, leaving the first as it was", async () => {
    const { repo, rows } = stub();
    await repo.create(request());
    const before = { ...rows[0] };
    await expect(repo.create(request({ params: { workflowId: "wf-2" } }))).rejects.toThrow(N8nApprovalAlreadyWaitingError);
    expect(rows).toEqual([before]);
  });

  it.each([
    ["rejected", { status: "REJECTED" }],
    ["consumed", { status: "CONSUMED" }],
    ["confirmed by its requester", { status: "APPROVED" }],
    ["expired", { expiresAt: new Date(Date.now() - 1) }],
  ])("allows another once the first is %s", async (_label, change) => {
    const { repo, rows } = stub();
    await repo.create(request());
    Object.assign(rows[0]!, change);
    await expect(repo.create(request())).resolves.toBeDefined();
  });

  it("still counts one that another person approved and the requester has not run", async () => {
    const { repo, rows } = stub();
    await repo.create(request());
    Object.assign(rows[0]!, { status: "APPROVED", tenantId: "org", decidedById: "someone-else" });
    await expect(repo.create(request())).rejects.toThrow(N8nApprovalAlreadyWaitingError);
  });

  it("sets up nothing else beside a waiting run, and no run beside anything else", async () => {
    const { repo, rows } = stub();
    await repo.create(request());
    await expect(repo.create(request({ toolId: "n8n.access.add" }))).rejects.toMatchObject({ waiting: "run" });
    await expect(repo.create(request({ toolId: "memory.forget" }))).rejects.toMatchObject({ waiting: "run" });

    await repo.create(request({ conversationId: "c2", toolId: "n8n.access.add" }));
    await expect(repo.create(request({ conversationId: "c2" }))).rejects.toMatchObject({ waiting: "other" });
    expect(rows).toHaveLength(2);
  });

  it("creates one of a run and another request made at once, whichever order", async () => {
    for (const order of [["n8n.trigger", "whatsapp.send"], ["whatsapp.send", "n8n.trigger"]]) {
      const { repo, rows } = stub();
      await Promise.allSettled(order.map((toolId) => repo.create(request({ toolId }))));
      expect(rows).toHaveLength(1);
    }
  });

  it("is scoped to the conversation and the account, and leaves other tools as they were", async () => {
    const { repo, rows } = stub();
    await repo.create(request());
    await repo.create(request({ conversationId: "c2" }));
    await repo.create(request({ userId: "v" }));
    await repo.create(request({ conversationId: "c3", toolId: "whatsapp.send" }));
    await repo.create(request({ conversationId: "c3", toolId: "whatsapp.send" }));
    // The executor's own approvals belong to no conversation and are not limited.
    await repo.create(request({ conversationId: undefined }));
    await repo.create(request({ conversationId: undefined }));
    expect(rows).toHaveLength(7);
  });

  it("counts what is waiting", async () => {
    const { repo, rows } = stub();
    expect(await repo.countWaitingN8n("c1", "u")).toBe(0);
    await repo.create(request());
    expect(await repo.countWaitingN8n("c1", "u")).toBe(1);
    // Rows an earlier release stacked are all counted.
    rows.push({ ...rows[0]!, id: "legacy" });
    expect(await repo.countWaitingN8n("c1", "u")).toBe(2);
  });
});

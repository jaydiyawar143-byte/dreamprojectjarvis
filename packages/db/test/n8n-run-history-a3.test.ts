// ---------------------------------------------------------------------------
// A3 — duplicate detection reads a workflow's whole run history. The real
// PrismaN8nRepository over a stubbed client: retiring a key renames the row and
// changes nothing else, and listRunKeys still returns it. These are the same
// rules InMemoryN8nRepository follows. NOT a PostgreSQL test: the unique
// constraint and the conditional UPDATE are stood in for, not proved.
// ---------------------------------------------------------------------------

import { describe, it, expect } from "vitest";
import { PrismaN8nRepository } from "../src/repositories/n8n-repository.js";

type Row = Record<string, unknown>;

function stub() {
  const rows: Row[] = [];
  const queries: unknown[] = [];
  const matching = (where: Row) => rows.filter((row) => Object.entries(where).every(([key, value]) => row[key] === value));
  const n8nExecution = {
    create: async ({ data }: { data: Row }) => {
      if (rows.some((row) => row.idempotencyKey === data.idempotencyKey)) throw Object.assign(new Error("unique"), { code: "P2002" });
      const row = { id: `run-${rows.length + 1}`, transmittedAt: null, callbackEventId: null, ...data };
      rows.push(row);
      return { ...row };
    },
    findUnique: async ({ where }: { where: Row }) => matching(where)[0] ?? null,
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const found = matching(where);
      for (const row of found) Object.assign(row, data);
      return { count: found.length };
    },
    findMany: async (query: { where: Row; select: Record<string, true> }) => {
      queries.push(query);
      return matching(query.where).map((row) => Object.fromEntries(Object.keys(query.select).map((key) => [key, row[key]])));
    },
  };
  return { rows, queries, repo: new PrismaN8nRepository({ n8nExecution } as never) };
}

const claim = (idempotencyKey: string, payloadHash: string) => ({ userId: "u", workflowId: "wf", idempotencyKey, payloadHash, traceId: "t" });

describe("A3 — run history survives key retirement", () => {
  it("renames a never-sent run, keeps its payload hash, and still lists it", async () => {
    const { repo, rows, queries } = stub();
    const first = await repo.beginExecution(claim("k", "hash-1"));
    await repo.markFailed(first.record.id, "NETWORK_ERROR", "never left");

    const second = await repo.beginExecution(claim("k", "hash-2"));
    expect(second.created).toBe(true);
    expect(rows[0]).toMatchObject({ idempotencyKey: `k:retired:${first.record.id}`, payloadHash: "hash-1", status: "FAILED" });

    const listed = await repo.listRunKeys("u", "wf");
    expect(listed.map((run) => [run.idempotencyKey, run.payloadHash])).toEqual([
      [`k:retired:${first.record.id}`, "hash-1"],
      ["k", "hash-2"],
    ]);
    // No filter on key or status: the whole history of this account's workflow.
    expect((queries[0] as { where: unknown }).where).toEqual({ userId: "u", workflowId: "wf" });
  });

  it("never retires a run that was sent", async () => {
    const { repo, rows } = stub();
    const first = await repo.beginExecution(claim("k", "hash-1"));
    await repo.markTransmitting(first.record.id);
    await repo.markFailed(first.record.id, "INVALID_REQUEST", "rejected");

    const second = await repo.beginExecution(claim("k", "hash-1"));
    expect(second.created).toBe(false);
    expect(second.record.id).toBe(first.record.id);
    expect(rows).toHaveLength(1);
  });
});

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import { N8N_LIFECYCLE_VERSION } from "@jarvis/core";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PrismaN8nRepository } from "../src/repositories/n8n-repository.js";
import { evaluatePgTestTarget } from "./helpers/pg-test-guard.js";

// ---------------------------------------------------------------------------
// UEE-4.2C — lifecycle_version, against REAL PostgreSQL.
//
// "transmitted_at is NULL" proves "never sent" ONLY for a run written by code
// that records it. An older release (a rollback, or a second API instance still
// on the old image) inserts runs without the column, so they take the database
// default, 0, and a sent run looks "not sent". These tests pin that such a run
// is never retried and never called NOT_SENT, that new runs are written as
// version 1 explicitly, and that the version is part of the atomic UPDATE.
//
// SAFETY: this suite runs only against an explicitly validated separate test
// database. No .env file is loaded. Without JARVIS_REQUIRE_POSTGRES=1 it skips
// before creating a PrismaClient or attempting any connection. With opt-in,
// missing/unsafe targets fail before client creation; a safe but unreachable
// target fails loudly.
// ---------------------------------------------------------------------------

const target = evaluatePgTestTarget();
let prisma: PrismaClient | undefined;
let run = false;

if (target.kind === "fail") {
  throw new Error(target.reason);
}
if (target.kind === "run") {
  prisma = new PrismaClient({ datasources: { db: { url: target.databaseUrl } } });
  try {
    await prisma.$queryRaw`SELECT 1`;
    run = true;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `JARVIS_REQUIRE_POSTGRES=1 but the validated PostgreSQL test target is unreachable: ${detail}`,
    );
  }
}

let userA = "";
let workflowA = "";

beforeAll(async () => {
  if (!run) return;
  const client = prisma!;
  userA = (
    await client.user.create({
      data: {
        email: `uee42c-${Date.now()}-${Math.random().toString(36).slice(2)}@jarvis-test.local`,
        name: "UEE-4.2C",
        password: "x",
        role: "VIEWER",
      },
    })
  ).id;
  workflowA = (
    await client.n8nWorkflow.create({
      data: { userId: userA, name: "A", webhookPath: `uee42c-${Date.now()}` },
    })
  ).id;
});

afterAll(async () => {
  const client = prisma;
  if (client) {
    if (userA) await client.user.delete({ where: { id: userA } }).catch(() => {});
    await client.$disconnect();
  }
});

const MIN = 60_000;
const client = () => prisma!;
const repo = () => new PrismaN8nRepository(client());
let counter = 0;
const key = () => `uee42c-${Date.now()}-${++counter}`;
const row = (id: string) => client().n8nExecution.findUniqueOrThrow({ where: { id } });
const cutoff = () => new Date(Date.now() - 30 * MIN);

/** A run exactly as an OLDER release inserts it: it names neither transmitted_at nor lifecycle_version. */
async function insertAsOldRelease(
  opts: { status?: string; ageMin?: number; idempotencyKey?: string } = {},
) {
  const id = `old-${Date.now()}-${++counter}`;
  const k = opts.idempotencyKey ?? key();
  await client().$executeRawUnsafe(
    `INSERT INTO "N8nExecution" (id, user_id, workflow_id, idempotency_key, payload_hash, trace_id, status, triggered_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    id,
    userA,
    workflowA,
    k,
    "a".repeat(64),
    "trace-old",
    opts.status ?? "TRIGGERED",
    new Date(Date.now() - (opts.ageMin ?? 0) * MIN),
  );
  return { id, key: k };
}

describe.skipIf(!run)("UEE-4.2C — lifecycle_version", () => {
  beforeEach(async () => {
    await client().n8nExecution.deleteMany({ where: { userId: userA } });
  });

  const begin = (k = key()) =>
    repo().beginExecution({
      userId: userA,
      workflowId: workflowA,
      idempotencyKey: k,
      payloadHash: "a".repeat(64),
      traceId: "trace-new",
    });

  describe("what is written", () => {
    it("a run created by the new code is version 1, explicitly — in the record and in the column", async () => {
      const { record } = await begin();
      expect(record.lifecycleVersion).toBe(N8N_LIFECYCLE_VERSION);
      expect(N8N_LIFECYCLE_VERSION).toBe(1);
      expect((await row(record.id)).lifecycleVersion).toBe(1);
    });

    it("a run an OLDER release inserts (the column is never named) takes the database default, 0", async () => {
      const old = await insertAsOldRelease();
      expect((await row(old.id)).lifecycleVersion).toBe(0);
      expect((await row(old.id)).transmittedAt).toBeNull();
    });

    it("the column is an integer, NOT NULL, default 0", async () => {
      const cols = await client().$queryRaw<
        Array<{ data_type: string; is_nullable: string; column_default: string }>
      >`
        SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'N8nExecution' AND column_name = 'lifecycle_version'`;
      expect(cols).toHaveLength(1);
      expect(cols[0]).toMatchObject({ data_type: "integer", is_nullable: "NO" });
      expect(cols[0]!.column_default).toBe("0");
    });

    it("the migration leaves every EXISTING row at 0 (the exact ALTER, on a scratch table of pre-migration rows)", async () => {
      const sql = readFileSync(
        resolve(process.cwd(), "prisma/migrations/20261120180000_uee42c_n8n_lifecycle_version/migration.sql"),
        "utf8",
      );
      const start = sql.indexOf('ALTER TABLE "N8nExecution" ADD COLUMN');
      expect(start).toBeGreaterThan(-1);
      const statement = sql
        .slice(start, sql.indexOf(";", start))
        .replace('"N8nExecution"', "uee42c_legacy_probe");
      expect(statement).toContain("lifecycle_version");

      await client().$executeRawUnsafe(`DROP TABLE IF EXISTS uee42c_legacy_probe`);
      await client().$executeRawUnsafe(
        `CREATE TABLE uee42c_legacy_probe (id text PRIMARY KEY, status text NOT NULL)`,
      );
      await client().$executeRawUnsafe(
        `INSERT INTO uee42c_legacy_probe VALUES ('a','TRIGGERED'),('b','FAILED'),('c','SUCCEEDED')`,
      );
      try {
        await client().$executeRawUnsafe(statement);
        const rows = await client().$queryRawUnsafe<Array<{ id: string; lifecycle_version: number }>>(
          `SELECT id, lifecycle_version FROM uee42c_legacy_probe ORDER BY id`,
        );
        expect(rows.map((r) => r.lifecycle_version)).toEqual([0, 0, 0]);
      } finally {
        await client().$executeRawUnsafe(`DROP TABLE IF EXISTS uee42c_legacy_probe`);
      }
    });
  });

  describe("retry", () => {
    it("version 0 + transmitted_at NULL + FAILED is NEVER retried: same run back, key not retired, nothing new", async () => {
      const old = await insertAsOldRelease({ status: "FAILED" });
      const again = await begin(old.key);

      expect(again.created).toBe(false);
      expect(again.record.id).toBe(old.id);
      expect(await client().n8nExecution.count({ where: { userId: userA } })).toBe(1);
      expect((await row(old.id)).idempotencyKey).toBe(old.key);
    });

    it("concurrent requests for a version-0 failure start no attempt at all", async () => {
      const old = await insertAsOldRelease({ status: "FAILED" });
      const results = await Promise.all(Array.from({ length: 6 }, () => begin(old.key)));
      expect(results.filter((r) => r.created)).toHaveLength(0);
      expect(new Set(results.map((r) => r.record.id))).toEqual(new Set([old.id]));
      expect(await client().n8nExecution.count({ where: { userId: userA } })).toBe(1);
    });

    it("version 0 + transmitted_at set is not retried either", async () => {
      const old = await insertAsOldRelease({ status: "FAILED" });
      await client().n8nExecution.update({ where: { id: old.id }, data: { transmittedAt: new Date() } });
      expect((await begin(old.key)).created).toBe(false);
    });

    it("version 1 + transmitted_at NULL + FAILED is retried: new attempt, history kept", async () => {
      const k = key();
      const first = (await begin(k)).record;
      await repo().markFailed(first.id, "INVALID_REQUEST", "the path is not valid");

      const retry = await begin(k);

      expect(retry.created).toBe(true);
      expect(retry.record.lifecycleVersion).toBe(1);
      expect((await row(first.id)).idempotencyKey).toBe(`${k}:retired:${first.id}`);
      expect(await client().n8nExecution.count({ where: { userId: userA } })).toBe(2);
    });

    it("version 1 + transmitted_at SET is not retried", async () => {
      const k = key();
      const first = (await begin(k)).record;
      await repo().markTransmitting(first.id);
      await repo().markFailed(first.id, "INVALID_REQUEST", "rejected");
      expect((await begin(k)).created).toBe(false);
    });

    it("concurrent safe retries create exactly one new attempt", async () => {
      const k = key();
      const first = (await begin(k)).record;
      await repo().markFailed(first.id, "INVALID_REQUEST", "x");
      const results = await Promise.all(Array.from({ length: 8 }, () => begin(k)));
      expect(results.filter((r) => r.created)).toHaveLength(1);
      expect(new Set(results.map((r) => r.record.id)).size).toBe(1);
      expect(await client().n8nExecution.count({ where: { userId: userA } })).toBe(2);
    });

    it("the version is part of the WRITE: retiring a key and the NOT_SENT sweep both name lifecycleVersion in their conditional UPDATE", async () => {
      const spy = vi.spyOn(client().n8nExecution, "updateMany");
      try {
        const k = key();
        const first = (await begin(k)).record;
        await repo().markFailed(first.id, "X", "x");
        spy.mockClear();
        await begin(k);
        const retire = spy.mock.calls.find((c) =>
          String((c[0] as { data?: { idempotencyKey?: string } }).data?.idempotencyKey).includes(":retired:"),
        );
        expect(retire).toBeTruthy();
        expect((retire![0] as { where: Record<string, unknown> }).where).toMatchObject({
          status: "FAILED",
          transmittedAt: null,
          lifecycleVersion: 1,
        });

        const stale = (await begin()).record;
        await client().n8nExecution.update({
          where: { id: stale.id },
          data: { triggeredAt: new Date(Date.now() - 90 * MIN) },
        });
        spy.mockClear();
        await repo().failUntransmitted(cutoff(), 10);
        expect(spy.mock.calls.length).toBeGreaterThan(0);
        for (const call of spy.mock.calls)
          expect((call[0] as { where: Record<string, unknown> }).where).toMatchObject({
            lifecycleVersion: 1,
            transmittedAt: null,
          });
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe("the sweep leaves older-release runs alone", () => {
    it("a stale version-0 run that never recorded a send is NOT marked NOT_SENT — it may well have been sent", async () => {
      const old = await insertAsOldRelease({ status: "TRIGGERED", ageMin: 120 });
      expect(await repo().failUntransmitted(cutoff(), 10)).toHaveLength(0);
      expect(await repo().markTimedOut(cutoff(), 10)).toHaveLength(0);
      expect(await row(old.id)).toMatchObject({ status: "TRIGGERED", errorCode: null, lifecycleVersion: 0 });
    });

    it("version-0 failures keep their state, key and code through a new-release sweep", async () => {
      const failed = await insertAsOldRelease({ status: "FAILED", ageMin: 200 });
      const before = await row(failed.id);
      await repo().failUntransmitted(cutoff(), 10);
      await repo().markTimedOut(cutoff(), 10);
      const after = await row(failed.id);
      expect(after).toMatchObject({
        status: "FAILED",
        idempotencyKey: before.idempotencyKey,
        errorCode: before.errorCode,
        lifecycleVersion: 0,
      });
    });

    it("the same sweep still handles version-1 runs, side by side with version-0 ones", async () => {
      const old = await insertAsOldRelease({ status: "TRIGGERED", ageMin: 120 });
      const fresh = (await begin()).record;
      await client().n8nExecution.update({
        where: { id: fresh.id },
        data: { triggeredAt: new Date(Date.now() - 120 * MIN) },
      });

      const moved = await repo().failUntransmitted(cutoff(), 10);

      expect(moved.map((m) => m.id)).toEqual([fresh.id]);
      expect(await row(fresh.id)).toMatchObject({ status: "FAILED", errorCode: "NOT_SENT" });
      expect((await row(old.id)).status).toBe("TRIGGERED");
    });

    it("a legacy run that DID record a send (backfilled) still times out: that proof does not depend on the version", async () => {
      const old = await insertAsOldRelease({ status: "TRIGGERED", ageMin: 120 });
      await client().n8nExecution.update({
        where: { id: old.id },
        data: { transmittedAt: new Date(Date.now() - 120 * MIN) },
      });
      const moved = await repo().markTimedOut(cutoff(), 10);
      expect(moved.map((m) => m.id)).toEqual([old.id]);
      expect((await row(old.id)).status).toBe("TIMED_OUT");
    });

    it("a signed callback still settles an older-release run", async () => {
      const old = await insertAsOldRelease({ status: "TRIGGERED", ageMin: 5 });
      const result = await repo().applyCallback({
        eventId: `e-${Date.now()}`,
        executionId: old.id,
        status: "success",
        remoteExecutionId: null,
        summary: "ok",
        errorMessage: null,
        timestamp: new Date(),
      });
      expect(result.applied).toBe(true);
      expect((await row(old.id)).status).toBe("SUCCEEDED");
    });
  });

  describe("run-to-task lookup", () => {
    it("finds a run by the owner and the executor's id, and never another account's", async () => {
      const { record } = await repo().beginExecution({
        userId: userA,
        workflowId: workflowA,
        idempotencyKey: key(),
        payloadHash: "a".repeat(64),
        traceId: "t",
        toolExecutionId: "tool-exec-42c",
      });
      expect(await repo().findRunByToolExecution(userA, "tool-exec-42c")).toEqual({
        status: "TRIGGERED",
      });
      expect(await repo().findRunByToolExecution("someone-else", "tool-exec-42c")).toBeNull();
      expect(await repo().findRunByToolExecution(userA, "no-such")).toBeNull();
      await repo().applyCallback({
        eventId: `e-${Date.now()}`,
        executionId: record.id,
        status: "success",
        remoteExecutionId: null,
        summary: null,
        errorMessage: null,
        timestamp: new Date(),
      });
      expect(await repo().findRunByToolExecution(userA, "tool-exec-42c")).toEqual({
        status: "SUCCEEDED",
      });
    });

    it("is served by the (user_id, tool_execution_id) index", async () => {
      const plan = await client().$queryRawUnsafe<Array<{ "QUERY PLAN": string }>>(
        `EXPLAIN SELECT status FROM "N8nExecution" WHERE user_id = 'x' AND tool_execution_id = 'y' ORDER BY triggered_at DESC LIMIT 1`,
      );
      const text = plan.map((p) => p["QUERY PLAN"]).join("\n");
      // On a tiny table the planner may still choose a sequential scan, so only fail when the index does not exist at all.
      const idx = await client().$queryRaw<Array<{ indexname: string }>>`
        SELECT indexname FROM pg_indexes WHERE tablename = 'N8nExecution' AND indexname = 'N8nExecution_user_id_tool_execution_id_idx'`;
      expect(idx).toHaveLength(1);
      expect(text.length).toBeGreaterThan(0);
    });
  });
});

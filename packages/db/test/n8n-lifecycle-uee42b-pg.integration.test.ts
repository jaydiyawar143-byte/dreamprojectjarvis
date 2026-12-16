import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { PrismaClient } from "@prisma/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PrismaN8nRepository } from "../src/repositories/n8n-repository.js";
import { evaluatePgTestTarget } from "./helpers/pg-test-guard.js";

// ---------------------------------------------------------------------------
// UEE-4.2B — the n8n execution lifecycle against REAL PostgreSQL.
//
// Every guarantee here is a conditional UPDATE or a unique constraint, so it can
// only be proven by the database deciding between writers that arrive together:
// a fake would assert its own implementation. Nothing calls n8n.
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

let userA: string | null = null;
let userB: string | null = null;
let workflowA: string | null = null;
let workflowB: string | null = null;

async function makeUser(label: string): Promise<string> {
  const client = prisma!;
  const user = await client.user.create({
    data: {
      email: `uee42b-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}@jarvis-test.local`,
      name: `UEE-4.2B ${label}`,
      password: "not-a-real-password-hash",
      role: "VIEWER",
    },
  });
  return user.id;
}

beforeAll(async () => {
  if (!run) return;
  const client = prisma!;
  userA = await makeUser("a");
  userB = await makeUser("b");
  workflowA = (
    await client.n8nWorkflow.create({
      data: { userId: userA, name: "A", webhookPath: `uee42b-a-${Date.now()}` },
    })
  ).id;
  workflowB = (
    await client.n8nWorkflow.create({
      data: { userId: userB, name: "B", webhookPath: `uee42b-b-${Date.now()}` },
    })
  ).id;
});

afterAll(async () => {
  const client = prisma;
  if (client) {
    for (const id of [userA, userB]) {
      if (id) await client.user.delete({ where: { id } }).catch(() => {});
    }
    await client.$disconnect();
  }
});

const MIN = 60_000;

describe.skipIf(!run)("UEE-4.2B — PrismaN8nRepository lifecycle", () => {
  const client = () => prisma!;
  const repo = () => new PrismaN8nRepository(client());
  let counter = 0;
  const key = () => `uee42b-${Date.now()}-${++counter}`;
  let evt = 0;
  const callback = (
    executionId: string,
    status: "success" | "error",
    eventId = `evt-${Date.now()}-${++evt}`,
  ) => ({
    eventId,
    executionId,
    status,
    remoteExecutionId: null,
    summary: status === "success" ? "done" : null,
    errorMessage: null,
    timestamp: new Date(),
  });

  beforeEach(async () => {
    await client().n8nExecution.deleteMany({ where: { userId: { in: [userA!, userB!] } } });
  });

  const begin = (
    idempotencyKey = key(),
    userId = userA!,
    workflowId = workflowA!,
    toolExecutionId?: string,
  ) =>
    repo().beginExecution({
      userId,
      workflowId,
      idempotencyKey,
      payloadHash: "a".repeat(64),
      traceId: "trace-x",
      ...(toolExecutionId ? { toolExecutionId } : {}),
    });
  const row = (id: string) => client().n8nExecution.findUniqueOrThrow({ where: { id } });
  /** Pretend the run was triggered `minutes` ago. */
  const age = (id: string, minutes: number) =>
    client().n8nExecution.update({
      where: { id },
      data: { triggeredAt: new Date(Date.now() - minutes * MIN) },
    });

  describe("transmitted_at: set once, immediately before dispatch", () => {
    it("a new run starts with transmitted_at NULL and records the executor's id", async () => {
      const { record } = await begin(key(), userA!, workflowA!, "tool-exec-1");
      expect(record).toMatchObject({
        status: "TRIGGERED",
        transmittedAt: null,
        timedOutAt: null,
        toolExecutionId: "tool-exec-1",
      });
    });

    it("is written once, by one conditional UPDATE, even under concurrent callers", async () => {
      const { record } = await begin();
      const results = await Promise.all(Array.from({ length: 6 }, () => repo().markTransmitting(record.id)));
      expect(results.filter(Boolean)).toHaveLength(1);
      expect((await row(record.id)).transmittedAt).not.toBeNull();
      expect(await repo().markTransmitting(record.id)).toBe(false);
    });

    it("is refused for a run a callback already settled", async () => {
      const { record } = await begin();
      await repo().applyCallback(callback(record.id, "success"));
      expect(await repo().markTransmitting(record.id)).toBe(false);
      expect((await row(record.id)).transmittedAt).toBeNull();
    });
  });

  describe("the webhook's answer can never overwrite a newer result", () => {
    it("markTriggered after a callback leaves SUCCEEDED, the summary and the callback id alone", async () => {
      const { record } = await begin();
      const applied = await repo().applyCallback({
        ...callback(record.id, "success"),
        summary: "from the callback",
      });
      expect(applied.applied).toBe(true);

      expect(await repo().markTriggered(record.id, "remote-late", "from the webhook response")).toBe(false);

      const after = await row(record.id);
      expect(after.status).toBe("SUCCEEDED");
      expect(after.resultSummary).toBe("from the callback");
      expect(after.remoteExecutionId).toBeNull();
      expect(after.callbackEventId).not.toBeNull();
      expect(after.completedAt).not.toBeNull();
    });

    it("markTriggered on a waiting run fills the remote id and summary and changes no status", async () => {
      const { record } = await begin();
      expect(await repo().markTriggered(record.id, "remote-1", "accepted")).toBe(true);
      expect(await row(record.id)).toMatchObject({
        status: "TRIGGERED",
        remoteExecutionId: "remote-1",
        resultSummary: "accepted",
        completedAt: null,
      });
    });

    it.each([
      ["SUCCEEDED", async (id: string) => void (await repo().applyCallback(callback(id, "success")))],
      ["FAILED", async (id: string) => void (await repo().applyCallback(callback(id, "error")))],
      [
        "TIMED_OUT",
        async (id: string) => {
          await repo().markTransmitting(id);
          await age(id, 31);
          await repo().markTimedOut(new Date(Date.now() - 30 * MIN), 10);
        },
      ],
    ])("markFailed cannot overwrite %s", async (state, settle) => {
      const { record } = await begin();
      await settle(record.id);
      const before = await row(record.id);
      expect(before.status).toBe(state);

      expect(await repo().markFailed(record.id, "INTERNAL_ERROR", "late failure")).toBe(false);

      const after = await row(record.id);
      expect(after.status).toBe(state);
      expect(after.errorCode).toBe(before.errorCode);
      expect(after.resultSummary).toBe(before.resultSummary);
    });

    it("markFailed on a waiting run moves it to FAILED, once", async () => {
      const { record } = await begin();
      expect(await repo().markFailed(record.id, "AUTHENTICATION_REQUIRED", "rejected")).toBe(true);
      expect(await repo().markFailed(record.id, "OTHER", "again")).toBe(false);
      expect(await row(record.id)).toMatchObject({
        status: "FAILED",
        errorCode: "AUTHENTICATION_REQUIRED",
      });
    });
  });

  describe("callbacks", () => {
    it("settles a TIMED_OUT run: late SUCCESS, keeping when it timed out", async () => {
      const { record } = await begin();
      await repo().markTransmitting(record.id);
      await age(record.id, 45);
      expect(await repo().markTimedOut(new Date(Date.now() - 30 * MIN), 10)).toHaveLength(1);
      const timedOut = await row(record.id);
      expect(timedOut.status).toBe("TIMED_OUT");
      expect(timedOut.completedAt).toBeNull();

      const result = await repo().applyCallback(callback(record.id, "success"));

      expect(result).toMatchObject({
        applied: true,
        status: "SUCCEEDED",
        reconciledFrom: "TIMED_OUT",
        userId: userA,
      });
      const after = await row(record.id);
      expect(after.status).toBe("SUCCEEDED");
      expect(after.completedAt).not.toBeNull();
      // The timeout is not erased by the settlement.
      expect(after.timedOutAt?.getTime()).toBe(timedOut.timedOutAt?.getTime());
    });

    it("settles a TIMED_OUT run: late FAILURE", async () => {
      const { record } = await begin();
      await repo().markTransmitting(record.id);
      await age(record.id, 45);
      await repo().markTimedOut(new Date(Date.now() - 30 * MIN), 10);

      const result = await repo().applyCallback(callback(record.id, "error"));

      expect(result).toMatchObject({ applied: true, status: "FAILED", reconciledFrom: "TIMED_OUT" });
      expect(await row(record.id)).toMatchObject({ status: "FAILED", errorCode: "WORKFLOW_FAILED" });
    });

    it("a callback for a TRIGGERED run is not reported as a reconciliation", async () => {
      const { record } = await begin();
      const result = await repo().applyCallback(callback(record.id, "success"));
      expect(result.applied).toBe(true);
      expect(result.reconciledFrom).toBeUndefined();
    });

    it("never rewrites a run that already SUCCEEDED or FAILED: reports it ineligible and writes nothing", async () => {
      const done = (await begin()).record;
      await repo().applyCallback(callback(done.id, "success", `first-${Date.now()}`));
      const failedRun = (await begin()).record;
      await repo().markFailed(failedRun.id, "INVALID_REQUEST", "rejected");

      const a = await repo().applyCallback(callback(done.id, "error"));
      // callback_event_id is set on `done`, so that one is a redelivery; the FAILED-by-door run is ineligible.
      expect(a).toMatchObject({ applied: false, duplicate: true });
      const b = await repo().applyCallback(callback(failedRun.id, "success"));
      expect(b).toMatchObject({ applied: false, duplicate: false, ineligible: true, status: "FAILED" });

      expect((await row(done.id)).status).toBe("SUCCEEDED");
      const untouched = await row(failedRun.id);
      expect(untouched).toMatchObject({
        status: "FAILED",
        errorCode: "INVALID_REQUEST",
        callbackEventId: null,
      });
    });

    it("a duplicate event id is idempotent, including against a different run", async () => {
      const one = (await begin()).record;
      const two = (await begin()).record;
      const eventId = `shared-${Date.now()}`;
      expect((await repo().applyCallback(callback(one.id, "success", eventId))).applied).toBe(true);
      expect(await repo().applyCallback(callback(one.id, "success", eventId))).toMatchObject({
        applied: false,
        duplicate: true,
      });
      // The same id aimed at another run is caught by the unique index, and the run is left untouched.
      expect(await repo().applyCallback(callback(two.id, "success", eventId))).toMatchObject({
        applied: false,
        duplicate: true,
      });
      expect((await row(two.id)).status).toBe("TRIGGERED");
    });

    it("concurrent callbacks: exactly one accepted transition", async () => {
      const { record } = await begin();
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          repo().applyCallback({ ...callback(record.id, "success"), summary: `attempt-${i}` }),
        ),
      );
      expect(results.filter((r) => r.applied)).toHaveLength(1);
      expect(results.filter((r) => r.duplicate)).toHaveLength(7);
      expect((await row(record.id)).status).toBe("SUCCEEDED");
    });

    it("concurrent callbacks with different verdicts: one verdict, never both", async () => {
      const { record } = await begin();
      const results = await Promise.all([
        repo().applyCallback(callback(record.id, "success")),
        repo().applyCallback(callback(record.id, "error")),
      ]);
      expect(results.filter((r) => r.applied)).toHaveLength(1);
      const winner = results.find((r) => r.applied)!;
      expect((await row(record.id)).status).toBe(winner.status);
    });

    it("an unknown run id is not found, and attribution comes from the row", async () => {
      expect(await repo().applyCallback(callback("no-such-run", "success"))).toMatchObject({
        applied: false,
        notFound: true,
      });
      const { record } = await begin(key(), userB!, workflowB!);
      expect(await repo().applyCallback(callback(record.id, "success"))).toMatchObject({ userId: userB });
    });
  });

  describe("the sweep", () => {
    const cutoff = () => new Date(Date.now() - 30 * MIN);

    it("respects the 30-minute threshold on transmitted runs", async () => {
      const young = (await begin()).record;
      const old = (await begin()).record;
      for (const r of [young, old]) await repo().markTransmitting(r.id);
      await age(young.id, 29);
      await age(old.id, 31);

      const moved = await repo().markTimedOut(cutoff(), 10);

      expect(moved.map((m) => m.id)).toEqual([old.id]);
      expect(moved[0]).toMatchObject({ userId: userA, traceId: "trace-x" });
      expect((await row(young.id)).status).toBe("TRIGGERED");
      expect(await row(old.id)).toMatchObject({ status: "TIMED_OUT" });
      expect((await row(old.id)).timedOutAt).not.toBeNull();
      // Moving it again does nothing.
      expect(await repo().markTimedOut(cutoff(), 10)).toHaveLength(0);
    });

    it("never times out a run that was not transmitted — that one is provably not sent", async () => {
      const unsent = (await begin()).record;
      await age(unsent.id, 90);
      expect(await repo().markTimedOut(cutoff(), 10)).toHaveLength(0);
      expect((await row(unsent.id)).status).toBe("TRIGGERED");

      const moved = await repo().failUntransmitted(cutoff(), 10);
      expect(moved.map((m) => m.id)).toEqual([unsent.id]);
      expect(await row(unsent.id)).toMatchObject({
        status: "FAILED",
        errorCode: "NOT_SENT",
        transmittedAt: null,
      });
    });

    it("never marks a not-sent failure on a transmitted run, or touches a settled or callback-bearing run", async () => {
      const sent = (await begin()).record;
      await repo().markTransmitting(sent.id);
      const settled = (await begin()).record;
      await repo().markTransmitting(settled.id);
      await repo().applyCallback(callback(settled.id, "success"));
      for (const r of [sent, settled]) await age(r.id, 120);

      expect(await repo().failUntransmitted(cutoff(), 10)).toHaveLength(0);
      const moved = await repo().markTimedOut(cutoff(), 10);
      expect(moved.map((m) => m.id)).toEqual([sent.id]);
      expect((await row(settled.id)).status).toBe("SUCCEEDED");
    });

    it("works in bounded batches, oldest first", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) {
        const { record } = await begin();
        await repo().markTransmitting(record.id);
        await age(record.id, 100 - i); // the first is the oldest
        ids.push(record.id);
      }
      const first = await repo().markTimedOut(cutoff(), 2);
      expect(first.map((m) => m.id)).toEqual(ids.slice(0, 2));
      const second = await repo().markTimedOut(cutoff(), 2);
      expect(second.map((m) => m.id)).toEqual(ids.slice(2, 4));
      expect(await repo().markTimedOut(cutoff(), 2)).toHaveLength(1);
      expect(await repo().markTimedOut(cutoff(), 2)).toHaveLength(0);
    });

    it("concurrent sweeps move each run exactly once", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 6; i++) {
        const { record } = await begin();
        await repo().markTransmitting(record.id);
        await age(record.id, 60);
        ids.push(record.id);
      }
      const batches = await Promise.all([
        repo().markTimedOut(cutoff(), 10),
        repo().markTimedOut(cutoff(), 10),
        repo().markTimedOut(cutoff(), 10),
      ]);
      const moved = batches.flat().map((m) => m.id);
      expect(moved).toHaveLength(6);
      expect(new Set(moved).size).toBe(6);
    });

    it("sweep versus callback race: every run ends settled by its callback, the timeout kept exactly where the sweep won", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 12; i++) {
        const { record } = await begin();
        await repo().markTransmitting(record.id);
        await age(record.id, 60);
        ids.push(record.id);
      }

      const [swept, ...callbacks] = await Promise.all([
        repo().markTimedOut(cutoff(), 50),
        ...ids.map((id) => repo().applyCallback(callback(id, "success"))),
      ]);

      // Every callback was valid, so each run was settled by exactly one of them.
      expect(callbacks.filter((c) => c.applied)).toHaveLength(12);
      const sweptIds = new Set(swept.map((s) => s.id));
      for (let i = 0; i < ids.length; i++) {
        const after = await row(ids[i]!);
        expect(after.status).toBe("SUCCEEDED");
        expect(after.callbackEventId).not.toBeNull();
        // timed_out_at is set exactly when the sweep won the row; the callback then says so.
        expect(after.timedOutAt !== null).toBe(sweptIds.has(ids[i]!));
        expect(callbacks[i]!.reconciledFrom === "TIMED_OUT").toBe(sweptIds.has(ids[i]!));
      }
    });
  });

  describe("retry and idempotency", () => {
    it("a run that was never transmitted and FAILED may be retried: the key is retired, the attempt kept, the new run distinct", async () => {
      const k = key();
      const first = (await begin(k)).record;
      await repo().markFailed(first.id, "INVALID_REQUEST", "the path is not valid");
      expect((await row(first.id)).transmittedAt).toBeNull();

      const retry = await begin(k);

      expect(retry.created).toBe(true);
      expect(retry.record.id).not.toBe(first.id);
      expect(retry.record.idempotencyKey).toBe(k);
      const kept = await row(first.id);
      expect(kept.status).toBe("FAILED");
      expect(kept.idempotencyKey).toBe(`${k}:retired:${first.id}`);
      expect(await client().n8nExecution.count({ where: { userId: userA! } })).toBe(2);
    });

    it("concurrent retries of one not-sent failure create exactly one new attempt", async () => {
      const k = key();
      const first = (await begin(k)).record;
      await repo().markFailed(first.id, "INVALID_REQUEST", "x");

      const results = await Promise.all(Array.from({ length: 6 }, () => begin(k)));

      expect(results.filter((r) => r.created)).toHaveLength(1);
      expect(new Set(results.map((r) => r.record.id)).size).toBe(1);
      expect(await client().n8nExecution.count({ where: { userId: userA! } })).toBe(2);
    });

    it.each([
      ["TRIGGERED, transmitted", async (id: string) => void (await repo().markTransmitting(id)), "TRIGGERED"],
      ["SUCCEEDED", async (id: string) => void (await repo().applyCallback(callback(id, "success"))), "SUCCEEDED"],
      [
        "FAILED after transmission",
        async (id: string) => {
          await repo().markTransmitting(id);
          await repo().markFailed(id, "INVALID_REQUEST", "rejected");
        },
        "FAILED",
      ],
      [
        "TIMED_OUT",
        async (id: string) => {
          await repo().markTransmitting(id);
          await age(id, 40);
          await repo().markTimedOut(new Date(Date.now() - 30 * MIN), 10);
        },
        "TIMED_OUT",
      ],
    ])("never starts a new attempt for a run that is %s", async (_label, settle, status) => {
      const k = key();
      const first = (await begin(k)).record;
      await settle(first.id);

      const again = await begin(k);

      expect(again.created).toBe(false);
      expect(again.record.id).toBe(first.id);
      expect(again.record.status).toBe(status);
      expect(await client().n8nExecution.count({ where: { userId: userA! } })).toBe(1);
    });

    it("a TRIGGERED run that was never transmitted is not retryable until the sweep fails it", async () => {
      const k = key();
      const first = (await begin(k)).record;
      expect((await begin(k)).created).toBe(false);
      await age(first.id, 40);
      await repo().failUntransmitted(new Date(Date.now() - 30 * MIN), 10);
      expect((await begin(k)).created).toBe(true);
    });
  });

  describe("tenant isolation", () => {
    it("reads another account's run as absent, by id and by status", async () => {
      const { record } = await begin();
      expect(await repo().findExecutionForUser(userB!, record.id)).toBeNull();
      expect(await repo().findRun(userB!, record.id)).toBeNull();
      expect(await repo().findRun(userA!, record.id)).toEqual({ status: "TRIGGERED" });
      expect(await repo().listExecutionsForUser(userB!)).toHaveLength(0);
    });
  });

  describe("migration backfill", () => {
    it("treats every pre-existing run as transmitted, so none becomes retryable or 'provably not sent'", async () => {
      const sql = readFileSync(
        resolve(process.cwd(), "prisma/migrations/20261120120000_uee42b_n8n_execution_lifecycle/migration.sql"),
        "utf8",
      );
      const update = sql.split("\n").find((line) => line.startsWith('UPDATE "N8nExecution"'));
      expect(update).toBeTruthy();

      const legacy = (await begin()).record;
      const failedLegacy = (await begin()).record;
      await client().n8nExecution.update({ where: { id: failedLegacy.id }, data: { status: "FAILED" } });
      expect((await row(legacy.id)).transmittedAt).toBeNull();

      await client().$executeRawUnsafe(update!);

      for (const id of [legacy.id, failedLegacy.id]) {
        const after = await row(id);
        expect(after.transmittedAt?.getTime()).toBe(after.triggeredAt.getTime());
      }
    });
  });
});

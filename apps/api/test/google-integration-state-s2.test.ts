// ---------------------------------------------------------------------------
// Integration Reliability Stage 2 — the Google services and the switch.
//
//   READ     `GoogleWorkspaceTaskService.executeTask`  (Gmail, Drive, Calendar reads)
//   PLAN     `GoogleWriteService.plan`
//   EXECUTE  `GoogleWriteService.execute`  — the bypass this stage closes: it
//            never read the switch, so a write approved while Google was on ran
//            after Google was switched off.
//
// All three read the switch STRICTLY now (`createStrictEnabledReader`): a corrupt
// value and a failed read refuse; neither is "enabled".
//
// REAL: both services, the strict reader, `PrismaIntegrationStateRepository`
// (over a row-storing double), the Gmail/Drive/Calendar clients.
// DOUBLES: the Google HTTP layer (`fetch`, counted — "reached Google" means a
// call was recorded), the approval store and journal (mirroring the repository's
// atomic consume), the connection repository, the audit sink.
// ---------------------------------------------------------------------------

import { describe, expect, it, vi } from "vitest";
import type { GoogleConfig } from "@jarvis/google-ads";
import type { GoogleConnectionSummary, GoogleCredentials } from "@jarvis/core";
import { integrationStateUnavailableReason } from "@jarvis/core";
import { PrismaIntegrationStateRepository } from "@jarvis/db";
import {
  CalendarWriteService,
  DriveWriteService,
  GmailService,
  GmailWriteService,
  GoogleCalendarService,
  GoogleDriveService,
} from "@jarvis/google-workspace";

import { GoogleWorkspaceTaskService } from "../src/services/google/workspace-service.js";
import { GoogleWriteService } from "../src/services/google/write-service.js";
import { createStrictEnabledReader } from "../src/services/integrations/integration-state-gate.js";

const ACCESS_TOKEN = "ya29.STAGE2-SECRET-ACCESS-TOKEN";
const REFRESH_TOKEN = "1//STAGE2-SECRET-REFRESH-TOKEN";
const READ_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/calendar.readonly",
];
const WRITE_SCOPES = [
  "https://www.googleapis.com/auth/gmail.compose",
  "https://www.googleapis.com/auth/drive.file",
  "https://www.googleapis.com/auth/calendar.events",
];

const CONFIG: GoogleConfig = {
  clientId: "client.apps.googleusercontent.com",
  clientSecret: "client-secret-value",
  redirectUri: "http://localhost:3001/api/v1/google/callback",
  developerToken: "",
  apiVersion: "v18",
  timeoutMs: 5_000,
};

const KEY = "integration_state:google";
const state = (enabled: boolean) => JSON.stringify({ enabled, enabledServices: [], lastSuccessfulSyncAt: null });

/** The switch's storage: rows by user, readable or failing, observable. */
function switchStore() {
  const rows = new Map<string, string>();
  const ctl = { failReads: false, reads: [] as string[] };
  const prisma = {
    userSetting: {
      findUnique: vi.fn(async ({ where }: { where: { userId_key: { userId: string; key: string } } }) => {
        ctl.reads.push(where.userId_key.userId);
        if (ctl.failReads) throw new Error("password authentication failed for user jarvis");
        const value = rows.get(`${where.userId_key.userId}|${where.userId_key.key}`);
        return value === undefined ? null : { value };
      }),
    },
  };
  return {
    reader: createStrictEnabledReader(new PrismaIntegrationStateRepository(prisma as never)),
    set: (userId: string, value: string) => rows.set(`${userId}|${KEY}`, value),
    ctl,
  };
}

function connections(scopes: string[]) {
  const summary: GoogleConnectionSummary = {
    id: "c1",
    userId: "u1",
    googleAccountEmail: "operator@example.com",
    scopes,
    connectedAt: new Date("2026-01-01"),
    expiresAt: new Date(Date.now() + 3_600_000),
    revokedAt: null,
  };
  const credentials: GoogleCredentials = { accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN, expiresAt: new Date(Date.now() + 3_600_000), scopes };
  return {
    async findByUser() { return summary; },
    async getCredentials() { return credentials; },
    async updateAccessToken() {},
    async save() { return summary; },
    async revoke() {},
  };
}

const allowAll = { async check(_u: string, _b: string, limit: number) { return { allowed: true, currentCount: 0, limit }; } };

function audit() {
  const rows: Array<{ action: string; result: string; metadata?: Record<string, unknown> }> = [];
  return { rows, log: vi.fn(async (e: never) => void rows.push(e)), query: vi.fn(async () => []) };
}

/** A fetch that records every call and answers 200 with a fixed body. */
function google(body: unknown = { id: "x1", messages: [], resultSizeEstimate: 0 }) {
  const calls: string[] = [];
  const impl = vi.fn(async (url: string | URL) => {
    calls.push(String(url));
    return { ok: true, status: 200, text: async () => JSON.stringify(body) } as Response;
  });
  return { impl: impl as unknown as typeof fetch, calls };
}

// --- READ ---------------------------------------------------------------------

function readService(sw: ReturnType<typeof switchStore>, g = google()) {
  const a = audit();
  const service = new GoogleWorkspaceTaskService({
    connections: connections(READ_SCOPES) as never,
    config: CONFIG,
    audit: a as never,
    rateLimiter: allowAll,
    integrationState: sw.reader,
    gmail: new GmailService({ fetchImpl: g.impl }),
    drive: new GoogleDriveService({ fetchImpl: g.impl }),
    calendar: new GoogleCalendarService({ fetchImpl: g.impl }),
  });
  return { service, google: g, audit: a };
}
const readCtx = (userId = "u1") => ({ userId, source: "frontend" as const });

describe("a Google read", () => {
  it("runs when there is no state recorded: Google is on until switched off", async () => {
    const h = readService(switchStore());
    const result = await h.service.executeTask({ action: "gmail.listUnread" }, readCtx());
    expect(result.status).toBe("ok");
    expect(h.google.calls.length).toBeGreaterThan(0);
  });

  it("runs when the switch is on", async () => {
    const sw = switchStore();
    sw.set("u1", state(true));
    const h = readService(sw);
    expect((await h.service.executeTask({ action: "gmail.listUnread" }, readCtx())).status).toBe("ok");
  });

  it("is refused before Google is called when the switch is off", async () => {
    const sw = switchStore();
    sw.set("u1", state(false));
    const h = readService(sw);
    const result = await h.service.executeTask({ action: "gmail.listUnread" }, readCtx());
    expect(result.status).toBe("not_connected");
    expect(result.message).toMatch(/switched off/i);
    expect(result.requiredAction).toMatch(/enable google/i);
    expect(h.google.calls).toEqual([]);
  });

  it.each(["{broken", "[]", "12", "{}", '{"enabled":"true"}'])("is refused when the stored value is corrupt (%s)", async (stored) => {
    const sw = switchStore();
    sw.set("u1", stored);
    const h = readService(sw);
    const result = await h.service.executeTask({ action: "gmail.listUnread" }, readCtx());
    expect(result.success).toBe(false);
    expect(result.message).toBe(integrationStateUnavailableReason("google"));
    expect(h.google.calls).toEqual([]);
  });

  it("is refused when the database cannot be read, without leaking why", async () => {
    const sw = switchStore();
    sw.ctl.failReads = true;
    const h = readService(sw);
    const result = await h.service.executeTask({ action: "drive.listRecentFiles" }, readCtx());
    expect(result.success).toBe(false);
    expect(result.message).toBe(integrationStateUnavailableReason("google"));
    expect(JSON.stringify([result, h.audit.rows])).not.toMatch(/password authentication|STAGE2-SECRET/);
    expect(h.google.calls).toEqual([]);
  });

  it("audits the refusal", async () => {
    const sw = switchStore();
    sw.set("u1", state(false));
    const h = readService(sw);
    await h.service.executeTask({ action: "gmail.listUnread" }, readCtx());
    expect(h.audit.rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(h.audit.rows)).not.toContain("STAGE2-SECRET");
  });

  it("reads the switch of the user asking: one user's switch does not refuse another", async () => {
    const sw = switchStore();
    sw.set("alice", state(false));
    const h = readService(sw);
    expect((await h.service.executeTask({ action: "gmail.listUnread" }, readCtx("alice"))).status).toBe("not_connected");
    expect((await h.service.executeTask({ action: "gmail.listUnread" }, readCtx("bob"))).status).toBe("ok");
  });
});

// --- WRITE: plan and execute -----------------------------------------------------

interface Row {
  id: string; userId: string; toolId: string; action: string; params: unknown; paramsHash: string | null; status: string; expiresAt: Date;
}

/** Mirrors `PrismaApprovalRepository.consumeForExecution`: every condition, one flip to CONSUMED. */
function approvalStore() {
  const rows = new Map<string, Row>();
  let seq = 0;
  return {
    rows,
    async create(data: { userId: string; toolId: string; action: string; params: Record<string, unknown>; paramsHash: string; riskLevel: string; expiresAt: Date }) {
      const id = `ap-${++seq}`;
      rows.set(id, { id, ...data, status: "PENDING" });
      return { id };
    },
    async findByIdForUser(id: string, userId: string) {
      const row = rows.get(id);
      return row && row.userId === userId ? row : null;
    },
    approve(id: string) { const row = rows.get(id); if (row) row.status = "APPROVED"; },
    async consumeForExecution(input: { approvalId: string; userId: string; toolId: string; paramsHash: string; executionId: string }) {
      const row = rows.get(input.approvalId);
      if (!row) return { ok: false as const, reason: "not found" };
      if (row.userId !== input.userId) return { ok: false as const, reason: "wrong user" };
      if (row.toolId !== input.toolId) return { ok: false as const, reason: "wrong tool" };
      if (row.paramsHash === null || row.paramsHash !== input.paramsHash) return { ok: false as const, reason: "payload hash mismatch" };
      if (row.status !== "APPROVED") return { ok: false as const, reason: `status is ${row.status}` };
      if (row.expiresAt.getTime() <= Date.now()) return { ok: false as const, reason: "expired" };
      row.status = "CONSUMED";
      return { ok: true as const };
    },
  };
}

function journal() {
  const byKey = new Map<string, { executionId: string; status: string }>();
  return {
    byKey,
    async begin(input: { idempotencyKey: string; executionId: string }) {
      const existing = byKey.get(input.idempotencyKey);
      if (existing) return { created: false, executionId: existing.executionId, status: existing.status };
      byKey.set(input.idempotencyKey, { executionId: input.executionId, status: "EXECUTING" });
      return { created: true, executionId: input.executionId, status: "EXECUTING" };
    },
    async markStatus(executionId: string, status: string) {
      for (const entry of byKey.values()) if (entry.executionId === executionId) entry.status = status;
    },
  };
}

function writeService(sw: ReturnType<typeof switchStore>, g = google({ id: "draft-1", message: { id: "m1" } })) {
  const approvals = approvalStore();
  const jrnl = journal();
  const a = audit();
  const service = new GoogleWriteService({
    connections: connections(WRITE_SCOPES) as never,
    config: CONFIG,
    audit: a as never,
    rateLimiter: allowAll,
    approvals: approvals as never,
    journal: jrnl as never,
    integrationState: sw.reader,
    gmail: new GmailWriteService({ fetchImpl: g.impl }),
    drive: new DriveWriteService({ fetchImpl: g.impl }),
    calendar: new CalendarWriteService({ fetchImpl: g.impl }),
  });
  return { service, approvals, journal: jrnl, audit: a, google: g };
}

const DRAFT = { to: ["priya@example.com"], subject: "Q3 numbers", body: "Here are the numbers." };
const ctx = (userId = "u1") => ({ userId, source: "frontend" as const });

describe("planning a Google write", () => {
  it("creates an approval when Google is on or no state is recorded", async () => {
    const h = writeService(switchStore());
    const planned = await h.service.plan("gmail.createDraft", DRAFT, ctx());
    expect(planned.success).toBe(true);
    expect(h.approvals.rows.size).toBe(1);
  });

  it("creates nothing when Google is off", async () => {
    const sw = switchStore();
    sw.set("u1", state(false));
    const h = writeService(sw);
    const planned = await h.service.plan("gmail.createDraft", DRAFT, ctx());
    expect(planned.success).toBe(false);
    expect(planned.message).toMatch(/switched off/i);
    expect(h.approvals.rows.size).toBe(0);
  });

  it.each(["{oops", "[]", "{}"])("creates nothing when the state is corrupt (%s)", async (stored) => {
    const sw = switchStore();
    sw.set("u1", stored);
    const h = writeService(sw);
    const planned = await h.service.plan("gmail.createDraft", DRAFT, ctx());
    expect(planned.success).toBe(false);
    expect(planned.message).toBe(integrationStateUnavailableReason("google"));
    expect(h.approvals.rows.size).toBe(0);
  });

  it("creates nothing when the database cannot be read", async () => {
    const sw = switchStore();
    sw.ctl.failReads = true;
    const h = writeService(sw);
    const planned = await h.service.plan("gmail.createDraft", DRAFT, ctx());
    expect(planned.success).toBe(false);
    expect(h.approvals.rows.size).toBe(0);
    expect(JSON.stringify(planned)).not.toMatch(/password authentication/);
  });
});

describe("executing an approved Google write", () => {
  async function planned(h: ReturnType<typeof writeService>, userId = "u1") {
    const result = await h.service.plan("gmail.createDraft", DRAFT, ctx(userId));
    h.approvals.approve(result.approvalId!);
    return result.approvalId!;
  }

  it("still runs once when Google is on", async () => {
    const h = writeService(switchStore());
    const id = await planned(h);
    const result = await h.service.execute(id, ctx());
    expect(result.success).toBe(true);
    expect(h.google.calls).toHaveLength(1);
  });

  it("REFUSES a write approved while Google was on if Google is switched off before it runs", async () => {
    const sw = switchStore();
    const h = writeService(sw);
    const id = await planned(h);

    sw.set("u1", state(false));
    const result = await h.service.execute(id, ctx());

    expect(result.success).toBe(false);
    expect(result.status).toBe("not_connected");
    expect(result.message).toMatch(/switched off/i);
    expect(result.requiredAction).toMatch(/enable google/i);
    // Nothing reached Google, nothing was journaled, and the approval was NOT consumed.
    expect(h.google.calls).toEqual([]);
    expect(h.journal.byKey.size).toBe(0);
    expect(h.approvals.rows.get(id)!.status).toBe("APPROVED");
  });

  it("lets the same approval run, once, after Google is switched back on", async () => {
    const sw = switchStore();
    const h = writeService(sw);
    const id = await planned(h);
    sw.set("u1", state(false));
    expect((await h.service.execute(id, ctx())).success).toBe(false);

    sw.set("u1", state(true));
    expect((await h.service.execute(id, ctx())).success).toBe(true);
    expect(h.google.calls).toHaveLength(1);
    expect(h.approvals.rows.get(id)!.status).toBe("CONSUMED");
    // ... and not a second time.
    expect((await h.service.execute(id, ctx())).success).toBe(false);
    expect(h.google.calls).toHaveLength(1);
  });

  it.each(["{oops", "[]", "7", "{}", '{"enabled":null}'])("refuses when the state turned corrupt (%s), approval unspent", async (stored) => {
    const sw = switchStore();
    const h = writeService(sw);
    const id = await planned(h);
    sw.set("u1", stored);
    const result = await h.service.execute(id, ctx());
    expect(result.success).toBe(false);
    expect(result.message).toBe(integrationStateUnavailableReason("google"));
    expect(h.google.calls).toEqual([]);
    expect(h.approvals.rows.get(id)!.status).toBe("APPROVED");
  });

  it("refuses when the database cannot be read at execution, approval unspent", async () => {
    const sw = switchStore();
    const h = writeService(sw);
    const id = await planned(h);
    sw.ctl.failReads = true;
    const result = await h.service.execute(id, ctx());
    expect(result.success).toBe(false);
    expect(h.google.calls).toEqual([]);
    expect(h.approvals.rows.get(id)!.status).toBe("APPROVED");
    expect(JSON.stringify(result)).not.toMatch(/password authentication/);
  });

  it("audits the refusal with a reason and no secret", async () => {
    const sw = switchStore();
    const h = writeService(sw);
    const id = await planned(h);
    sw.set("u1", state(false));
    await h.service.execute(id, ctx());
    const refusal = h.audit.rows.find((row) => row.metadata?.reason === "integration_disabled");
    expect(refusal).toBeDefined();
    expect(JSON.stringify(h.audit.rows)).not.toMatch(/STAGE2-SECRET|Here are the numbers/);
  });

  it("isolates users: Alice switching Google off does not stop Bob's approved write", async () => {
    const sw = switchStore();
    const h = writeService(sw);
    const aliceId = await planned(h, "alice");
    const bobId = await planned(h, "bob");
    sw.set("alice", state(false));
    expect((await h.service.execute(aliceId, ctx("alice"))).success).toBe(false);
    expect((await h.service.execute(bobId, ctx("bob"))).success).toBe(true);
  });

  it("keeps the existing protections: another user's approval is not found, and a voice session cannot execute", async () => {
    const sw = switchStore();
    const h = writeService(sw);
    const id = await planned(h, "alice");

    const stranger = await h.service.execute(id, ctx("mallory"));
    expect(stranger.success).toBe(false);
    expect(stranger.message).toMatch(/does not exist/i);

    const spoken = await h.service.execute(id, { ...ctx("alice"), voice: true });
    expect(spoken.success).toBe(false);
    expect(spoken.message).toMatch(/voice/i);
    expect(h.google.calls).toEqual([]);
    expect(h.approvals.rows.get(id)!.status).toBe("APPROVED");
  });

  it("does not read the switch for a voice session or an unknown approval: those are refused first", async () => {
    const sw = switchStore();
    const h = writeService(sw);
    await h.service.execute("no-such-approval", ctx("u1"));
    await h.service.execute("no-such-approval", { ...ctx("u1"), voice: true });
    expect(sw.ctl.reads).toEqual([]);
  });
});

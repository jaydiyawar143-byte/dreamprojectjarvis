// ---------------------------------------------------------------------------
// Integration Reliability Stage 2 — the integration-state gate.
//
// REAL here: the gate, the composer, the strict reader, the settle helper, the
// core mapping and strict parser, and `PrismaIntegrationStateRepository` (over a
// double of the one Prisma model it touches, `userSetting`, so what the
// repository ASKS for — the user and the key — is observable).
// DOUBLES: the Prisma model, the shared-connection gate, the log sink.
// ---------------------------------------------------------------------------

import { describe, expect, it, vi } from "vitest";
import {
  integrationDisabledReason,
  integrationStateUnavailableReason,
  type ToolAccessGate,
} from "@jarvis/core";
import { PrismaIntegrationStateRepository } from "@jarvis/db";

import {
  IntegrationStateUnreadableError,
  composeToolAccessGates,
  createIntegrationStateToolGate,
  createStrictEnabledReader,
  integrationStateVerdict,
  settleEnabled,
} from "../src/services/integrations/integration-state-gate.js";
import { createOperationalLog } from "../src/services/observability/operational-log.js";

const KEY = (integration: string) => `integration_state:${integration}`;

/** `userSetting` as a map of "<userId>|<key>" -> stored text, recording every lookup. */
function fakePrisma(rows: Record<string, string>, failWith?: Error) {
  const lookups: Array<{ userId: string; key: string }> = [];
  const prisma = {
    userSetting: {
      findUnique: vi.fn(async ({ where }: { where: { userId_key: { userId: string; key: string } } }) => {
        const { userId, key } = where.userId_key;
        lookups.push({ userId, key });
        if (failWith) throw failWith;
        const value = rows[`${userId}|${key}`];
        return value === undefined ? null : { userId, key, value };
      }),
    },
  };
  return { prisma, lookups };
}

const repoOver = (rows: Record<string, string>, failWith?: Error) => {
  const fake = fakePrisma(rows, failWith);
  return { repo: new PrismaIntegrationStateRepository(fake.prisma as never), ...fake };
};

const state = (enabled: boolean) => JSON.stringify({ enabled, enabledServices: [], lastSuccessfulSyncAt: null });

describe("the repository's strict read", () => {
  it.each<[string, string | undefined, "enabled" | "disabled" | "corrupt"]>([
    ["no row", undefined, "enabled"],
    ["an empty value", "", "enabled"],
    ["enabled", state(true), "enabled"],
    ["disabled", state(false), "disabled"],
    ["malformed JSON", "{oops", "corrupt"],
    ["a JSON array", "[]", "corrupt"],
    ["a JSON primitive", "42", "corrupt"],
    ["an object without enabled", "{}", "corrupt"],
    ["a non-boolean enabled", '{"enabled":"false"}', "corrupt"],
  ])("%s -> %s", async (_label, stored, expected) => {
    const { repo } = repoOver(stored === undefined ? {} : { [`u1|${KEY("meta")}`]: stored });
    await expect(repo.enabledStrict("u1", "meta")).resolves.toBe(expected);
  });

  it("lets a database error through, so no caller can read it as enabled", async () => {
    const { repo } = repoOver({}, new Error("connection refused"));
    await expect(repo.enabledStrict("u1", "meta")).rejects.toThrow("connection refused");
  });

  it("leaves the lenient read as it was: a corrupt value still degrades to enabled there", async () => {
    const { repo } = repoOver({ [`u1|${KEY("meta")}`]: "{oops" });
    await expect(repo.get("u1", "meta")).resolves.toMatchObject({ enabled: true });
  });

  it("repairs a corrupt row on an explicit toggle (patch rewrites a full, valid state)", async () => {
    const written: string[] = [];
    const prisma = {
      userSetting: {
        findUnique: vi.fn(async () => ({ value: "{oops" })),
        upsert: vi.fn(async ({ update }: { update: { value: string } }) => {
          written.push(update.value);
          return {};
        }),
      },
    };
    const repo = new PrismaIntegrationStateRepository(prisma as never);
    await repo.patch("u1", "meta", { enabled: true });
    expect(JSON.parse(written[0]!)).toMatchObject({ enabled: true });
  });
});

describe("the integration-state gate", () => {
  const gateOver = (rows: Record<string, string>, failWith?: Error, log?: ReturnType<typeof createOperationalLog>) => {
    const { repo, lookups } = repoOver(rows, failWith);
    return { gate: createIntegrationStateToolGate({ reader: repo, ...(log ? { log } : {}) }), lookups };
  };

  it("allows a gated tool when there is no row: an integration is on until switched off", async () => {
    const { gate } = gateOver({});
    await expect(gate.check({ toolId: "meta.insights", userId: "u1" })).resolves.toEqual({ allowed: true });
  });

  it("allows a gated tool when the switch is on", async () => {
    const { gate } = gateOver({ [`u1|${KEY("whatsapp")}`]: state(true) });
    await expect(gate.check({ toolId: "whatsapp.send", userId: "u1" })).resolves.toEqual({ allowed: true });
  });

  it("refuses a gated tool when the switch is off, with the fixed sentence", async () => {
    const { gate } = gateOver({ [`u1|${KEY("whatsapp")}`]: state(false) });
    await expect(gate.check({ toolId: "whatsapp.send", userId: "u1" })).resolves.toEqual({
      allowed: false,
      reason: integrationDisabledReason("whatsapp"),
    });
  });

  it.each(["{oops", "[]", "7", "{}", '{"enabled":1}'])("refuses a corrupt value (%s) — never as enabled", async (stored) => {
    const { gate } = gateOver({ [`u1|${KEY("meta")}`]: stored });
    await expect(gate.check({ toolId: "meta.campaigns", userId: "u1" })).resolves.toEqual({
      allowed: false,
      reason: integrationStateUnavailableReason("meta"),
    });
  });

  it("refuses when the database read fails", async () => {
    const { gate } = gateOver({}, new Error("ECONNRESET"));
    await expect(gate.check({ toolId: "maps.search", userId: "u1" })).resolves.toEqual({
      allowed: false,
      reason: integrationStateUnavailableReason("google-maps"),
    });
  });

  it("reads the switch of the user asking, and of the integration the tool belongs to", async () => {
    const { gate, lookups } = gateOver({
      [`alice|${KEY("meta")}`]: state(false),
      // Bob switched a different integration off: it must not touch Meta.
      [`bob|${KEY("whatsapp")}`]: state(false),
    });
    expect((await gate.check({ toolId: "meta.accounts", userId: "alice" })).allowed).toBe(false);
    expect((await gate.check({ toolId: "meta.accounts", userId: "bob" })).allowed).toBe(true);
    expect((await gate.check({ toolId: "whatsapp.send", userId: "alice" })).allowed).toBe(true);
    expect((await gate.check({ toolId: "whatsapp.send", userId: "bob" })).allowed).toBe(false);
    expect(lookups).toEqual([
      { userId: "alice", key: KEY("meta") },
      { userId: "bob", key: KEY("meta") },
      { userId: "alice", key: KEY("whatsapp") },
      { userId: "bob", key: KEY("whatsapp") },
    ]);
  });

  it("does not cache: a toggle takes effect on the very next call", async () => {
    const rows: Record<string, string> = { [`u1|${KEY("meta")}`]: state(false) };
    const { gate } = gateOver(rows);
    expect((await gate.check({ toolId: "meta.ads", userId: "u1" })).allowed).toBe(false);
    rows[`u1|${KEY("meta")}`] = state(true);
    expect((await gate.check({ toolId: "meta.ads", userId: "u1" })).allowed).toBe(true);
    rows[`u1|${KEY("meta")}`] = state(false);
    expect((await gate.check({ toolId: "meta.ads", userId: "u1" })).allowed).toBe(false);
  });

  it("never reads the switch for a tool it does not govern", async () => {
    const { gate, lookups } = gateOver({ [`u1|${KEY("n8n")}`]: state(false) });
    for (const toolId of ["integration.enable", "integration.disable", "integration.status", "capabilities.list", "memory.list", "browser.navigate", "some.unknown.tool"]) {
      await expect(gate.check({ toolId, userId: "u1" })).resolves.toEqual({ allowed: true });
    }
    expect(lookups).toEqual([]);
  });

  it("governs the n8n tools that contact n8n and leaves the local ones alone while n8n is off", async () => {
    const { gate } = gateOver({ [`u1|${KEY("n8n")}`]: state(false) });
    for (const toolId of ["n8n.trigger", "automation.library.sync", "automation.library.allowlist.add"]) {
      expect((await gate.check({ toolId, userId: "u1" })).allowed, toolId).toBe(false);
    }
    for (const toolId of [
      "automation.library.search", "automation.library.status", "automation.library.inspect", "automation.library.allowlist.propose",
      "automation.workflow.match", "automation.draft.create", "automation.draft.revise", "automation.draft.get", "automation.draft.list",
    ]) {
      expect((await gate.check({ toolId, userId: "u1" })).allowed, toolId).toBe(true);
    }
  });

  it("governs the whole MCP family on the mcp switch", async () => {
    const { gate } = gateOver({ [`u1|${KEY("mcp")}`]: state(false) });
    expect((await gate.check({ toolId: "mcp.dates.days_between", userId: "u1" })).allowed).toBe(false);
    expect((await gate.check({ toolId: "mcp.units.convert_length", userId: "u1" })).allowed).toBe(false);
    expect((await gate.check({ toolId: "mcp.units.convert_length", userId: "u2" })).allowed).toBe(true);
  });

  it("puts Google Ads reads, Workspace reads and write planners on the one google switch", async () => {
    const { gate } = gateOver({ [`u1|${KEY("google")}`]: state(false) });
    for (const toolId of ["google.accounts", "gmail.search", "drive.listRecentFiles", "calendar.getEvent", "google.plan.gmail.sendDraft"]) {
      expect((await gate.check({ toolId, userId: "u1" })).allowed, toolId).toBe(false);
    }
  });
});

describe("what a refusal and a log line may contain", () => {
  it("logs ids and a reason kind only — never the stored value or the driver's message", async () => {
    const lines: string[] = [];
    const log = createOperationalLog({ service: "test", write: (line) => lines.push(line) });
    const secretish = "password=hunter2 host=10.0.0.5";
    const { repo } = repoOver({ [`u1|${KEY("meta")}`]: '{"enabled":"SECRET-TOKEN-123"' });
    const failing = repoOver({}, new Error(secretish)).repo;

    expect(await integrationStateVerdict(repo, "u1", "meta", log)).toBe("unavailable");
    expect(await integrationStateVerdict(failing, "u1", "meta", log)).toBe("unavailable");

    const all = lines.join("\n");
    expect(all).toContain("integration_state_unreadable");
    expect(all).toContain("corrupt");
    expect(all).toContain("read_failed");
    expect(all).not.toContain("SECRET-TOKEN-123");
    expect(all).not.toContain("hunter2");
    expect(all).not.toContain("10.0.0.5");
  });

  it("answers with one of two fixed sentences that name no user and no stored text", async () => {
    const { repo } = repoOver({ [`u-secret-id|${KEY("meta")}`]: '{"enabled":"SECRET"' });
    const gate = createIntegrationStateToolGate({ reader: repo });
    const answer = await gate.check({ toolId: "meta.ads", userId: "u-secret-id" });
    expect(answer).toEqual({ allowed: false, reason: integrationStateUnavailableReason("meta") });
    expect(JSON.stringify(answer)).not.toMatch(/SECRET|u-secret-id/);
  });
});

describe("composeToolAccessGates", () => {
  const allow: ToolAccessGate = { check: vi.fn(async () => ({ allowed: true as const })) };
  const refuse = (reason: string): ToolAccessGate => ({ check: vi.fn(async () => ({ allowed: false as const, reason })) });

  it("asks the shared-connection gate FIRST, and never asks the state gate after its refusal", async () => {
    const shared = refuse("Only an owner or admin of your organization can do that.");
    const stateGate: ToolAccessGate = { check: vi.fn(async () => ({ allowed: false as const, reason: "state" })) };
    const composed = composeToolAccessGates([shared, stateGate]);
    await expect(composed.check({ toolId: "meta.campaign.pause", userId: "u1" })).resolves.toEqual({
      allowed: false,
      reason: "Only an owner or admin of your organization can do that.",
    });
    expect(stateGate.check).not.toHaveBeenCalled();
  });

  it("asks the state gate when the shared gate allows, and returns its refusal", async () => {
    const stateGate = refuse(integrationDisabledReason("meta"));
    const composed = composeToolAccessGates([allow, stateGate]);
    await expect(composed.check({ toolId: "meta.ads", userId: "u1" })).resolves.toEqual({
      allowed: false,
      reason: integrationDisabledReason("meta"),
    });
  });

  it("allows only when every gate allows", async () => {
    await expect(composeToolAccessGates([allow, allow]).check({ toolId: "x", userId: "u1" })).resolves.toEqual({ allowed: true });
  });

  it("refuses, with a fixed sentence, when a gate throws", async () => {
    const throwing: ToolAccessGate = { check: vi.fn(async () => { throw new Error("db password=hunter2"); }) };
    const answer = await composeToolAccessGates([throwing, allow]).check({ toolId: "x", userId: "u1" });
    expect(answer.allowed).toBe(false);
    expect(JSON.stringify(answer)).not.toContain("hunter2");
  });

  it("passes the authenticated user and the tool to each gate unchanged", async () => {
    const spy: ToolAccessGate = { check: vi.fn(async () => ({ allowed: true as const })) };
    await composeToolAccessGates([spy]).check({ toolId: "meta.ads", userId: "user-42" });
    expect(spy.check).toHaveBeenCalledWith({ toolId: "meta.ads", userId: "user-42" });
  });
});

describe("the strict reader the Google services use", () => {
  it("answers true for enabled and for no row, false for disabled", async () => {
    const reader = createStrictEnabledReader(repoOver({ [`u1|${KEY("google")}`]: state(false) }).repo);
    await expect(reader.isEnabled("u1", "google")).resolves.toBe(false);
    await expect(reader.isEnabled("u2", "google")).resolves.toBe(true);
  });

  it("throws on a corrupt value, so a service cannot read it as enabled", async () => {
    const reader = createStrictEnabledReader(repoOver({ [`u1|${KEY("google")}`]: "[" }).repo);
    await expect(reader.isEnabled("u1", "google")).rejects.toBeInstanceOf(IntegrationStateUnreadableError);
  });

  it("settleEnabled turns a throw into 'unavailable' and never into 'enabled'", async () => {
    const corrupt = createStrictEnabledReader(repoOver({ [`u1|${KEY("google")}`]: "[" }).repo);
    const failing = createStrictEnabledReader(repoOver({}, new Error("down")).repo);
    const off = createStrictEnabledReader(repoOver({ [`u1|${KEY("google")}`]: state(false) }).repo);
    const on = createStrictEnabledReader(repoOver({}).repo);
    expect(await settleEnabled(corrupt, "u1", "google")).toBe("unavailable");
    expect(await settleEnabled(failing, "u1", "google")).toBe("unavailable");
    expect(await settleEnabled(off, "u1", "google")).toBe("disabled");
    expect(await settleEnabled(on, "u1", "google")).toBe("enabled");
  });
});

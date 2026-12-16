// ---------------------------------------------------------------------------
// Integration Reliability Stage 2 — the Integration Center must not show an
// unreadable switch as "enabled".
//
// The tools refuse an integration whose switch cannot be read (never treat it as
// on). If the status view still said "enabled", the Center would describe a
// state the system is not acting on. So the one service every surface goes
// through reports `stateUnreadable`, health ERROR and a fixed explanation, and
// offers no action as available. `enable` (the Repair button) rewrites the
// switch as valid, and `disable` does too — an explicit toggle must always work.
//
// REAL: `IntegrationCommandService` and the core strict parser. DOUBLES: the
// state store (lenient `get` like the real one, plus the strict `readStrict`),
// credentials, audit, rate limiter.
// ---------------------------------------------------------------------------

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  INTEGRATION_STATE_UNREADABLE_DETAIL,
  parseIntegrationStateStrict,
  type IntegrationView,
} from "@jarvis/core";
import {
  IntegrationCommandService,
  type IntegrationStatePort,
  type RateLimitPort,
} from "../src/services/integrations/command-service.js";
import { __resetIntegrationChecks } from "../src/services/integration-registry.js";
import { accessOver, memoryTenancy, unlimitedTestBudget } from "./helpers/shared-access.js";

type Stored = { enabled: boolean; enabledServices: string[]; lastSuccessfulSyncAt: string | null };

/** Stored text per `user:integration`; `get` degrades corrupt to enabled (like the real lenient read), `readStrict` does not. */
function stateStore(options: { withStrict?: boolean } = {}) {
  const raw = new Map<string, string>();
  const ctl = { failStrict: false };
  const key = (u: string, i: string) => `${u}:${i}`;
  const lenient = (value: string | undefined): Stored => {
    const reading = parseIntegrationStateStrict(value ?? null);
    const parsed = reading.status === "enabled" || reading.status === "disabled" ? (JSON.parse(value!) as Partial<Stored>) : {};
    return {
      enabled: reading.status === "disabled" ? false : true,
      enabledServices: Array.isArray(parsed.enabledServices) ? parsed.enabledServices : [],
      lastSuccessfulSyncAt: typeof parsed.lastSuccessfulSyncAt === "string" ? parsed.lastSuccessfulSyncAt : null,
    };
  };
  const port: IntegrationStatePort = {
    async get(u, i) { return lenient(raw.get(key(u, i))); },
    async patch(u, i, changes) {
      const next = { ...lenient(raw.get(key(u, i))), ...changes };
      raw.set(key(u, i), JSON.stringify(next));
      return next;
    },
    async clear(u, i) { raw.delete(key(u, i)); },
    ...(options.withStrict === false
      ? {}
      : {
          async readStrict(u: string, i: string) {
            if (ctl.failStrict) throw new Error("connection lost");
            return parseIntegrationStateStrict(raw.get(key(u, i)) ?? null);
          },
        }),
  };
  return { port, raw, ctl, set: (u: string, i: string, value: string) => raw.set(key(u, i), value) };
}

const allowAll: RateLimitPort = { async check(_u, _b, limit) { return { allowed: true, currentCount: 0, limit }; } };

function build(state: IntegrationStatePort) {
  const tenancy = memoryTenancy({
    owners: { "meta/ads": "org-1" },
    members: [
      { userId: "owner", tenantId: "org-1", role: "owner" },
      { userId: "member", tenantId: "org-1", role: "member" },
    ],
  });
  return new IntegrationCommandService({
    credentials: { async read() { return null; }, async write() {}, async remove() {} },
    state,
    audit: { log: vi.fn(async () => undefined), query: vi.fn(async () => []) } as never,
    rateLimiter: allowAll,
    testBudget: unlimitedTestBudget,
    sharedAccess: accessOver(tenancy),
    googleConnections: null,
    oauthStates: null,
    googleConfig: () => null,
    mapsUsage: async () => null,
  });
}

const view = async (svc: IntegrationCommandService, userId: string, integration: string): Promise<IntegrationView> => {
  const result = await svc.execute({ command: "status", integration } as never, { userId, source: "frontend" });
  expect(result.ok).toBe(true);
  return (result as { data: IntegrationView }).data;
};

beforeEach(() => __resetIntegrationChecks());

describe("an unreadable switch is STATUS UNAVAILABLE, never enabled", () => {
  it.each(["{broken", "[]", "42", "{}", '{"enabled":"yes"}'])("flags a corrupt value (%s)", async (stored) => {
    const state = stateStore();
    state.set("owner", "meta", stored);
    const v = await view(build(state.port), "owner", "meta");

    expect(v.stateUnreadable).toBe(true);
    expect(v.health).toBe("ERROR");
    expect(v.detail).toBe(INTEGRATION_STATE_UNREADABLE_DETAIL);
    expect(v.actions.every((a) => a.available === false)).toBe(true);
    // The fixed explanation names a recovery, and nothing that was stored.
    expect(v.detail).toMatch(/Repair/);
    expect(v.detail).not.toContain(stored);
  });

  it("flags a switch that cannot be read at all (the strict read fails)", async () => {
    const state = stateStore();
    state.ctl.failStrict = true;
    const v = await view(build(state.port), "owner", "meta");
    expect(v.stateUnreadable).toBe(true);
    expect(v.health).toBe("ERROR");
  });

  it("does not flag a missing, enabled or disabled switch", async () => {
    const state = stateStore();
    const svc = build(state.port);

    const missing = await view(svc, "owner", "meta");
    state.set("owner", "meta", JSON.stringify({ enabled: true, enabledServices: [], lastSuccessfulSyncAt: null }));
    const enabled = await view(svc, "owner", "meta");
    state.set("owner", "meta", JSON.stringify({ enabled: false, enabledServices: [], lastSuccessfulSyncAt: null }));
    const disabled = await view(svc, "owner", "meta");

    for (const v of [missing, enabled, disabled]) expect("stateUnreadable" in v).toBe(false);
    expect(missing.health).not.toBe("DISABLED");
    expect(enabled.health).not.toBe("DISABLED");
    expect(disabled.health).toBe("DISABLED");
    expect(disabled.connection).toBe("DISABLED");
  });

  it("flags only the integration whose switch is unreadable", async () => {
    const state = stateStore();
    state.set("owner", "meta", "{broken");
    const svc = build(state.port);
    expect((await view(svc, "owner", "meta")).stateUnreadable).toBe(true);
    expect("stateUnreadable" in (await view(svc, "owner", "google"))).toBe(false);
  });

  it("is per user: another user's unreadable switch is not mine", async () => {
    const state = stateStore();
    state.set("member", "meta", "{broken");
    const svc = build(state.port);
    expect((await view(svc, "member", "meta")).stateUnreadable).toBe(true);
    expect("stateUnreadable" in (await view(svc, "owner", "meta"))).toBe(false);
  });

  it("keeps the explanation for a member whose role sees a reduced shared view", async () => {
    const state = stateStore();
    state.set("member", "meta", "{broken");
    const v = await view(build(state.port), "member", "meta");
    expect(v.stateUnreadable).toBe(true);
    expect(v.detail).toBe(INTEGRATION_STATE_UNREADABLE_DETAIL);
  });

  it("appears in the list the Center loads", async () => {
    const state = stateStore();
    state.set("owner", "meta", "{broken");
    const result = await build(state.port).execute({ command: "list", integration: null }, { userId: "owner", source: "frontend" });
    expect(result.ok).toBe(true);
    const views = (result as { data: { integrations: IntegrationView[] } }).data.integrations;
    expect(views.find((x) => x.id === "meta")?.stateUnreadable).toBe(true);
    expect(result.message).toMatch(/needing attention/);
    expect(views.filter((x) => x.stateUnreadable)).toHaveLength(1);
  });

  it("behaves as before for a state store that cannot read strictly", async () => {
    const state = stateStore({ withStrict: false });
    state.set("owner", "meta", "{broken");
    expect("stateUnreadable" in (await view(build(state.port), "owner", "meta"))).toBe(false);
  });
});

describe("the recovery action works on a corrupt switch", () => {
  it("enable rewrites it as valid and enabled; the flag is gone on the next status", async () => {
    const state = stateStore();
    state.set("owner", "meta", "{broken");
    const svc = build(state.port);

    const result = await svc.execute({ command: "enable", integration: "meta" }, { userId: "owner", source: "frontend" });
    expect(result.ok).toBe(true);
    expect(parseIntegrationStateStrict(state.raw.get("owner:meta")!)).toEqual({ status: "enabled" });
    expect("stateUnreadable" in (await view(svc, "owner", "meta"))).toBe(false);
  });

  it("disable also rewrites it as valid (now off), so an explicit choice always works", async () => {
    const state = stateStore();
    state.set("owner", "meta", "[1,2]");
    const svc = build(state.port);
    const result = await svc.execute({ command: "disable", integration: "meta" }, { userId: "owner", source: "frontend" });
    expect(result.ok).toBe(true);
    expect(parseIntegrationStateStrict(state.raw.get("owner:meta")!)).toEqual({ status: "disabled" });
    const v = await view(svc, "owner", "meta");
    expect(v.health).toBe("DISABLED");
    expect("stateUnreadable" in v).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// n8n remediation, Phase A — configuration consistency and the health cache.
//
// B. The health check validated n8n with `createN8nConfig()`, while the command
//    service decided "connected" and "may trigger" from raw variable presence.
//    A base URL with no scheme was therefore CONNECTED with the trigger granted
//    on one surface and an error on the other, and a missing callback secret
//    still granted `workflow_execute`. Both now read ONE inspection.
//
// C. A verdict from a connection test was cached per user for ten minutes and
//    shown again after the connection had been reassigned to another
//    Organization. It is now remembered under the owner it was observed under,
//    and dropped when that owner is no longer the one read for the caller.
//
// Nothing here reaches n8n: `fetch` is a spy that answers locally. Nothing reads
// a .env file or a database; the environment is stubbed per case.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IntegrationCommandContext, IntegrationView } from "@jarvis/core";
import { inspectN8nConfig } from "@jarvis/n8n";
import {
  IntegrationCommandService,
  type CredentialPort,
  type IntegrationStatePort,
  type RateLimitPort,
} from "../src/services/integrations/command-service.js";
import { __resetIntegrationChecks, runCheck } from "../src/services/integration-registry.js";
import { accessOver, memoryTenancy, unlimitedTestBudget } from "./helpers/shared-access.js";

const KEY = "N8N-API-KEY-VALUE-1234567890";
const CALLBACK = "N8N-CALLBACK-VALUE-0987654321";
const URL_OK = "https://n8n.example.test";

const ORG_A = "org-a";
const ORG_B = "org-b";
const DUAL = "dual-admin";
const ONLY_A = "only-a-admin";

const NAMES = ["N8N_BASE_URL", "N8N_API_KEY", "N8N_CALLBACK_SECRET", "N8N_TIMEOUT_MS"] as const;

function env(values: Partial<Record<(typeof NAMES)[number], string>>): void {
  for (const name of NAMES) vi.stubEnv(name, values[name] ?? undefined);
}

function stateStore(): IntegrationStatePort {
  const rows = new Map<string, { enabled: boolean; enabledServices: string[]; lastSuccessfulSyncAt: string | null }>();
  const fresh = () => ({ enabled: true, enabledServices: [] as string[], lastSuccessfulSyncAt: null as string | null });
  return {
    async get(userId, integration) {
      return { ...(rows.get(`${userId}:${integration}`) ?? fresh()) };
    },
    async patch(userId, integration, changes) {
      const next = { ...(rows.get(`${userId}:${integration}`) ?? fresh()), ...changes };
      rows.set(`${userId}:${integration}`, next);
      return { ...next };
    },
    async clear(userId, integration) {
      rows.delete(`${userId}:${integration}`);
    },
  };
}

const noCredentials: CredentialPort = { read: async () => null, write: async () => {}, remove: async () => {} };
const allowAll: RateLimitPort = { check: async (_u, _b, limit) => ({ allowed: true, currentCount: 0, limit }) };

function organization() {
  return memoryTenancy({
    owners: { "n8n/rest": ORG_A },
    members: [
      { userId: DUAL, tenantId: ORG_A, role: "admin" },
      { userId: DUAL, tenantId: ORG_B, role: "admin" },
      { userId: ONLY_A, tenantId: ORG_A, role: "admin" },
    ],
  });
}

function serviceOver(tenancy = organization()) {
  const service = new IntegrationCommandService({
    credentials: noCredentials,
    state: stateStore(),
    audit: { log: async () => {}, query: async () => [] } as never,
    rateLimiter: allowAll,
    googleConnections: null,
    oauthStates: null,
    googleConfig: () => null,
    mapsUsage: async () => ({ used: 0, limit: 10000, percentUsed: 0, level: "ok", blocked: false }),
    sharedAccess: accessOver(tenancy),
    testBudget: unlimitedTestBudget,
  });
  return { service, tenancy };
}

const as = (userId: string): IntegrationCommandContext => ({ userId, role: "owner", source: "frontend" });

async function view(service: IntegrationCommandService, userId: string): Promise<IntegrationView> {
  const result = await service.execute({ command: "status", integration: "n8n" }, as(userId));
  if (!result.ok) throw new Error(`status refused: ${result.code}`);
  return result.data as IntegrationView;
}

const grant = (v: IntegrationView, id: string) => v.permissions.find((p) => p.id === id)?.granted;

let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  __resetIntegrationChecks();
  fetchSpy = vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } }));
  vi.stubGlobal("fetch", fetchSpy);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// B — one configuration verdict
// ---------------------------------------------------------------------------

describe("B — the inspection is the one verdict", () => {
  it("is VALID only when all three are set and the schema accepts them", () => {
    expect(inspectN8nConfig({ N8N_BASE_URL: URL_OK, N8N_API_KEY: KEY, N8N_CALLBACK_SECRET: CALLBACK })).toMatchObject({ state: "VALID", invalid: [] });
  });

  it.each([
    [{}, "NOT_CONFIGURED"],
    [{ N8N_BASE_URL: URL_OK }, "PARTIAL"],
    [{ N8N_BASE_URL: URL_OK, N8N_API_KEY: KEY }, "PARTIAL"], // no callback secret
    [{ N8N_CALLBACK_SECRET: CALLBACK }, "PARTIAL"], // a lone secret
    [{ N8N_BASE_URL: "n8n-without-scheme.test", N8N_API_KEY: KEY, N8N_CALLBACK_SECRET: CALLBACK }, "INVALID"],
    [{ N8N_BASE_URL: URL_OK, N8N_API_KEY: KEY, N8N_CALLBACK_SECRET: CALLBACK, N8N_TIMEOUT_MS: "soon" }, "INVALID"],
    [{ N8N_BASE_URL: URL_OK, N8N_API_KEY: KEY, N8N_CALLBACK_SECRET: CALLBACK, N8N_TIMEOUT_MS: "999999" }, "INVALID"],
  ] as const)("%j is %s", (variables, state) => {
    expect(inspectN8nConfig(variables).state).toBe(state);
  });

  it("names the invalid FIELD and never a value", () => {
    const inspection = inspectN8nConfig({ N8N_BASE_URL: "n8n-without-scheme.test", N8N_API_KEY: KEY, N8N_CALLBACK_SECRET: CALLBACK });
    expect(inspection.invalid).toEqual(["baseUrl"]);
    expect(inspection.usable).toEqual({ baseUrl: false, apiKey: true, callbackSecret: true });
    expect(inspection.present.baseUrl).toBe(true); // present, and still not usable
    const shown = JSON.stringify(inspection);
    for (const secret of [KEY, CALLBACK, "n8n-without-scheme.test"]) expect(shown).not.toContain(secret);
  });

  it("reads the environment it is GIVEN, not the process's", () => {
    env({ N8N_BASE_URL: URL_OK, N8N_API_KEY: KEY, N8N_CALLBACK_SECRET: CALLBACK });
    expect(inspectN8nConfig({}).state).toBe("NOT_CONFIGURED");
    expect(inspectN8nConfig().state).toBe("VALID");
  });
});

describe("B — status, permissions and health agree", () => {
  const SCENARIOS: Array<{ name: string; vars: Partial<Record<(typeof NAMES)[number], string>>; usable: boolean; connection: string }> = [
    { name: "valid configuration", vars: { N8N_BASE_URL: URL_OK, N8N_API_KEY: KEY, N8N_CALLBACK_SECRET: CALLBACK }, usable: true, connection: "CONNECTED" },
    { name: "nothing configured", vars: {}, usable: false, connection: "NOT_CONNECTED" },
    { name: "invalid base URL", vars: { N8N_BASE_URL: "n8n-without-scheme.test", N8N_API_KEY: KEY, N8N_CALLBACK_SECRET: CALLBACK }, usable: false, connection: "PARTIAL" },
    { name: "missing callback secret", vars: { N8N_BASE_URL: URL_OK, N8N_API_KEY: KEY }, usable: false, connection: "PARTIAL" },
    { name: "missing API key", vars: { N8N_BASE_URL: URL_OK, N8N_CALLBACK_SECRET: CALLBACK }, usable: false, connection: "PARTIAL" },
    { name: "only a callback secret", vars: { N8N_CALLBACK_SECRET: CALLBACK }, usable: false, connection: "PARTIAL" },
    { name: "invalid timeout", vars: { N8N_BASE_URL: URL_OK, N8N_API_KEY: KEY, N8N_CALLBACK_SECRET: CALLBACK, N8N_TIMEOUT_MS: "soon" }, usable: false, connection: "PARTIAL" },
  ];

  it.each(SCENARIOS)("$name: connection, trigger grant and health all say the same thing", async ({ vars, usable, connection }) => {
    env(vars);
    const { service } = serviceOver();
    const v = await view(service, ONLY_A);

    expect(v.connection).toBe(connection);
    expect(grant(v, "workflow_read")).toBe(usable);
    expect(grant(v, "workflow_execute")).toBe(usable);

    // The health check, which validates with createN8nConfig(), reaches the same verdict.
    const health = await runCheck(ONLY_A, "n8n", {} as never);
    const configurationAccepted = !["CONFIG_REQUIRED"].includes(health!.health) && !/configuration is invalid/.test(health!.detail);
    expect(configurationAccepted).toBe(usable);
    if (usable) expect(health!.health).toBe("CONNECTED");
  });

  it("an invalid URL is reported as invalid by name, not as not configured", async () => {
    env({ N8N_BASE_URL: "n8n-without-scheme.test", N8N_API_KEY: KEY, N8N_CALLBACK_SECRET: CALLBACK });
    const health = await runCheck(ONLY_A, "n8n", {} as never);
    expect(health!.health).toBe("ERROR");
    expect(health!.detail).toMatch(/configuration is invalid/);
    expect(health!.detail).toMatch(/baseUrl/);
  });

  it("lists the invalid and the missing settings as missing, and the usable ones as set", async () => {
    env({ N8N_BASE_URL: "n8n-without-scheme.test", N8N_API_KEY: KEY });
    const v = await view(serviceOver().service, ONLY_A);
    expect([...v.missingConfig].sort()).toEqual(["baseUrl", "callbackSecret"].sort());
  });

  it("never lets a setting's value, a secret or an error text reach a view, a result or a health detail", async () => {
    const urlWithoutScheme = "n8n-without-scheme.test";
    env({ N8N_BASE_URL: urlWithoutScheme, N8N_API_KEY: KEY, N8N_CALLBACK_SECRET: CALLBACK });
    const { service } = serviceOver();

    const surfaces = [
      JSON.stringify(await view(service, ONLY_A)),
      JSON.stringify(await service.execute({ command: "getPermissions", integration: "n8n" }, as(ONLY_A))),
      JSON.stringify(await service.execute({ command: "testConnection", integration: "n8n" }, as(ONLY_A))),
      JSON.stringify(await runCheck(ONLY_A, "n8n", {} as never)),
    ];
    for (const shown of surfaces) {
      for (const secret of [KEY, CALLBACK]) expect(shown).not.toContain(secret);
      // The value of the invalid URL is not echoed either — only that it is invalid.
      expect(shown).not.toContain(urlWithoutScheme);
    }
  });

  it("makes no provider request for any configuration that is not valid", async () => {
    for (const { vars, usable } of SCENARIOS.filter((s) => !s.usable)) {
      env(vars);
      await runCheck(ONLY_A, "n8n", {} as never);
      expect(usable).toBe(false);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// C — a verdict is never shown under a different owner
// ---------------------------------------------------------------------------

describe("C — the cached verdict follows the owner", () => {
  beforeEach(() => env({ N8N_BASE_URL: URL_OK, N8N_API_KEY: KEY, N8N_CALLBACK_SECRET: CALLBACK }));

  it("is UNVERIFIED before any successful test (unchanged)", async () => {
    expect((await view(serviceOver().service, DUAL)).health).toBe("UNVERIFIED");
  });

  it("is NOT evicted by looking at some other integration, or at the whole list", async () => {
    // Every view is built from the full registry listing, so describing Meta or
    // WhatsApp also describes n8n — without an n8n owner in hand. That must not
    // be read as "the owner changed" and throw away a verdict that is still true.
    const { service } = serviceOver();
    await service.execute({ command: "testConnection", integration: "n8n" }, as(DUAL));
    expect((await view(service, DUAL)).health).toBe("CONNECTED");

    for (const integration of ["whatsapp", "meta", "omniroute", "google-maps"] as const) {
      await service.execute({ command: "status", integration }, as(DUAL));
    }
    await service.execute({ command: "list", integration: null }, as(DUAL));

    expect((await view(service, DUAL)).health).toBe("CONNECTED");
  });

  it("is remembered after a successful test, for the same owner (unchanged)", async () => {
    const { service } = serviceOver();
    const tested = await service.execute({ command: "testConnection", integration: "n8n" }, as(DUAL));
    expect(tested.ok).toBe(true);
    expect((await view(service, DUAL)).health).toBe("CONNECTED");
    expect((await view(service, DUAL)).health).toBe("CONNECTED"); // still, on a second read
  });

  it("is DROPPED when the connection is reassigned to another Organization the caller is in", async () => {
    const { service, tenancy } = serviceOver();
    await service.execute({ command: "testConnection", integration: "n8n" }, as(DUAL));
    expect((await view(service, DUAL)).health).toBe("CONNECTED");

    // The operator reassigns the connection. No restart, no call through this service.
    tenancy.setOwner("n8n", "rest", ORG_B);

    const after = await view(service, DUAL);
    expect(after.health).toBe("UNVERIFIED");
    expect(after.connection).toBe("CONNECTED"); // it is set up — it has not been verified under its new owner
  });

  it("does not come back when ownership returns: the old verdict is gone", async () => {
    const { service, tenancy } = serviceOver();
    await service.execute({ command: "testConnection", integration: "n8n" }, as(DUAL));
    tenancy.setOwner("n8n", "rest", ORG_B);
    expect((await view(service, DUAL)).health).toBe("UNVERIFIED");
    tenancy.setOwner("n8n", "rest", ORG_A);
    expect((await view(service, DUAL)).health).toBe("UNVERIFIED");
  });

  it("is verified again by a fresh test under the new owner", async () => {
    const { service, tenancy } = serviceOver();
    await service.execute({ command: "testConnection", integration: "n8n" }, as(DUAL));
    tenancy.setOwner("n8n", "rest", ORG_B);
    expect((await service.execute({ command: "testConnection", integration: "n8n" }, as(DUAL))).ok).toBe(true);
    expect((await view(service, DUAL)).health).toBe("CONNECTED");
  });

  it("is not shown to a caller who is no longer in the owning Organization (unchanged: one fixed 'not available' view)", async () => {
    const { service, tenancy } = serviceOver();
    await service.execute({ command: "testConnection", integration: "n8n" }, as(ONLY_A));
    tenancy.setOwner("n8n", "rest", ORG_B);
    const after = await view(service, ONLY_A);
    expect(after.health).not.toBe("CONNECTED");
    expect(JSON.stringify(after)).not.toContain("n8n.example.test");
  });

  it("is dropped when the configuration in force changes", async () => {
    const { service } = serviceOver();
    await service.execute({ command: "testConnection", integration: "n8n" }, as(DUAL));
    expect((await view(service, DUAL)).health).toBe("CONNECTED");

    vi.stubEnv("N8N_BASE_URL", "https://other-n8n.example.test");
    expect((await view(service, DUAL)).health).toBe("UNVERIFIED");
  });

  it("reads the current owner and membership on every view, as before", async () => {
    const { service, tenancy } = serviceOver();
    await view(service, DUAL);
    const before = tenancy.reads.owners;
    await view(service, DUAL);
    expect(tenancy.reads.owners).toBeGreaterThan(before);
  });

  it("makes no provider call to decide any of this beyond the test the caller asked for", async () => {
    const { service, tenancy } = serviceOver();
    await service.execute({ command: "testConnection", integration: "n8n" }, as(DUAL));
    const calls = fetchSpy.mock.calls.length;
    tenancy.setOwner("n8n", "rest", ORG_B);
    await view(service, DUAL);
    await view(service, DUAL);
    expect(fetchSpy.mock.calls.length).toBe(calls);
  });
});

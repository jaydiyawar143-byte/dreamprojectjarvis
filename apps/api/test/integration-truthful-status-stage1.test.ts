// ---------------------------------------------------------------------------
// Integration Reliability, Stage 1 — status that matches what actually runs.
//
// Two things were reported as working that are not:
//
//   • Meta credentials a user stores. The Meta tools are built once from the
//     deployment's environment and nothing ever reads a stored credential, yet
//     the stored set made the integration "CONNECTED", its capabilities
//     "available", its test result "CONNECTED", and the page said it would
//     apply at the next restart. It never does.
//   • Three Google Ads fields (developer token, customer id, manager id). They
//     are validated and stored, and no code reads them.
//
// These tests pin the truthful versions at the one service every surface goes
// through, and at the legacy /credentials route that has its own wording. No
// per-user credential is wired into any tool here, and none is expected to be.
// ---------------------------------------------------------------------------

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { EncryptionService, generateKey, parseKey } from "@jarvis/security";
import { INTEGRATION_CATALOG, type IntegrationView } from "@jarvis/core";
import {
  IntegrationCommandService,
  type CredentialPort,
  type IntegrationStatePort,
  type RateLimitPort,
} from "../src/services/integrations/command-service.js";
import { __resetIntegrationChecks } from "../src/services/integration-registry.js";
import { createCredentialsRouter } from "../src/routes/credentials.js";
import {
  accessOver,
  memoryTenancy,
  unlimitedTestBudget,
  type MemoryTenancy,
} from "./helpers/shared-access.js";

const ORG = "org-stage1";
const STORED_TOKEN = "STORED-META-TOKEN-SECRET";
const DEPLOYMENT_TOKEN = "DEPLOYMENT-META-TOKEN-SECRET";
const STORED_ACCOUNT = "act_111";
const DEPLOYMENT_ACCOUNT = "act_777777";
const NOT_USED = "do not use stored credentials";

// ---------------------------------------------------------------------------
// The service, with real access rules over an in-memory tenancy
// ---------------------------------------------------------------------------

function credentialStore(seed: Record<string, Record<string, string>> = {}): CredentialPort {
  const data = { ...seed };
  return {
    async read(_u, p) {
      return data[p] ? { ...data[p] } : null;
    },
    async write(_u, p, v) {
      data[p] = { ...v };
    },
    async remove(_u, p) {
      delete data[p];
    },
  };
}

function stateStore(): IntegrationStatePort {
  const rows = new Map<string, { enabled: boolean; enabledServices: string[]; lastSuccessfulSyncAt: string | null }>();
  const fresh = () => ({ enabled: true, enabledServices: [], lastSuccessfulSyncAt: null });
  return {
    async get(u, i) {
      return { ...(rows.get(`${u}:${i}`) ?? fresh()) };
    },
    async patch(u, i, c) {
      const next = { ...(rows.get(`${u}:${i}`) ?? fresh()), ...c };
      rows.set(`${u}:${i}`, next);
      return { ...next };
    },
    async clear(u, i) {
      rows.delete(`${u}:${i}`);
    },
  };
}

const allowAll: RateLimitPort = {
  async check(_u, _b, limit) {
    return { allowed: true, currentCount: 0, limit };
  },
};

let tenancy: MemoryTenancy;
let fetchSpy: ReturnType<typeof vi.fn>;

function service(stored: Record<string, Record<string, string>> = {}) {
  return new IntegrationCommandService({
    credentials: credentialStore(stored),
    state: stateStore(),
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

const storedMeta = { meta: { accessToken: STORED_TOKEN, adAccountId: STORED_ACCOUNT } };

async function status(svc: IntegrationCommandService, userId: string, integration: "meta" | "google"): Promise<IntegrationView> {
  const result = await svc.execute({ command: "status", integration }, { userId, source: "frontend" });
  expect(result.ok).toBe(true);
  return (result as { data: IntegrationView }).data;
}

/** Nothing in an answer may carry a credential, whoever asked. */
function expectNoSecrets(value: unknown) {
  const text = JSON.stringify(value);
  for (const secret of [STORED_TOKEN, DEPLOYMENT_TOKEN]) expect(text).not.toContain(secret);
}

beforeEach(() => {
  __resetIntegrationChecks();
  tenancy = memoryTenancy({
    owners: { "meta/ads": ORG },
    members: [
      { userId: "owner", tenantId: ORG, role: "owner" },
      { userId: "member", tenantId: ORG, role: "member" },
    ],
  });
  vi.stubEnv("META_ACCESS_TOKEN", DEPLOYMENT_TOKEN);
  vi.stubEnv("META_AD_ACCOUNT_ID", DEPLOYMENT_ACCOUNT);
  fetchSpy = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: "act_1", account_id: "1" }] }), { status: 200 }));
  vi.stubGlobal("fetch", fetchSpy);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------

describe("Meta — stored credentials are never reported as what the tools use", () => {
  it("is not connected when the caller has only stored credentials and the deployment has none", async () => {
    vi.stubEnv("META_ACCESS_TOKEN", "");
    vi.stubEnv("META_AD_ACCOUNT_ID", "");
    const view = await status(service(storedMeta), "someone", "meta");

    expect(view.connection).toBe("PARTIAL");
    expect(view.connection).not.toBe("CONNECTED");
    expect(view.health).not.toBe("CONNECTED");
    expect(view.effectiveSource).toBe("none (stored credentials are not used by Meta tools)");
    expect(view.detail).toContain(NOT_USED);
    // Nothing the tools could run is available, and nothing is offered as such.
    expect(view.actions.every((action) => action.available === false)).toBe(true);
    expectNoSecrets(view);
  });

  it("does not mention, or borrow, the deployment's connection for a caller outside the owning Organization", async () => {
    const view = await status(service(storedMeta), "outsider", "meta");

    expect(view.connection).toBe("PARTIAL");
    expect(view.health).not.toBe("CONNECTED");
    expect(view.effectiveSource).toBe("none (stored credentials are not used by Meta tools)");
    expect(view.actions.every((action) => action.available === false)).toBe(true);
    // An outsider with credentials of their own sees what they would on a
    // deployment that has no shared Meta connection.
    const text = JSON.stringify(view);
    expect(text).not.toContain(DEPLOYMENT_ACCOUNT);
    expect(text).not.toContain("server environment");
    expectNoSecrets(view);
  });

  it("reports the deployment's connection as the source for the owning Organization, and says stored credentials are not it", async () => {
    const view = await status(service(storedMeta), "owner", "meta");

    expect(view.connection).toBe("CONNECTED");
    expect(view.effectiveSource).toBe("server environment");
    expect(view.detail).toContain(NOT_USED);
    // Present is not verified: still unverified until something is tested.
    expect(view.health).toBe("UNVERIFIED");
    // The only account shown is the caller's own stored one, marked as unused —
    // the deployment's account id is an operator identifier and is not added
    // to a personal view.
    expect(view.account).toEqual({ label: STORED_ACCOUNT, detail: "Stored only — not used by JARVIS's Meta tools" });
    expect(JSON.stringify(view)).not.toContain(DEPLOYMENT_ACCOUNT);
    expectNoSecrets(view);
  });

  it("represents a deployment-only connection accurately, and verifies it only when asked", async () => {
    const svc = service();
    const before = await status(svc, "owner", "meta");
    expect(before.connection).toBe("CONNECTED");
    expect(before.effectiveSource).toBe("server environment");
    expect(before.health).toBe("UNVERIFIED");

    const tested = await svc.execute({ command: "testConnection", integration: "meta" }, { userId: "owner", source: "frontend" });
    expect(tested.ok).toBe(true);
    expect((tested as { data: { health: string } }).data.health).toBe("CONNECTED");
    expect((await status(svc, "owner", "meta")).health).toBe("CONNECTED");
  });

  it("a passing test of the caller's OWN token is DEGRADED, never CONNECTED, and the status agrees afterwards", async () => {
    const svc = service(storedMeta);
    const tested = await svc.execute({ command: "testConnection", integration: "meta" }, { userId: "owner", source: "frontend" });

    expect(tested.ok).toBe(true);
    const data = (tested as { data: { health: string; detail: string } }).data;
    expect(data.health).toBe("DEGRADED");
    expect(data.detail).toContain(NOT_USED);
    expectNoSecrets(tested);

    const after = await status(svc, "owner", "meta");
    expect(after.health).toBe("DEGRADED");
    expect(after.health).not.toBe("CONNECTED");
    expectNoSecrets(after);
  });

  it("a failing test of the caller's own token is an error, with no credential in it", async () => {
    fetchSpy.mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: { message: "Invalid OAuth access token.", type: "OAuthException", code: 190 } }), {
          status: 401,
        })
    );
    const svc = service(storedMeta);
    const tested = await svc.execute({ command: "testConnection", integration: "meta" }, { userId: "outsider", source: "frontend" });

    expect(tested.ok).toBe(false);
    expect((await status(svc, "outsider", "meta")).health).toBe("ERROR");
    expectNoSecrets(tested);
  });

  it("permissions follow what the tools run on, not what was stored", async () => {
    const asPermissions = async (svc: IntegrationCommandService, userId: string) => {
      const result = await svc.execute({ command: "getPermissions", integration: "meta" }, { userId, source: "frontend" });
      expect(result.ok).toBe(true);
      return (result as { data: { grantedCount: number } }).data.grantedCount;
    };

    expect(await asPermissions(service(storedMeta), "outsider")).toBe(0);
    expect(await asPermissions(service(storedMeta), "owner")).toBeGreaterThan(0);
    vi.stubEnv("META_ACCESS_TOKEN", "");
    expect(await asPermissions(service(storedMeta), "owner")).toBe(0);
  });

  it("saving Meta credentials says they are not used, and leaks nothing", async () => {
    const svc = service();
    const saved = await svc.execute(
      { command: "configure", integration: "meta", config: { accessToken: STORED_TOKEN, adAccountId: STORED_ACCOUNT } },
      { userId: "outsider", source: "frontend" }
    );

    expect(saved.ok).toBe(true);
    expect((saved as { message: string }).message).toContain(NOT_USED);
    expect((saved as { view: IntegrationView }).view.connection).toBe("PARTIAL");
    expectNoSecrets(saved);
  });
});

// ---------------------------------------------------------------------------

describe("Google Ads — stored fields that nothing reads are not presented as configuration", () => {
  const ADS_FIELDS = ["adsDeveloperToken", "adsCustomerId", "adsLoginCustomerId"] as const;

  it("marks each of the three in the catalogue, with help that says so", () => {
    const google = INTEGRATION_CATALOG.find((d) => d.id === "google")!;
    for (const name of ADS_FIELDS) {
      const field = google.fields.find((f) => f.name === name)!;
      expect(field.notApplied, name).toBe(true);
      expect(field.help, name).toMatch(/does not use this value/i);
    }
    // The server-side variable that IS used stays documented.
    expect(google.envVars).toContain("GOOGLE_ADS_DEVELOPER_TOKEN");
  });

  it("carries the mark into the view, so no client renders them as active", async () => {
    const view = await status(service(), "someone", "google");
    for (const name of ADS_FIELDS) {
      expect(view.config.find((f) => f.name === name)?.notApplied, name).toBe(true);
    }
    // Nothing else on the card is marked, and Meta's token is not a dead field.
    expect(view.config.filter((f) => f.notApplied).map((f) => f.name).sort()).toEqual([...ADS_FIELDS].sort());
  });

  it("saving one says it is stored for reference only, and never echoes the value", async () => {
    const svc = service();
    const saved = await svc.execute(
      { command: "configure", integration: "google", config: { adsDeveloperToken: "DEV-TOKEN-SECRET-123", adsCustomerId: "1234567890" } },
      { userId: "someone", source: "frontend" }
    );

    expect(saved.ok).toBe(true);
    const message = (saved as { message: string }).message;
    expect(message).toContain("Stored for reference only");
    expect(message).toContain("Google Ads developer token");
    expect(message).toContain("Google Ads customer ID");
    expect(JSON.stringify(saved)).not.toContain("DEV-TOKEN-SECRET-123");
  });

  it("does not say that for a field that is used", async () => {
    const saved = await service().execute(
      { command: "configure", integration: "meta", config: { pixelId: "px-1" } },
      { userId: "someone", source: "frontend" }
    );
    expect((saved as { message: string }).message).not.toContain("Stored for reference only");
  });
});

// ---------------------------------------------------------------------------
// The legacy /credentials route has its own wording and its own test result
// ---------------------------------------------------------------------------

describe("/credentials — the Meta card", () => {
  const encryption = new EncryptionService([parseKey(1, generateKey())]);
  const http = globalThis.fetch.bind(globalThis);
  let server: Server;
  let base = "";
  let rows: Map<string, string>;

  const commands = () =>
    new IntegrationCommandService({
      credentials: {
        read: async (userId, provider) => {
          const envelope = rows.get(`${userId}:${provider}`);
          return envelope ? (JSON.parse(encryption.decrypt(envelope)) as Record<string, string>) : null;
        },
        write: async (userId, provider, values) => void rows.set(`${userId}:${provider}`, encryption.encrypt(JSON.stringify(values))),
        remove: async (userId, provider) => void rows.delete(`${userId}:${provider}`),
      },
      state: stateStore(),
      audit: { log: async () => undefined, query: async () => [] } as never,
      rateLimiter: allowAll,
      testBudget: unlimitedTestBudget,
      sharedAccess: accessOver(tenancy),
      googleConnections: null,
      oauthStates: null,
      googleConfig: () => null,
      mapsUsage: async () => null,
    });

  const tokenService = {
    verifyAccessToken: (token: string) => {
      const userId = token.replace(/^tok-/, "");
      return userId ? { userId, role: "member", email: `${userId}@test.local` } : null;
    },
  };

  beforeAll(() => {
    const container = new Proxy(
      {},
      {
        get(_t, key: string) {
          if (key === "tokenService") return tokenService;
          if (key === "integrationCommands") return commands();
          if (key === "sharedAccess") return accessOver(tenancy);
          if (key === "auditLogger") return { log: async () => {} };
          return undefined;
        },
      }
    ) as never;
    const app = express();
    app.use(express.json());
    app.use(
      "/credentials",
      express.Router().use((req, res, next) =>
        createCredentialsRouter(container, { googleAdsMounted: false })(req, res, next)
      )
    );
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => server.close());

  beforeEach(() => {
    rows = new Map();
  });

  async function call(userId: string, method: string, path: string) {
    const response = await http(base + path, { method, headers: { authorization: `Bearer tok-${userId}` } });
    return { status: response.status, body: (await response.json()) as { success: boolean; data?: any } };
  }

  function store(userId: string) {
    rows.set(`${userId}:meta`, encryption.encrypt(JSON.stringify({ accessToken: STORED_TOKEN, adAccountId: STORED_ACCOUNT })));
  }

  type Card = { id: string; status: string; detail: string; effectiveSource: string };
  const meta = (body: { data?: { providers: Card[] } }): Card => body.data!.providers.find((p) => p.id === "meta")!;

  it("never says a stored credential applies at a restart", async () => {
    store("outsider");
    const { body } = await call("outsider", "GET", "/credentials");
    const card = meta(body);

    expect(card.effectiveSource).toBe("none (stored credentials are not used by Meta tools)");
    expect(JSON.stringify(card)).not.toMatch(/restart/i);
    expect(card.detail).toContain(NOT_USED);
    expect(JSON.stringify(body)).not.toContain(STORED_TOKEN);
  });

  it("names the deployment's connection as the source for its owners even when they stored their own", async () => {
    store("owner");
    const { body } = await call("owner", "GET", "/credentials");
    const card = meta(body);

    expect(card.effectiveSource).toBe("server environment");
    expect(card.detail).toContain(NOT_USED);
  });

  it("a passing test of a stored token is VERIFIED_NOT_USED, never CONNECTED", async () => {
    store("owner");
    const { body } = await call("owner", "POST", "/credentials/meta/test");

    expect(body.data.status).toBe("VERIFIED_NOT_USED");
    expect(body.data.status).not.toBe("CONNECTED");
    expect(body.data.detail).toContain(NOT_USED);
    expect(JSON.stringify(body)).not.toContain(STORED_TOKEN);
  });

  it("a failing test is still INVALID", async () => {
    store("owner");
    fetchSpy.mockImplementation(
      async () => new Response(JSON.stringify({ error: { message: "Invalid OAuth access token.", code: 190 } }), { status: 401 })
    );
    // The route's own HTTP calls use the unstubbed fetch; only the provider's is stubbed.
    const { body } = await call("owner", "POST", "/credentials/meta/test");
    expect(body.data.status).toBe("INVALID");
    expect(JSON.stringify(body)).not.toContain(STORED_TOKEN);
  });
});

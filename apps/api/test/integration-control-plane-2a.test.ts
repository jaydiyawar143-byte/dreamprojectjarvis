// ---------------------------------------------------------------------------
// Phase 2A — one integration control plane.
//
// The REAL IntegrationCommandService, the REAL credentials and Google routers,
// and the REAL status classification, over in-memory ports. The doubles are the
// stores (credentials, state, OAuth state, Google connection), the audit sink,
// the rate limiter and the test budget — each a spy, so every claim below is
// about what REACHED them. Nothing here reaches a provider: the Meta Graph call
// is a stubbed fetch and Google's health check is a spy.
//
// What these prove:
//   1. Settings → Connections and the Integration Center read ONE status;
//   2. a server-managed integration is not "connected" because variables exist;
//   3. Google shows its real state in Settings, and its test uses the
//      provider-backed health check — and never calls itself provider-verified
//      when only stored state was read;
//   4. a credential that will not decrypt is not the same as none;
//   5. the legacy routes are adapters: same audit, same limits, same identity;
//   6. the Google OAuth start and revoke exist once.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  classifyIntegrationStatus,
  legacyCredentialStatus,
  INTEGRATION_STATUS_KINDS,
  type IntegrationHealthSnapshot,
  type IntegrationView,
  type TenantRole,
} from "@jarvis/core";
import { createGoogleConfig } from "@jarvis/google-ads";
import { IntegrationHealthService } from "../src/services/health/health-service.js";
import {
  IntegrationCommandService,
  UNREADABLE_CREDENTIAL,
  type CredentialPort,
  type IntegrationStatePort,
  type RateLimitPort,
  type TestBudgetPort,
} from "../src/services/integrations/command-service.js";
import { __resetIntegrationChecks } from "../src/services/integration-registry.js";
import { createCredentialsRouter } from "../src/routes/credentials.js";
import { createGoogleAuthRouter } from "../src/routes/google-auth.js";
import { accessOver, organizationOwningEverything } from "./helpers/shared-access.js";

const GOOGLE = createGoogleConfig({
  clientId: "test-client-id",
  clientSecret: "test-client-secret",
  redirectUri: "https://jarvis.test/api/v1/google/callback",
  developerToken: "test-developer-token",
  timeoutMs: 1000,
});

const SECRET_TOKEN = "EAAB-MY-SECRET-META-TOKEN";
const USER = "user-1";
const OTHER = "user-2";

// --- harness -----------------------------------------------------------------

interface Plane {
  base: string;
  server: Server;
  service: IntegrationCommandService;
  store: Map<string, Record<string, string>>;
  unreadable: Set<string>;
  writes: Array<{ userId: string; provider: string }>;
  removes: Array<{ userId: string; provider: string }>;
  audit: Array<{ userId: string; action: string; result: string; traceId?: string; metadata?: Record<string, unknown> }>;
  rateLimit: { allow: boolean };
  budget: { calls: Array<{ userId: string; integration: string }>; allow: boolean };
  google: { connection: { googleAccountEmail: string; scopes: string[]; connectedAt: Date; expiresAt: Date; revokedAt: null } | null; revoked: string[] };
  oauthCreates: Array<{ state: string; userId: string; codeVerifier: string; redirectUri: string; expiresAt: Date }>;
  health: ReturnType<typeof vi.fn>;
  setHealth(snapshot: IntegrationHealthSnapshot): void;
}

const planes: Plane[] = [];
/** The real fetch, kept for this suite's own HTTP calls: tests stub the GLOBAL one to stand in for a provider. */
const realFetch = globalThis.fetch;

function snapshot(status: IntegrationHealthSnapshot["status"], summary: string): IntegrationHealthSnapshot {
  return { integrationId: "google", status, summary, checkedAt: new Date().toISOString() };
}

async function plane(options: { withCommands?: boolean; googleExpiresInMs?: number | null; bindHealth?: boolean } = {}): Promise<Plane> {
  const store = new Map<string, Record<string, string>>();
  const unreadable = new Set<string>();
  const writes: Plane["writes"] = [];
  const removes: Plane["removes"] = [];
  const audit: Plane["audit"] = [];
  const rateLimit = { allow: true };
  const budget: Plane["budget"] = { calls: [], allow: true };
  const google: Plane["google"] = { connection: null, revoked: [] };
  const oauthCreates: Plane["oauthCreates"] = [];

  const credentials: CredentialPort = {
    async read(userId, provider) {
      const key = `${userId}:${provider}`;
      if (unreadable.has(key)) return null;
      const v = store.get(key);
      return v ? { ...v } : null;
    },
    async inspect(userId, provider) {
      const key = `${userId}:${provider}`;
      if (unreadable.has(key)) return "unreadable";
      return store.has(key) ? "readable" : "absent";
    },
    async write(userId, provider, values) {
      writes.push({ userId, provider });
      unreadable.delete(`${userId}:${provider}`);
      store.set(`${userId}:${provider}`, { ...values });
    },
    async remove(userId, provider) {
      removes.push({ userId, provider });
      store.delete(`${userId}:${provider}`);
      unreadable.delete(`${userId}:${provider}`);
    },
  };

  const rows = new Map<string, { enabled: boolean; enabledServices: string[]; lastSuccessfulSyncAt: string | null }>();
  const fresh = () => ({ enabled: true, enabledServices: [], lastSuccessfulSyncAt: null });
  const state: IntegrationStatePort = {
    async get(u, i) { return { ...(rows.get(`${u}:${i}`) ?? fresh()) }; },
    async patch(u, i, c) { const n = { ...(rows.get(`${u}:${i}`) ?? fresh()), ...c }; rows.set(`${u}:${i}`, n); return { ...n }; },
    async clear(u, i) { rows.delete(`${u}:${i}`); },
  };

  if (options.googleExpiresInMs !== null) {
    google.connection = {
      googleAccountEmail: "me@example.com",
      scopes: ["openid", "email", "profile", "https://www.googleapis.com/auth/adwords"],
      connectedAt: new Date(),
      expiresAt: new Date(Date.now() + (options.googleExpiresInMs ?? 3_600_000)),
      revokedAt: null,
    };
  }

  const googleConnections = {
    async findByUser(userId: string) { return userId === USER ? google.connection : null; },
    async getCredentials(userId: string) {
      return userId === USER && google.connection
        ? { accessToken: "ya29.SECRET-ACCESS", refreshToken: "1//SECRET-REFRESH", expiresAt: google.connection.expiresAt, scopes: google.connection.scopes }
        : null;
    },
    async revoke(userId: string) { google.revoked.push(userId); google.connection = null; },
  };
  const oauthStates = { create: vi.fn(async (row: Plane["oauthCreates"][number]) => void oauthCreates.push(row)) };

  const rateLimiter: RateLimitPort = {
    async check(_u, _b, limit) { return { allowed: rateLimit.allow, currentCount: rateLimit.allow ? 0 : limit, limit }; },
  };
  const testBudget: TestBudgetPort = {
    async reserveForUser(userId, integration) { budget.calls.push({ userId, integration }); return budget.allow ? { allowed: true } : { allowed: false, reason: "LIMIT" }; },
    async reserveForOrganization() { return { allowed: true }; },
  };

  const members: Record<string, TenantRole> = { [USER]: "owner", [OTHER]: "member" };
  const service = new IntegrationCommandService({
    credentials,
    state,
    audit: { log: async (e: never) => void audit.push(e), query: async () => [] } as never,
    rateLimiter,
    googleConnections: googleConnections as never,
    oauthStates: oauthStates as never,
    googleConfig: () => GOOGLE,
    mapsUsage: async () => null,
    sharedAccess: accessOver(organizationOwningEverything(members)),
    testBudget,
    fetchImpl: (async () => ({ status: 200, text: async () => "{}" })) as unknown as typeof fetch,
  });

  const health = vi.fn(async (): Promise<IntegrationHealthSnapshot> => snapshot("connected", "Google is connected and the authorization is valid."));
  let current: () => Promise<IntegrationHealthSnapshot> = health;
  if (options.bindHealth !== false) service.setGoogleHealth({ check: () => current() });

  const tokenService = {
    verifyAccessToken: (t: string) =>
      t === "tok-user-1" ? { userId: USER, role: "member", email: "a@test.local" }
      : t === "tok-user-2" ? { userId: OTHER, role: "member", email: "b@test.local" } : null,
  };
  const container = new Proxy({}, {
    get(_t, key: string) {
      if (key === "tokenService") return tokenService;
      if (key === "integrationCommands") return options.withCommands === false ? null : service;
      if (key === "sharedAccess") return accessOver(organizationOwningEverything(members));
      if (key === "auditLogger") return { log: async (e: never) => void audit.push(e) };
      return undefined;
    },
  }) as never;

  const app = express();
  app.use(express.json());
  app.use("/credentials", createCredentialsRouter(container, { googleAdsMounted: true }));
  app.use("/google", createGoogleAuthRouter(container, {
    connections: googleConnections as never,
    oauthStates: oauthStates as never,
    config: GOOGLE,
    fetchImpl: (async () => ({ status: 200, text: async () => "{}" })) as unknown as typeof fetch,
    ...(options.withCommands === false ? {} : { commands: service }),
  }));
  const server = app.listen(0);
  const built: Plane = {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    server, service, store, unreadable, writes, removes, audit, rateLimit, budget, google, oauthCreates, health,
    setHealth(s) { current = async () => { health(); return s; }; },
  };
  planes.push(built);
  return built;
}

async function call(p: Plane, method: string, path: string, token = "tok-user-1", body?: unknown) {
  const r = await realFetch(p.base + path, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, body: (await r.json()) as any };
}

const ctx = (userId = USER) => ({ userId, role: "member" as const, source: "frontend" as const });
const viewsOf = async (p: Plane, userId = USER) =>
  Object.fromEntries(
    (((await p.service.execute({ command: "list", integration: null }, ctx(userId))) as any).data.integrations as IntegrationView[]).map((v) => [v.id, v])
  ) as Record<string, IntegrationView>;

beforeEach(() => {
  __resetIntegrationChecks();
  vi.stubEnv("WHATSAPP_PHONE_NUMBER_ID", "5550001112223");
  vi.stubEnv("WHATSAPP_ACCESS_TOKEN", "WA-TOKEN-SECRET");
  vi.stubEnv("WHATSAPP_APP_SECRET", "WA-APP-SECRET");
  vi.stubEnv("WHATSAPP_VERIFY_TOKEN", "WA-VERIFY-SECRET");
  vi.stubEnv("META_ACCESS_TOKEN", "");
  vi.stubEnv("META_AD_ACCOUNT_ID", "");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const p of planes.splice(0)) p.server.close();
});

// --- the classification -------------------------------------------------------

describe("one classification of an integration's state", () => {
  const view = (over: Partial<IntegrationView>): IntegrationView =>
    ({ connection: "CONNECTED", health: "UNVERIFIED", configKind: "form", verification: null, ...over }) as IntegrationView;
  const at = "2026-11-24T10:00:00.000Z";

  it.each([
    ["verified against the provider", view({ health: "CONNECTED", verification: { basis: "provider", outcome: "verified", checkedAt: at } }), "connected_verified", "CONNECTED"],
    ["healthy on stored state only", view({ health: "CONNECTED", verification: { basis: "stored_state", outcome: "verified", checkedAt: at } }), "connected_not_verified", "CONFIGURED"],
    ["set up, never checked", view({}), "connected_not_verified", "CONFIGURED"],
    ["nothing on record", view({ connection: "NOT_CONNECTED", health: "NOT_CONNECTED" }), "not_connected", "NOT_CONNECTED"],
    ["server-managed and absent", view({ connection: "NOT_CONNECTED", health: "NOT_CONNECTED", configKind: "server-managed" }), "not_configured", "CONFIGURATION_REQUIRED"],
    ["OAuth not configured on the server", view({ connection: "NOT_CONNECTED", health: "CONFIG_REQUIRED", configKind: "oauth" }), "not_configured", "CONFIGURATION_REQUIRED"],
    ["partly configured", view({ connection: "PARTIAL", health: "CONFIG_REQUIRED" }), "not_configured", "CONFIGURATION_REQUIRED"],
    ["a scope is missing", view({ health: "DEGRADED", verification: { basis: "provider", outcome: "permission_missing", checkedAt: at } }), "permission_missing", "PERMISSION_MISSING"],
    ["authorization refused", view({ connection: "NEEDS_REAUTH", health: "NEEDS_REAUTH" }), "reauthorization_required", "NEEDS_REAUTH"],
    ["could not be checked", view({ health: "ERROR", verification: { basis: "provider", outcome: "verification_unavailable", checkedAt: at } }), "verification_unavailable", "VERIFICATION_UNAVAILABLE"],
    ["the provider said no", view({ health: "ERROR", verification: { basis: "provider", outcome: "failed", checkedAt: at } }), "verification_failed", "INVALID"],
    ["switched off", view({ connection: "DISABLED", health: "DISABLED" }), "not_connected", "NOT_CONNECTED"],
  ])("%s", (_name, v, kind, legacy) => {
    expect(classifyIntegrationStatus(v).kind).toBe(kind);
    expect(legacyCredentialStatus(v)).toBe(legacy);
    expect(INTEGRATION_STATUS_KINDS).toContain(kind);
  });

  it("calls something verified ONLY when the provider was reached", () => {
    for (const basis of ["stored_state"] as const) {
      expect(classifyIntegrationStatus(view({ health: "CONNECTED", verification: { basis, outcome: "verified", checkedAt: at } })).verified).toBe(false);
    }
    expect(classifyIntegrationStatus(view({ health: "CONNECTED", verification: null })).verified).toBe(false);
    expect(classifyIntegrationStatus(view({ health: "CONNECTED", verification: { basis: "provider", outcome: "verified", checkedAt: at } })).verified).toBe(true);
  });
});

// --- one status for both screens ---------------------------------------------

describe("Settings and the Integration Center show the same state", () => {
  it("derives every provider's Settings status from the same view the Integration Center renders", async () => {
    const p = await plane();
    p.store.set(`${USER}:meta`, { accessToken: SECRET_TOKEN, adAccountId: "act_123" });
    const views = await viewsOf(p);
    const settings = await call(p, "GET", "/credentials");
    expect(settings.status).toBe(200);
    for (const provider of settings.body.data.providers) {
      expect(provider.status, provider.id).toBe(legacyCredentialStatus(views[provider.id]!));
      expect(provider.statusKind, provider.id).toBe(classifyIntegrationStatus(views[provider.id]!).kind);
    }
  });

  it("does not call a server-managed integration connected because its variables exist", async () => {
    const p = await plane();
    const whatsapp = (await call(p, "GET", "/credentials")).body.data.providers.find((x: any) => x.id === "whatsapp");
    // Set up on the server (variables present) is not verified: never CONNECTED.
    expect(whatsapp.status).toBe("CONFIGURED");
    expect(whatsapp.statusKind).toBe("connected_not_verified");
    expect(whatsapp.verifiedBy).toBeNull();
  });

  it("shows Google's real state in Settings instead of a fixed 'not connected'", async () => {
    const p = await plane();
    const google = (await call(p, "GET", "/credentials")).body.data.providers.find((x: any) => x.id === "google");
    expect(google.status).not.toBe("NOT_CONNECTED");
    expect(google.statusKind).toBe("connected_not_verified");

    const disconnected = await plane({ googleExpiresInMs: null });
    const none = (await call(disconnected, "GET", "/credentials")).body.data.providers.find((x: any) => x.id === "google");
    expect(none.status).toBe("NOT_CONNECTED");
  });

  it("shows another account its own state, never the first account's", async () => {
    const p = await plane();
    const mine = (await call(p, "GET", "/credentials", "tok-user-1")).body.data.providers.find((x: any) => x.id === "google");
    const theirs = (await call(p, "GET", "/credentials", "tok-user-2")).body.data.providers.find((x: any) => x.id === "google");
    expect(mine.status).not.toBe("NOT_CONNECTED");
    expect(theirs.status).toBe("NOT_CONNECTED");
    expect(JSON.stringify(theirs)).not.toContain("me@example.com");
  });
});

// --- Google: the provider-backed check ---------------------------------------

describe("the Google connection test is the provider-backed health check", () => {
  const test = (p: Plane) => p.service.execute({ command: "testConnection", integration: "google" }, ctx());

  it("uses the health check, takes the test slot first, and says Google was not contacted when the token is still valid", async () => {
    const p = await plane();
    const result: any = await test(p);
    expect(result.ok).toBe(true);
    expect(p.health).toHaveBeenCalledTimes(1);
    expect(p.budget.calls).toEqual([{ userId: USER, integration: "google" }]);
    expect(result.data.basis).toBe("stored_state");
    expect(result.data.detail).toMatch(/Google was not contacted/);
    // Healthy, but nothing provider-backed stands behind it: not "verified".
    expect(classifyIntegrationStatus(result.view).kind).toBe("connected_not_verified");
    expect(result.view.verification).toMatchObject({ basis: "stored_state", outcome: "verified" });
  });

  it("calls it provider-verified only when the stored token was stale, so Google had to be asked", async () => {
    const p = await plane({ googleExpiresInMs: -60_000 });
    const result: any = await test(p);
    expect(result.data.basis).toBe("provider");
    expect(classifyIntegrationStatus(result.view).kind).toBe("connected_verified");
  });

  it.each([
    ["permission_missing", "Google is connected, but Gmail access has not been granted.", "permission_missing"],
    ["needs_reauth", "Your Google authorization has expired or been revoked.", "reauthorization_required"],
    ["error", "Google could not be reached to verify the connection.", "verification_unavailable"],
    ["configuration_missing", "Google OAuth is not configured on this server.", "not_configured"],
  ] as const)("reports a %s snapshot as %s", async (status, summary, kind) => {
    const p = await plane();
    p.setHealth(snapshot(status, summary));
    const result: any = await test(p);
    const view = result.view ?? (await viewsOf(p)).google!;
    expect(classifyIntegrationStatus(view).kind).toBe(kind);
  });

  it("never claims a provider check when no health service is bound: it reads stored state and says so", async () => {
    const p = await plane({ bindHealth: false });
    const result: any = await test(p);
    expect(result.ok).toBe(true);
    expect(result.data.basis).toBe("stored_state");
    expect(classifyIntegrationStatus(result.view).verified).toBe(false);
  });

  it("spends no check when the budget refuses", async () => {
    const p = await plane();
    p.budget.allow = false;
    const result: any = await test(p);
    expect(result.ok).toBe(false);
    expect(result.code).toBe("RATE_LIMITED");
    expect(p.health).not.toHaveBeenCalled();
  });

  it("does not check on a listing: building views never reaches the provider", async () => {
    const p = await plane();
    await viewsOf(p);
    await viewsOf(p);
    await call(p, "GET", "/credentials");
    expect(p.health).not.toHaveBeenCalled();
  });

  it("shares one check between concurrent tests of the same account (single flight)", async () => {
    const p = await plane({ bindHealth: false });
    let checks = 0;
    const real = new IntegrationHealthService({
      checkers: {
        google: async () => {
          checks += 1;
          await new Promise((r) => setTimeout(r, 25));
          return snapshot("connected", "Google is connected and the authorization is valid.");
        },
      },
      log: () => undefined,
    });
    p.service.setGoogleHealth({ check: (userId) => real.check(userId, "google", "manual_test") });
    await Promise.all([test(p), test(p), test(p)]);
    expect(checks).toBe(1);
  });

  it("binds the health check once, and refuses a replacement", async () => {
    const p = await plane();
    expect(() => p.service.setGoogleHealth({ check: async () => snapshot("connected", "x") })).toThrow(/already/);
  });
});

// --- a credential that will not decrypt --------------------------------------

describe("a stored credential that cannot be read is not the same as none", () => {
  it("is its own state in the view, the Integration Center and Settings", async () => {
    const absent = await plane();
    const broken = await plane();
    broken.store.set(`${USER}:meta`, { accessToken: SECRET_TOKEN, adAccountId: "act_1" });
    broken.unreadable.add(`${USER}:meta`);

    const none = (await viewsOf(absent)).meta!;
    const bad = (await viewsOf(broken)).meta!;
    expect(none.connection).toBe("NOT_CONNECTED");
    expect(bad.connection).toBe("PARTIAL");
    expect(bad.health).toBe("ERROR");
    expect(bad.detail).toBe(UNREADABLE_CREDENTIAL);
    expect(bad.lastError).toBe(UNREADABLE_CREDENTIAL);
    expect(bad.detail).not.toBe(none.detail);

    const settings = (await call(broken, "GET", "/credentials")).body.data.providers.find((x: any) => x.id === "meta");
    expect(settings.status).toBe("INVALID");
    expect((await call(absent, "GET", "/credentials")).body.data.providers.find((x: any) => x.id === "meta").status).toBe("NOT_CONNECTED");
  });

  it("refuses a test without spending a slot or reaching a provider, and saving new credentials replaces it", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const p = await plane();
    p.store.set(`${USER}:meta`, { accessToken: SECRET_TOKEN, adAccountId: "act_1" });
    p.unreadable.add(`${USER}:meta`);

    const result: any = await p.service.execute({ command: "testConnection", integration: "meta" }, ctx());
    expect(result).toMatchObject({ ok: false, code: "INVALID_CONFIG", message: UNREADABLE_CREDENTIAL });
    expect(p.budget.calls).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
    const saved = await p.service.execute(
      { command: "configure", integration: "meta", config: { accessToken: "EAAB-NEW-VALID-TOKEN-1234567890", adAccountId: "act_222" } },
      ctx()
    );
    expect((saved as any).ok).toBe(true);
    // Readable again, and stored: set up, not connected — nothing runs on it.
    const replaced = (await viewsOf(p)).meta!;
    expect(replaced.connection).toBe("PARTIAL");
    expect(replaced.detail).not.toBe(UNREADABLE_CREDENTIAL);
  });
});

// --- the legacy credentials routes are adapters -------------------------------

describe("/credentials delegates to the command service", () => {
  const metaBody = { accessToken: SECRET_TOKEN + "-1234567890", adAccountId: "act_424242424" };

  it("saves through `configure`: the session's user, an audit row, no secret in the answer", async () => {
    const p = await plane();
    const res = await call(p, "PUT", "/credentials/meta", "tok-user-1", { ...metaBody, userId: OTHER, tenantId: "org-x", organizationId: "org-x" });
    expect(res.status).toBe(200);
    expect(p.writes).toEqual([{ userId: USER, provider: "meta" }]);
    expect(p.audit.some((a) => a.action === "integration.configure" && a.userId === USER && a.result === "success")).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain(SECRET_TOKEN);
    expect(JSON.stringify(p.audit)).not.toContain(SECRET_TOKEN);
    expect(res.body.data.values.accessToken).toBe("••••••••••••");
    expect(res.body.data.values.adAccountId).toBe("act_424242424");
  });

  it("is rate limited exactly as the Integration Center is, before anything is written", async () => {
    const p = await plane();
    p.rateLimit.allow = false;
    const res = await call(p, "PUT", "/credentials/meta", "tok-user-1", metaBody);
    expect(res.status).toBe(429);
    expect(p.writes).toEqual([]);
    expect(p.audit.some((a) => a.action === "integration.configure" && a.result === "failure")).toBe(true);
  });

  it("tests through `testConnection`: the caller's slot first, then the provider, in the legacy shape", async () => {
    const order: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async () => { order.push("provider"); return new Response(JSON.stringify({ data: [{ id: "act_1", account_id: "1" }] }), { status: 200 }); }));
    const p = await plane();
    p.store.set(`${USER}:meta`, { accessToken: SECRET_TOKEN, adAccountId: "act_424242424" });
    const original = p.budget.calls.push.bind(p.budget.calls);
    p.budget.calls.push = (...items) => { order.push("slot"); return original(...items); };

    const res = await call(p, "POST", "/credentials/meta/test");
    expect(res.status).toBe(200);
    expect(order[0]).toBe("slot");
    expect(order).toContain("provider");
    // The provider accepted the caller's own token, which the Meta tools do not use.
    expect(res.body.data).toMatchObject({ status: "VERIFIED_NOT_USED" });
    expect(typeof res.body.data.checkedAt).toBe("string");
    expect(JSON.stringify(res.body)).not.toContain(SECRET_TOKEN);
  });

  it("answers 429 over the limit, and 400 NOT_CONFIGURED with nothing stored, before the provider", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const p = await plane();
    expect((await call(p, "POST", "/credentials/meta/test")).body.error.code).toBe("NOT_CONFIGURED");
    p.store.set(`${USER}:meta`, { accessToken: SECRET_TOKEN, adAccountId: "act_1" });
    p.budget.allow = false;
    expect((await call(p, "POST", "/credentials/meta/test")).status).toBe(429);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("removes through `disconnect`, audited, and answers in the legacy shape", async () => {
    const p = await plane();
    p.store.set(`${USER}:meta`, { accessToken: SECRET_TOKEN, adAccountId: "act_1" });
    const res = await call(p, "DELETE", "/credentials/meta");
    expect(res.status).toBe(200);
    expect(p.removes).toEqual([{ userId: USER, provider: "meta" }]);
    expect(p.audit.some((a) => a.action === "integration.disconnect" && a.userId === USER)).toBe(true);
    expect(res.body.data.status).toBe("NOT_CONNECTED");
  });

  it("still refuses what a form cannot do: Google and the server-managed ones", async () => {
    const p = await plane();
    expect((await call(p, "PUT", "/credentials/google", "tok-user-1", metaBody)).status).toBe(400);
    expect((await call(p, "PUT", "/credentials/whatsapp", "tok-user-1", metaBody)).status).toBe(400);
    expect((await call(p, "DELETE", "/credentials/n8n")).status).toBe(400);
    expect((await call(p, "GET", "/credentials", "")).status).toBe(401);
  });
});

// --- Google OAuth: one start, one revoke -------------------------------------

describe("the Google OAuth start and revoke are adapters over the command service", () => {
  it("starts consent through `connect`: PKCE, a single-use state for the SESSION's user, the server's redirect URI", async () => {
    const p = await plane();
    const res = await call(p, "POST", "/google/connect", "tok-user-1", { userId: OTHER, redirectUri: "https://evil.test/cb", scopes: ["https://mail.google.com/"] });
    expect(res.status).toBe(200);
    const url = new URL(res.body.data.authUrl);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toBe(GOOGLE.redirectUri);
    expect(url.searchParams.get("scope")).not.toContain("mail.google.com");

    expect(p.oauthCreates).toHaveLength(1);
    const row = p.oauthCreates[0]!;
    expect(row.userId).toBe(USER);
    expect(row.redirectUri).toBe(GOOGLE.redirectUri);
    expect(row.expiresAt.getTime() - Date.now()).toBeGreaterThan(9 * 60_000);
    expect(row.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(10 * 60_000);
    // The state in the URL is the stored one; the verifier is stored and never sent.
    expect(url.searchParams.get("state")).toBe(row.state);
    expect(res.body.data.authUrl).not.toContain(row.codeVerifier);
    expect(JSON.stringify(res.body)).not.toContain("test-client-secret");
    // And it is audited and limited like every other command.
    expect(p.audit.some((a) => a.action === "integration.connect" && a.userId === USER)).toBe(true);
  });

  it("is rate limited by the command service", async () => {
    const p = await plane();
    p.rateLimit.allow = false;
    const res = await call(p, "POST", "/google/connect");
    expect(res.status).toBe(429);
    expect(p.oauthCreates).toEqual([]);
  });

  it("builds the same consent request with or without the command service: one implementation", async () => {
    const via = await plane();
    const bare = await plane({ withCommands: false });
    const a = new URL((await call(via, "POST", "/google/connect")).body.data.authUrl);
    const b = new URL((await call(bare, "POST", "/google/connect")).body.data.authUrl);
    for (const key of ["client_id", "redirect_uri", "response_type", "access_type", "prompt", "include_granted_scopes", "code_challenge_method"]) {
      expect(a.searchParams.get(key), key).toBe(b.searchParams.get(key));
    }
    // The same scopes (the order is the caller's, the set is not).
    expect((a.searchParams.get("scope") ?? "").split(" ").sort()).toEqual((b.searchParams.get("scope") ?? "").split(" ").sort());
    expect(a.searchParams.get("state")).not.toBe(b.searchParams.get("state"));
    expect(bare.oauthCreates[0]!.userId).toBe(USER);
  });

  it("disconnects through `disconnect`: revoked at Google and locally, audited, legacy shape", async () => {
    const p = await plane();
    const res = await call(p, "POST", "/google/disconnect");
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ disconnected: true, revokedAtGoogle: true });
    expect(p.google.revoked).toEqual([USER]);
    expect(p.audit.some((a) => a.action === "integration.disconnect" && a.userId === USER)).toBe(true);
    expect(JSON.stringify(res.body)).not.toMatch(/SECRET/);

    const again = await call(p, "POST", "/google/disconnect");
    expect(again.body.data).toEqual({ disconnected: false, reason: "No active Google connection" });
  });

  it("revokes only the session's own connection", async () => {
    const p = await plane();
    const other = await call(p, "POST", "/google/disconnect", "tok-user-2");
    expect(other.body.data.disconnected).toBe(false);
    expect(p.google.revoked).toEqual([]);
    expect(p.google.connection).not.toBeNull();
  });

  it("keeps the callback specialised and out of the command service", () => {
    const route = readFileSync(join(process.cwd(), "src/routes/google-auth.ts"), "utf-8");
    expect(route).toMatch(/router\.get\("\/callback"/);
    // Phase 2A.1: the route hands the browser's code, state and error to the callback service.
    expect(route).toMatch(/callbacks\.complete\(/);
    const service = readFileSync(join(process.cwd(), "src/services/integrations/google-oauth-callback.ts"), "utf-8");
    expect(service).toMatch(/exchangeCode/);
    expect(service).toMatch(/oauthStates\.consume\(/); // the single-use state, consumed in the callback
    // It is not a command: there is no session to take an identity from.
    const commands = readFileSync(join(process.cwd(), "src/services/integrations/command-service.ts"), "utf-8");
    expect(commands).not.toMatch(/oauthStates\.consume\(/);
    expect(commands).not.toMatch(/exchangeCode\s*\(/);
  });
});

// --- structure ----------------------------------------------------------------

describe("each security flow exists once", () => {
  const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf-8");

  it("creates PKCE pairs and consent URLs only in the shared OAuth module", () => {
    for (const rel of ["src/routes/google-auth.ts", "src/services/integrations/command-service.ts", "src/routes/credentials.ts"]) {
      const source = read(rel);
      expect(source, rel).not.toMatch(/createPkcePair\s*\(/);
      expect(source, rel).not.toMatch(/\bbuildAuthUrl\s*\(/);
      expect(source, rel).not.toMatch(/\brevokeToken\s*\(/);
    }
    const flow = read("src/services/integrations/google-oauth-flow.ts");
    expect(flow).toMatch(/createPkcePair\(\)/);
    expect(flow).toMatch(/revokeToken\(/);
  });

  it("wires the running API: the Google routes get the command service, and the Google test gets the health check", () => {
    const index = read("src/index.ts");
    expect(index).toMatch(/commands: container\.integrationCommands/);
    expect(index).toMatch(/setGoogleHealth\(/);
    expect(index).toMatch(/integrationHealth\.check\(userId, "google", "manual_test"\)/);
    // The credentials router is mounted only with the key that builds the command service.
    expect(index).toMatch(/if \(process\.env\.JARVIS_ENCRYPTION_KEY\) \{\s*app\.use\(\s*"\/api\/v1\/credentials"/);
  });
});

// --- no cross-user credential access -----------------------------------------

describe("one account's credentials are never another's", () => {
  const body = { accessToken: SECRET_TOKEN + "-1234567890", adAccountId: "act_424242424" };

  it("shows, tests and removes only the session's own Meta credentials", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const p = await plane();
    p.store.set(`${USER}:meta`, { accessToken: SECRET_TOKEN, adAccountId: "act_424242424" });

    // The other account sees nothing of it.
    const theirs = (await call(p, "GET", "/credentials", "tok-user-2")).body.data.providers.find((x: any) => x.id === "meta");
    expect(theirs.values ?? {}).toEqual({});
    expect(JSON.stringify(theirs)).not.toMatch(/act_424242424/);

    // They cannot test it (nothing of theirs is stored, and nothing reaches a provider)...
    const test = await call(p, "POST", "/credentials/meta/test", "tok-user-2");
    // Refused — nothing of theirs is stored, and a plain member of the owning
    // Organization may not test its shared connection either — and no provider is reached.
    expect(test.status).toBeGreaterThanOrEqual(400);
    expect(["NOT_CONFIGURED", "PERMISSION_DENIED"]).toContain(test.body.error.code);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(test.body)).not.toContain(SECRET_TOKEN);

    // ...and removing "theirs" leaves the first account's untouched.
    await call(p, "DELETE", "/credentials/meta", "tok-user-2");
    expect(p.store.has(`${USER}:meta`)).toBe(true);
    expect(p.removes.every((r) => r.userId === OTHER)).toBe(true);
  });

  it("writes only under the session's user, whatever the body names", async () => {
    const p = await plane();
    await call(p, "PUT", "/credentials/meta", "tok-user-2", { ...body, userId: USER, user_id: USER, tenantId: "org-x" });
    expect(p.writes).toEqual([{ userId: OTHER, provider: "meta" }]);
    expect(p.store.has(`${USER}:meta`)).toBe(false);
  });

  it("lists the first account's Meta connection to nobody else, in any provider entry", async () => {
    const p = await plane();
    p.store.set(`${USER}:meta`, { accessToken: SECRET_TOKEN, adAccountId: "act_424242424" });
    const mine = JSON.stringify((await call(p, "GET", "/credentials", "tok-user-1")).body);
    const theirs = JSON.stringify((await call(p, "GET", "/credentials", "tok-user-2")).body);
    expect(mine).not.toContain(SECRET_TOKEN);
    expect(theirs).not.toContain(SECRET_TOKEN);
    expect(theirs).not.toContain("act_424242424");
  });
});

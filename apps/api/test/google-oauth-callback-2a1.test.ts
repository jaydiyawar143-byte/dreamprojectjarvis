// ---------------------------------------------------------------------------
// Phase 2A.1 — the Google OAuth callback, as a service.
//
// The callback is a browser redirect with no bearer token. Its only credentials
// are the single-use state it was started with and the code Google issued, so
// it is not an IntegrationCommandService command: there is no session to take an
// identity from. It is a service of its own, and these tests are about the lines
// it must not cross.
//
// The older suites (`google-integration`, `sprint5-uat`) already drive the full
// flow through the router — replay, PKCE verifier, expiry, identity floor, scope
// union, encrypted storage — and pass unchanged against this service. What they
// do not cover, and this file does:
//   - which outcomes are audited, against whom, and with what (counts and codes);
//   - which are NOT audited, because no authenticated identity exists, and that
//     they are logged without the code or the state instead;
//   - that nothing in the query can name a user, a tenant, a redirect URI or a
//     scope;
//   - the 10-minute state lifetime at its edges;
//   - the start and the finish agreeing on one state row.
// Nothing here reaches Google: the token endpoint and userinfo are scripted.
// ---------------------------------------------------------------------------

import { describe, it, expect } from "vitest";
import type { IGoogleConnectionRepository, IOAuthStateRepository, OAuthStateRecord } from "@jarvis/core";
import { createGoogleConfig } from "@jarvis/google-ads";
import {
  GoogleOAuthCallbackService,
  unionGrantedScopes,
  type CallbackAuditPort,
} from "../src/services/integrations/google-oauth-callback.js";
import { GOOGLE_OAUTH_STATE_TTL_MS, startGoogleConsent } from "../src/services/integrations/google-oauth-flow.js";

const CONFIG = createGoogleConfig({
  clientId: "test-client-id",
  clientSecret: "test-client-secret",
  redirectUri: "https://jarvis.test/api/v1/google/callback",
  developerToken: "test-developer-token",
  timeoutMs: 1000,
});

const IDENTITY = ["openid", "email", "profile"];
const ADS = "https://www.googleapis.com/auth/adwords";
const SECRET_ACCESS = "ya29.SECRET-ACCESS-TOKEN";
const SECRET_REFRESH = "1//SECRET-REFRESH-TOKEN";
const EMAIL = "ads@example.com";

interface Harness {
  service: GoogleOAuthCallbackService;
  states: Map<string, OAuthStateRecord>;
  saved: Array<Record<string, unknown>>;
  audits: Array<{ userId: string; action: string; result: string; metadata?: Record<string, unknown> }>;
  logs: Array<Record<string, unknown>>;
  fetched: Array<{ url: string; body: string }>;
  changed: string[];
  clock: { now: Date };
  existing: { googleAccountEmail: string; scopes: string[]; revokedAt: null } | null;
  /** Creates a state row for a user, the way startGoogleConsent does. */
  begin(userId: string, expiresIn?: number): Promise<{ state: string; verifier: string }>;
}

function harness(options: {
  grant?: string[];
  tokenStatus?: number;
  tokenBody?: Record<string, unknown>;
  audit?: "ok" | "fail" | "absent";
  configured?: boolean;
} = {}): Harness {
  const states = new Map<string, OAuthStateRecord>();
  const saved: Harness["saved"] = [];
  const audits: Harness["audits"] = [];
  const logs: Harness["logs"] = [];
  const fetched: Harness["fetched"] = [];
  const changed: string[] = [];
  const clock = { now: new Date("2026-11-24T12:00:00.000Z") };
  const state: Pick<Harness, "existing"> = { existing: null };

  const oauthStates: IOAuthStateRepository = {
    async create(record) { states.set(record.state, record); },
    // Atomic, single use: the second consume finds nothing.
    async consume(s) { const r = states.get(s) ?? null; states.delete(s); return r; },
    async deleteExpired() { return 0; },
  };
  const connections = {
    async findByUser() { return state.existing as never; },
    async save(input: Record<string, unknown>) { saved.push(input); return {} as never; },
  } as unknown as IGoogleConnectionRepository;

  const fetchImpl = (async (url: string, init?: { body?: unknown }) => {
    fetched.push({ url: String(url), body: String(init?.body ?? "") });
    if (String(url).includes("token")) {
      return {
        status: options.tokenStatus ?? 200,
        text: async () => JSON.stringify(options.tokenBody ?? {
          access_token: SECRET_ACCESS, refresh_token: SECRET_REFRESH, expires_in: 3600,
          scope: (options.grant ?? [...IDENTITY, ADS]).join(" "),
        }),
      };
    }
    return { status: 200, text: async () => JSON.stringify({ email: EMAIL, sub: "1234567890" }) };
  }) as unknown as typeof fetch;

  const audit: CallbackAuditPort | undefined =
    options.audit === "absent" ? undefined : {
      log: async (e) => { if (options.audit === "fail") throw new Error("audit down"); audits.push(e); },
    };

  const service = new GoogleOAuthCallbackService({
    connections,
    oauthStates,
    config: () => (options.configured === false ? null : CONFIG),
    ...(audit ? { audit } : {}),
    onConnectionChanged: (u) => void changed.push(u),
    fetchImpl,
    now: () => clock.now,
    log: (line) => void logs.push(line),
  });

  return {
    service, states, saved, audits, logs, fetched, changed, clock,
    get existing() { return state.existing; },
    set existing(v) { state.existing = v; },
    async begin(userId, expiresIn = GOOGLE_OAUTH_STATE_TTL_MS) {
      const started = await startGoogleConsent({ config: CONFIG, oauthStates, userId, now: () => clock.now });
      const stateId = new URL(started.authUrl).searchParams.get("state")!;
      const record = states.get(stateId)!;
      states.set(stateId, { ...record, expiresAt: new Date(clock.now.getTime() + expiresIn) });
      return { state: stateId, verifier: record.codeVerifier };
    },
  } as Harness;
}

const outcomeText = (o: unknown) => JSON.stringify(o);

// --- the lifecycle ------------------------------------------------------------

describe("start and finish agree on one single-use state", () => {
  it("completes the consent it started, for the user it started for", async () => {
    const h = harness();
    const { state, verifier } = await h.begin("user-1");
    const outcome = await h.service.complete({ code: "auth-code", state });
    expect(outcome).toMatchObject({ ok: true, userId: "user-1", account: { email: EMAIL } });
    expect(h.saved).toHaveLength(1);
    expect(h.saved[0]).toMatchObject({ userId: "user-1", googleAccountEmail: EMAIL });
    // The PKCE verifier stored at the start is the one sent to Google.
    const exchange = h.fetched.find((f) => f.url.includes("token"))!;
    expect(new URLSearchParams(exchange.body).get("code_verifier")).toBe(verifier);
    expect(new URLSearchParams(exchange.body).get("code")).toBe("auth-code");
    expect(h.changed).toEqual(["user-1"]);
  });

  it("refuses a replay: the second use of a state finds nothing, saves nothing and audits nothing", async () => {
    const h = harness();
    const { state } = await h.begin("user-1");
    expect((await h.service.complete({ code: "c", state })).ok).toBe(true);
    const again = await h.service.complete({ code: "c", state });
    expect(again).toMatchObject({ ok: false, status: 400, reason: "state_invalid", attributed: false });
    expect(h.saved).toHaveLength(1);
    expect(h.audits).toHaveLength(1);
  });

  it("holds the state for exactly ten minutes", async () => {
    expect(GOOGLE_OAUTH_STATE_TTL_MS).toBe(10 * 60 * 1000);
    const live = harness();
    const a = await live.begin("user-1");
    live.clock.now = new Date(live.clock.now.getTime() + GOOGLE_OAUTH_STATE_TTL_MS - 1);
    expect((await live.service.complete({ code: "c", state: a.state })).ok).toBe(true);

    const late = harness();
    const b = await late.begin("user-1");
    late.clock.now = new Date(late.clock.now.getTime() + GOOGLE_OAUTH_STATE_TTL_MS + 1);
    expect(await late.service.complete({ code: "c", state: b.state })).toMatchObject({ ok: false, reason: "state_expired", status: 400 });
    expect(late.saved).toEqual([]);
    // Spent by being used, so it cannot be tried again.
    expect(await late.service.complete({ code: "c", state: b.state })).toMatchObject({ reason: "state_invalid" });
  });
});

// --- the trust boundary -------------------------------------------------------

describe("nothing in the query is trusted", () => {
  it("takes the user from the state, and the redirect URI and scopes from the server", async () => {
    const h = harness();
    const { state } = await h.begin("user-1");
    const crafted = {
      code: "auth-code", state,
      userId: "user-2", user_id: "user-2", tenantId: "org-x", organizationId: "org-x",
      redirect_uri: "https://evil.test/cb", redirectUri: "https://evil.test/cb",
      scope: "https://mail.google.com/", email: "victim@example.com",
    };
    const outcome = await h.service.complete(crafted);
    expect(outcome).toMatchObject({ ok: true, userId: "user-1" });
    expect(h.saved[0]).toMatchObject({ userId: "user-1", googleAccountEmail: EMAIL });
    expect(h.saved[0]!.scopes).not.toContain("https://mail.google.com/");
    const exchange = new URLSearchParams(h.fetched.find((f) => f.url.includes("token"))!.body);
    expect(exchange.get("redirect_uri")).toBe(CONFIG.redirectUri);
    expect(exchange.get("redirect_uri")).not.toContain("evil");
    expect(h.audits[0]!.userId).toBe("user-1");
  });

  it("reads non-string query values as absent", async () => {
    const h = harness();
    expect(await h.service.complete({ code: ["a", "b"], state: { toString: () => "x" } })).toMatchObject({ reason: "missing_parameters" });
    expect(await h.service.complete({ code: "c", state: ["s"] })).toMatchObject({ reason: "missing_parameters" });
  });

  it("refuses everything while OAuth is not configured, without touching the state store", async () => {
    const h = harness({ configured: false });
    const { state } = await h.begin("user-1");
    expect(await h.service.complete({ code: "c", state })).toMatchObject({ ok: false, status: 503, code: "INTEGRATION_NOT_CONFIGURED" });
    expect(h.states.has(state)).toBe(true);
  });
});

// --- scope handling -----------------------------------------------------------

describe("granted scopes", () => {
  it("refuses a grant that cannot identify the account, and stores nothing", async () => {
    const h = harness({ grant: ["https://www.googleapis.com/auth/gmail.readonly"] });
    const { state } = await h.begin("user-1");
    expect(await h.service.complete({ code: "c", state })).toMatchObject({ ok: false, status: 403, code: "AUTHORIZATION_FAILED", reason: "identity_scopes_missing" });
    expect(h.saved).toEqual([]);
    expect(h.changed).toEqual([]);
  });

  it("unions the scopes for the same account, and only for it", () => {
    const base = { googleAccountEmail: EMAIL, scopes: [...IDENTITY, ADS], revokedAt: null };
    const gmail = ["openid", "email", "profile", "https://www.googleapis.com/auth/gmail.readonly"];
    expect(unionGrantedScopes(base, EMAIL, gmail).sort()).toEqual([...new Set([...base.scopes, ...gmail])].sort());
    // A different account starts from its own grant.
    expect(unionGrantedScopes(base, "other@example.com", gmail)).toEqual(gmail);
    // A revoked connection is not inherited.
    expect(unionGrantedScopes({ ...base, revokedAt: new Date() }, EMAIL, gmail)).toEqual(gmail);
    expect(unionGrantedScopes(null, EMAIL, gmail)).toEqual(gmail);
  });

  it("stores the union through the repository when a later consent adds a service", async () => {
    const h = harness({ grant: [...IDENTITY, "https://www.googleapis.com/auth/gmail.readonly"] });
    h.existing = { googleAccountEmail: EMAIL, scopes: [...IDENTITY, ADS], revokedAt: null };
    const { state } = await h.begin("user-1");
    await h.service.complete({ code: "c", state });
    expect(h.saved[0]!.scopes).toEqual(expect.arrayContaining([ADS, "https://www.googleapis.com/auth/gmail.readonly"]));
    expect(h.audits[0]!.metadata).toMatchObject({ upgrade: true });
  });
});

// --- audit --------------------------------------------------------------------

describe("callback audit", () => {
  it("records a success against the user the state was created for — counts only", async () => {
    const h = harness();
    const { state } = await h.begin("user-1");
    await h.service.complete({ code: "auth-code", state });
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0]).toMatchObject({ userId: "user-1", action: "integration.oauthCallback", result: "success" });
    expect(h.audits[0]!.metadata).toMatchObject({ integration: "google", source: "oauth_callback", outcome: "connected" });
    const text = JSON.stringify(h.audits);
    for (const secret of [SECRET_ACCESS, SECRET_REFRESH, EMAIL, "auth-code", state, "1234567890", "https://www.googleapis.com"]) {
      expect(text, secret).not.toContain(secret);
    }
  });

  it.each([
    ["an expired state", { late: true }, "state_expired"],
    ["a grant without identity", { grant: ["https://www.googleapis.com/auth/gmail.readonly"] }, "identity_scopes_missing"],
    ["Google refusing the code", { tokenStatus: 400, tokenBody: { error: "invalid_grant" } }, "provider_authentication"],
  ] as const)("records %s as a failure against that user", async (_name, options, reason) => {
    const h = harness("grant" in options || "tokenStatus" in options ? (options as never) : {});
    const { state } = await h.begin("user-1");
    if ("late" in options) h.clock.now = new Date(h.clock.now.getTime() + GOOGLE_OAUTH_STATE_TTL_MS + 1000);
    const outcome = await h.service.complete({ code: "c", state });
    expect(outcome).toMatchObject({ ok: false, attributed: true });
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0]).toMatchObject({ userId: "user-1", action: "integration.oauthCallback", result: "failure", metadata: { outcome: expect.any(String) } });
    expect(JSON.stringify(h.audits)).not.toContain(SECRET_ACCESS);
    // The row says WHICH failure, by the same stable reason the answer carries.
    expect(outcome).toMatchObject({ reason });
    expect(h.audits[0]!.metadata).toMatchObject({ outcome: reason });
  });

  it("writes NO audit row where there is no authenticated identity, and logs without the code or state", async () => {
    const h = harness();
    const attempts = [
      { code: "secret-code-1", state: "forged-state-1" },          // unknown state
      { state: "some-state" },                                      // no code
      { code: "secret-code-2" },                                    // no state
      { error: "access_denied", state: "some-state" },              // consent declined
    ];
    for (const attempt of attempts) {
      const outcome = await h.service.complete(attempt);
      expect(outcome).toMatchObject({ ok: false, attributed: false });
    }
    expect(h.audits).toEqual([]);
    expect(h.logs.every((l) => l.event === "google_callback_refused")).toBe(true);
    const logged = JSON.stringify(h.logs);
    for (const sensitive of ["secret-code-1", "secret-code-2", "forged-state-1", "some-state"]) {
      expect(logged, sensitive).not.toContain(sensitive);
    }
    expect(h.saved).toEqual([]);
  });

  it("does not change the answer when the audit row cannot be written, or when there is no audit sink", async () => {
    for (const audit of ["fail", "absent"] as const) {
      const h = harness({ audit });
      const { state } = await h.begin("user-1");
      expect(await h.service.complete({ code: "c", state })).toMatchObject({ ok: true, userId: "user-1" });
      expect(h.saved).toHaveLength(1);
    }
  });

  it("never leaks a token, code or secret in any outcome", async () => {
    const h = harness();
    const ok = await h.begin("user-1");
    const bad = harness({ tokenStatus: 400, tokenBody: { error: "invalid_grant" } });
    const fail = await bad.begin("user-1");
    const text = outcomeText([await h.service.complete({ code: "auth-code", state: ok.state }), await bad.service.complete({ code: "auth-code", state: fail.state })]);
    for (const secret of [SECRET_ACCESS, SECRET_REFRESH, "test-client-secret", "auth-code", ok.verifier ?? ""]) {
      if (secret) expect(text, secret).not.toContain(secret);
    }
  });
});

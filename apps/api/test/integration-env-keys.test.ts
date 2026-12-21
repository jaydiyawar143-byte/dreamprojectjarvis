// ---------------------------------------------------------------------------
// The four env-keyed integrations: OpenAI, ElevenLabs, Telegram, Upstox.
//
// Each is "Not configured" without its keys, "Not checked" with them, and
// CONNECTED only after a real read the provider accepted. No verdict, detail
// or card ever carries a key.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  __resetIntegrationChecks,
  listIntegrations,
  runCheck,
  type IntegrationDeps,
  type IntegrationView,
} from "../src/services/integration-registry.js";

const USER = "user-env";
const KEYS = {
  OPENAI_API_KEY: "sk-test-openai-secret-value",
  ELEVENLABS_API_KEY: "el-test-secret-value",
  ELEVENLABS_VOICE_ID: "voice123",
  TELEGRAM_BOT_TOKEN: "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij",
  TELEGRAM_ALLOWED_CHAT_ID: "424242",
  UPSTOX_ANALYTICS_TOKEN: "upstox-test-secret-value",
} as const;

const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  __resetIntegrationChecks();
  for (const key of Object.keys(KEYS)) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of Object.keys(KEYS)) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  vi.restoreAllMocks();
});

const deps = (): IntegrationDeps => ({
  googleOAuthMounted: true,
  googleConnections: { findByUser: async () => null },
  readMetaCredentials: async () => null,
});

const find = (list: IntegrationView[], id: string) => list.find((i) => i.id === id)!;
const setAll = () => Object.assign(process.env, KEYS);

function stubFetch(status: number, body: unknown) {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response(JSON.stringify(body), { status }));
}

const IDS = ["openai", "elevenlabs", "telegram", "upstox"] as const;

describe("env-keyed integrations", () => {
  it("say which key is missing and are not testable without it", async () => {
    const list = await listIntegrations(USER, deps());
    for (const id of IDS) {
      const card = find(list, id);
      expect(card.health).toBe("CONFIG_REQUIRED");
      expect(card.actions.testable).toBe(false);
    }
    expect(find(list, "openai").detail).toContain("OPENAI_API_KEY");
    expect(find(list, "upstox").detail).toContain("UPSTOX_ANALYTICS_TOKEN");
  });

  it("name the one missing variable when partly configured", async () => {
    process.env.ELEVENLABS_API_KEY = KEYS.ELEVENLABS_API_KEY;
    const card = find(await listIntegrations(USER, deps()), "elevenlabs");
    expect(card.health).toBe("CONFIG_REQUIRED");
    expect(card.detail).toContain("ELEVENLABS_VOICE_ID");
  });

  it("are Not checked when configured — never Connected before a test", async () => {
    setAll();
    const list = await listIntegrations(USER, deps());
    for (const id of IDS) {
      expect(find(list, id).health).toBe("UNVERIFIED");
      expect(find(list, id).actions.testable).toBe(true);
    }
  });

  it("become CONNECTED after a read the provider accepted, and say nothing secret", async () => {
    setAll();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("openai.com")) return new Response(JSON.stringify({ data: [{}, {}] }), { status: 200 });
      if (url.includes("elevenlabs.io")) return new Response(JSON.stringify({ name: "Jarvis" }), { status: 200 });
      if (url.includes("telegram.org")) return new Response(JSON.stringify({ ok: true, result: { username: "jarvis_bot" } }), { status: 200 });
      if (url.includes("upstox.com")) return new Response(JSON.stringify({ status: "success", data: [] }), { status: 200 });
      return new Response("{}", { status: 404 });
    });

    for (const id of IDS) {
      const result = await runCheck(USER, id, deps());
      expect(result?.health, id).toBe("CONNECTED");
      for (const secret of Object.values(KEYS)) expect(result?.detail).not.toContain(secret);
    }
    // Reads only.
    for (const [, init] of fetchSpy.mock.calls) {
      expect(["GET", "POST", undefined]).toContain((init as RequestInit | undefined)?.method);
    }
    const telegramCall = fetchSpy.mock.calls.find(([u]) => String(u).includes("telegram.org"));
    expect(String(telegramCall?.[0])).toMatch(/\/getMe$/);

    const list = await listIntegrations(USER, deps());
    for (const id of IDS) expect(find(list, id).health).toBe("CONNECTED");
  });

  it("report a rejected key as ERROR, without the key", async () => {
    setAll();
    stubFetch(401, { ok: false, description: "Unauthorized" });
    for (const id of ["openai", "telegram", "upstox"] as const) {
      const result = await runCheck(USER, id, deps());
      expect(result?.health, id).toBe("ERROR");
      for (const secret of Object.values(KEYS)) expect(result?.detail).not.toContain(secret);
    }
  });

  it("treats an ElevenLabs key that cannot read voices as accepted, and says the voice is unconfirmed", async () => {
    setAll();
    stubFetch(401, { detail: { status: "missing_permissions" } });
    const result = await runCheck(USER, "elevenlabs", deps());
    expect(result?.health).toBe("CONNECTED");
    expect(result?.detail).toContain("could not be confirmed");
  });

  it("reports an unknown ElevenLabs voice as DEGRADED", async () => {
    setAll();
    stubFetch(404, { detail: { status: "voice_not_found" } });
    expect((await runCheck(USER, "elevenlabs", deps()))?.health).toBe("DEGRADED");
  });

  it("reports an unreachable provider as ERROR", async () => {
    setAll();
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error(`connect failed ${KEYS.TELEGRAM_BOT_TOKEN}`));
    for (const id of IDS) {
      const result = await runCheck(USER, id, deps());
      expect(result?.health, id).toBe("ERROR");
      for (const secret of Object.values(KEYS)) expect(result?.detail).not.toContain(secret);
    }
  });
});

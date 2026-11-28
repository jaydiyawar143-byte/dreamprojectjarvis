// ---------------------------------------------------------------------------
// Phase 2A.1 — the credentials router has no standalone mode.
//
// It used to carry its own storage, encryption, provider call and status logic
// "for when the command service is absent". The running API always has the
// service, so that code was reachable only from tests — and it was the code that
// once called a server-managed integration CONNECTED because its variables were
// set. It is gone. These prove what replaced it: without the service every
// route refuses, and says why; and nothing of the old implementation remains.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createCredentialsRouter } from "../src/routes/credentials.js";
import { stripComments } from "./helpers/source-scan.js";

const realFetch = globalThis.fetch;
const tokenService = {
  verifyAccessToken: (t: string) => (t === "tok" ? { userId: "user-1", role: "member", email: "a@test.local" } : null),
};

let server: Server;
let base = "";

beforeEach(() => {
  // Every variable a standalone describe() used to read to claim CONNECTED.
  vi.stubEnv("WHATSAPP_PHONE_NUMBER_ID", "5550001112223");
  vi.stubEnv("WHATSAPP_ACCESS_TOKEN", "WA-TOKEN-SECRET");
  vi.stubEnv("WHATSAPP_APP_SECRET", "WA-APP-SECRET");
  vi.stubEnv("WHATSAPP_VERIFY_TOKEN", "WA-VERIFY-SECRET");
  vi.stubEnv("N8N_BASE_URL", "https://n8n.example.test");
  vi.stubEnv("N8N_API_KEY", "N8N-KEY-SECRET");
  vi.stubEnv("N8N_CALLBACK_SECRET", "N8N-CALLBACK-SECRET");
  vi.stubEnv("META_ACCESS_TOKEN", "META-TOKEN-SECRET");
  vi.stubEnv("META_AD_ACCOUNT_ID", "act_999");
  const container = new Proxy({}, {
    get(_t, key: string) {
      if (key === "tokenService") return tokenService;
      return undefined; // no integrationCommands: a deployment with no encryption key
    },
  }) as never;
  const app = express();
  app.use(express.json());
  app.use("/credentials", createCredentialsRouter(container, { googleAdsMounted: true }));
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  server.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const call = async (method: string, path: string, body?: unknown, token: string | null = "tok") => {
  const r = await realFetch(base + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, text: await r.text() };
};

describe("without the integration command service", () => {
  const meta = { accessToken: "EAAB-1234567890-A-VALID-LOOKING-TOKEN", adAccountId: "act_424242424" };

  it.each([
    ["GET", "/credentials", undefined],
    ["PUT", "/credentials/meta", meta],
    ["POST", "/credentials/meta/test", undefined],
    ["DELETE", "/credentials/meta", undefined],
  ] as const)("%s %s refuses with 503 NOT_CONFIGURED and does nothing else", async (method, path, body) => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const res = await call(method, path, body);
    expect(res.status).toBe(503);
    expect(JSON.parse(res.text).error.code).toBe("NOT_CONFIGURED");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("describes nothing from the environment, so no server-managed integration is called connected or configured", async () => {
    const res = await call("GET", "/credentials");
    expect(res.status).toBe(503);
    const body = JSON.parse(res.text);
    // An error, with no provider list and no per-provider status of any kind.
    expect(body.success).toBe(false);
    expect(body).not.toHaveProperty("data");
    expect(res.text).not.toMatch(/"status"|"providers"|whatsapp|n8n|SECRET|5550001112223|act_999/);
  });

  it("still requires authentication first", async () => {
    expect((await call("GET", "/credentials", undefined, null)).status).toBe(401);
    expect((await call("GET", "/credentials", undefined, "forged")).status).toBe(401);
  });
});

describe("the router holds no second implementation", () => {
  const source = stripComments(readFileSync(join(process.cwd(), "src/routes/credentials.ts"), "utf-8"));

  it("has no storage, encryption, environment, provider or budget of its own", () => {
    for (const forbidden of [
      /process\.env/,
      /\brepo\b/,
      /\bencryption\b/,
      /\.decrypt\(/,
      /\.encrypt\(/,
      /createMetaGraphProvider/,
      /isWhatsAppConfigured|isN8nConfigured|describeGoogleMaps|isGoogleMapsServerConfigured/,
      /testBudget/,
      /__undecryptable/,
      /\bfetch\(/,
    ]) {
      expect(source, String(forbidden)).not.toMatch(forbidden);
    }
  });

  it("reaches the world only through the command service", () => {
    expect(source).toMatch(/container\.integrationCommands/);
    for (const command of ["list", "configure", "testConnection", "disconnect"]) {
      expect(source, command).toMatch(new RegExp(`command: "${command}"`));
    }
  });

  it("is given nothing but whether Google OAuth is mounted", () => {
    const index = readFileSync(join(process.cwd(), "src/index.ts"), "utf-8");
    expect(index).toMatch(/createCredentialsRouter\(container, \{ googleAdsMounted \}\)/);
  });
});
